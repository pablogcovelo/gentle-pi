// Gentle Desktop sign-in helper: a standalone process that owns Pi's own
// ModelRuntime — the same class the chat session builds, created against the
// SAME agent directory the chat resolves — and performs provider sign-ins there.
// It speaks JSON lines on stdio: one request in, at most one answer out, plus
// the flow's events. A credential only travels child-inward in an `answer` and
// is handed straight to Pi's runtime; nothing secret ever crosses outward, and
// no key is ever accepted on the command line.
//
// Ordering guarantee, enforced here: the `begin` answer is WRITTEN BEFORE the
// first prompt event. Any interaction the login raises before the answer line
// has been written is queued and released in order behind it — a prompt emitted
// before the answer was lost by the desktop client. The guarantee is structural,
// not temporal: production flushes the lines one turn writes as a SINGLE stdout
// write (see `AtomicBurstWriter`), so the parent's read can never land between
// an answer and the events it raised — there is no turn the parent could win.

import { spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { getAgentDir, ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { DesktopAuthRegistry } from "./desktop-rpc-auth.ts";
import { AUTH_UNAVAILABLE, DESKTOP_AUTH_LIMITS, projectAuthStatus } from "./desktop-rpc-auth.ts";
import {
	failureCode,
	failureMessage,
	INVALID_ANSWER_LOGIN,
	INVALID_BEGIN_LOGIN,
	INVALID_CANCEL_LOGIN,
	INVALID_HELPER_REQUEST,
	INVALID_LOGOUT,
	LOGIN_NOT_STARTED,
	LOGOUT_FAILED,
	notificationData,
	PROVIDER_ID,
	promptData,
	STALE_PROMPT,
	UNKNOWN_LOGIN,
	UNKNOWN_PROVIDER,
	METHOD_UNAVAILABLE,
	type DesktopAuthNotification,
	type DesktopAuthPrompt,
	type DesktopLoginInteraction,
} from "./desktop-auth-login.ts";

export const HELPER_SCHEMA = "gentle-shell.desktop-auth-helper/v1";

/**
 * Coalesces the lines one synchronous execution writes into a single stdout
 * write, so an answer and the events it raised in the same turn reach the
 * parent as one chunk and its read can never split them. Ordering is untouched:
 * lines flush in the order they were written, and the flush runs in the
 * microtask queue — before the turn ends, before any timer or I/O callback, so
 * no line is ever delayed past the turn and no timer ever enters the path.
 */
export class AtomicBurstWriter {
	private pending: string[] = [];
	private flushQueued = false;

	private readonly out: NodeJS.WritableStream;

	constructor(out: NodeJS.WritableStream) {
		this.out = out;
	}

	write(line: string): void {
		this.pending.push(line);
		if (this.flushQueued) return;
		this.flushQueued = true;
		queueMicrotask(() => this.flush());
	}

	private flush(): void {
		this.flushQueued = false;
		const lines = this.pending;
		this.pending = [];
		if (lines.length > 0) this.out.write(`${lines.join("\n")}\n`);
	}
}

/**
 * The runtime surface the helper drives. Production hands it a `ModelRuntime`
 * (`@earendil-works/pi-coding-agent`); tests may script any object with these
 * members. None of the reads can return a credential value.
 */
export interface HelperRuntime extends DesktopAuthRegistry {
	login(providerId: string, type: "oauth" | "api_key", interaction: DesktopLoginInteraction): Promise<unknown>;
	logout(providerId: string): Promise<void>;
	/** Wait for credential writes already in progress, so a rotated token is not lost on exit. */
	settleCredentialWrites?(): Promise<void>;
}

/** One response body without its correlation id; `respond` attaches the id. */
type HelperPayload = { ok: boolean; data?: unknown; error?: { code: string; message: string } };

const HELPER_LINE_LIMIT = 1024 * 1024;

type Flow = {
	loginId: string;
	provider: string;
	controller: AbortController;
	prompts: Map<string, { resolve: (value: string) => void; reject: (error: unknown) => void }>;
	/** Set once the flow has ended, so a late interaction is never delivered. */
	done: boolean;
	/** Set when the flow was ended by a superseding `begin` rather than by the user: its
	 * `login_cancelled` then carries reason `"superseded"`, not `"user"`. */
	superseded?: boolean;
	/** Interaction lines raised before the `begin` answer was written, released in order behind it. */
	held: string[] | undefined;
};

/**
 * The helper's request loop over one runtime. `write` receives one JSON line per
 * call; production writes to stdout, tests collect in memory.
 */
