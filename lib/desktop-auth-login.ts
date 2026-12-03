// Gentle Desktop sign-in bridge: a proxy for a standalone helper process that
// owns Pi's own ModelRuntime (the same class the chat session builds, created
// against the SAME agent directory) and performs provider sign-ins there. The
// desktop contract is unchanged — `begin_login`, `answer_login`,
// `cancel_login`, `logout` and the five events — but the flow no longer runs on
// `ctx.modelRegistry`, which exposes no `login`/`logout`. The bridge spawns the
// helper (`node --experimental-strip-types lib/desktop-auth-helper.ts`) beside
// the running Pi process, forwards requests, pushes its events in order, kills
// it on reset, keeps it WARM across a flow's terminal events — a cancel-then-begin-again pays no cold start, and an idle helper retires itself after a grace period — and answers a helper that cannot start with the existing closed
// codes — never a raw error. Nothing secret crosses outward: an answer travels
// desktop-to-helper only, and provider error text never crosses because it can
// carry URLs, commands or response bodies.
//
// One flow per session. A begin while a flow is already open SUPERSEDES it: the
// helper cancels the running flow first (its login_cancelled carries reason
// "superseded") and then starts the new one, so a client that lost track of its
// flow can always sign in again without cancelling by hand. The helper stays
// WARM across a flow's terminal events (a cancel-then-begin-again pays no cold
// start) and retires itself after an idle grace; a session reset still aborts
// the active flow, kills the helper outright, and a prompt the flow has moved
// past is answered `stale_prompt` rather than delivered late.

import { spawn as defaultSpawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { fileURLToPath } from "node:url";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { DesktopRpcOutcome } from "./desktop-rpc.ts";
import {
	AUTH_UNAVAILABLE,
	DESKTOP_AUTH_LIMITS,
	isDesktopAuthRegistry,
	projectAuthStatus,
	type DesktopAuthMethod,
	type DesktopAuthRegistry,
} from "./desktop-rpc-auth.ts";

/** A prompt the flow asks during login; mirrors Pi's `AuthPrompt`, including its per-prompt cancel signal. */
export type DesktopAuthPrompt = { signal?: AbortSignal } & (
	| { type: "text" | "secret" | "manual_code"; message: string; placeholder?: string }
	| { type: "select"; message: string; options: readonly { id: string; label: string; description?: string }[] }
);

/** A notification the flow sends during login; mirrors Pi's `AuthEvent`. */
export type DesktopAuthNotification =
	| { type: "info"; message: string; links?: readonly { url: string; label?: string }[] }
	| { type: "auth_url"; url: string; instructions?: string }
	| { type: "device_code"; userCode: string; verificationUri: string; expiresInSeconds?: number; intervalSeconds?: number }
	| { type: "progress"; message: string };

export interface DesktopLoginInteraction {
	signal: AbortSignal;
	prompt(prompt: DesktopAuthPrompt): Promise<string>;
	notify(event: DesktopAuthNotification): void;
}

/** The session registry surface the proxy validates against: none of these calls run a sign-in. */
export type DesktopLoginSessionRegistry = DesktopAuthRegistry;

export type DesktopAuthLoginMethod = "begin_login" | "answer_login" | "cancel_login" | "logout";

export const INVALID_BEGIN_LOGIN = { code: "invalid_request", message: "Invalid begin_login parameters" } as const;
export const INVALID_ANSWER_LOGIN = { code: "invalid_request", message: "Invalid answer_login parameters" } as const;
export const INVALID_CANCEL_LOGIN = { code: "invalid_request", message: "Invalid cancel_login parameters" } as const;
export const INVALID_LOGOUT = { code: "invalid_request", message: "Invalid logout parameters" } as const;
/** A helper line with an unknown verb; the helper answers it `invalid_request`. */
export const INVALID_HELPER_REQUEST = { code: "invalid_request", message: "Invalid helper request" } as const;
export const UNKNOWN_PROVIDER = { code: "unknown_provider", message: "No such provider in this session" } as const;
export const METHOD_UNAVAILABLE = { code: "method_unavailable", message: "This provider does not offer that sign-in method" } as const;
export const AUTH_BUSY = { code: "auth_busy", message: "A sign-in is already running" } as const;
export const UNKNOWN_LOGIN = { code: "unknown_login", message: "No such sign-in is running" } as const;
export const STALE_PROMPT = { code: "stale_prompt", message: "That question is no longer open" } as const;
export const LOGOUT_FAILED = { code: "logout_failed", message: "The provider could not be signed out" } as const;
/** A login implementation that throws synchronously never started; the slot is freed, not wedged. */
export const LOGIN_NOT_STARTED = { code: "internal_error", message: "The sign-in could not be started" } as const;

/**
 * The `login_prompt` data for one flow notice (not a question): the
 * authorization URL, a device code, or an informational line. `answerable:
 * false` and no `promptId`, exactly as the desktop contract documents.
 */
export function notificationData(loginId: string, event: DesktopAuthNotification): Record<string, unknown> {
	switch (event.type) {
		case "auth_url":
			return { loginId, kind: "url", answerable: false, url: event.url, ...(event.instructions ? { instructions: event.instructions } : {}) };
		case "device_code":
			return {
				loginId,
				kind: "device_code",
				answerable: false,
				userCode: event.userCode,
				verificationUri: event.verificationUri,
				...(event.expiresInSeconds === undefined ? {} : { expiresInSeconds: event.expiresInSeconds }),
				...(event.intervalSeconds === undefined ? {} : { intervalSeconds: event.intervalSeconds }),
			};
		case "info":
			return { loginId, kind: "info", answerable: false, message: event.message, ...(event.links ? { links: event.links } : {}) };
		case "progress":
			return { loginId, kind: "progress", answerable: false, message: event.message };
	}
}

/**
 * The `login_prompt` data for one open question: `answerable: true` and the
 * `promptId` an `answer_login` must name. The options carry ids and labels,
 * never a value the flow has already collected.
 */
export function promptData(loginId: string, promptId: string, prompt: DesktopAuthPrompt): Record<string, unknown> {
	const base = { loginId, promptId, answerable: true, kind: prompt.type, message: prompt.message };
	if (prompt.type === "select") return { ...base, options: prompt.options };
	return { ...base, ...(prompt.placeholder ? { placeholder: prompt.placeholder } : {}) };
}

const ANSWER_KEYS: ReadonlySet<string> = new Set(["loginId", "promptId", "value", "cancelled"]);

/** Closed failure set for a flow; the desktop maps each to its own wording. */
export type DesktopLoginFailure = "cancelled" | "denied" | "exchange_failed" | "unsupported_method" | "internal_error";

const FAILURE_MESSAGES: Readonly<Record<Exclude<DesktopLoginFailure, "cancelled">, string>> = {
	denied: "The provider refused the sign-in",
	exchange_failed: "The provider did not complete the sign-in",
	unsupported_method: "This Pi build cannot run that sign-in",
	internal_error: "The sign-in could not be completed",
};

/** The closed failure wording for a code; provider error text never crosses. */
export function failureMessage(code: DesktopLoginFailure): string {
	if (code === "cancelled") return "The sign-in was cancelled";
	return FAILURE_MESSAGES[code];
}

/** A flow failure maps to a closed code; the provider's own text never crosses. */
export function failureCode(error: unknown): DesktopLoginFailure {
	const name = (error as { name?: unknown } | undefined)?.name;
	if (name === "AbortError") return "cancelled";
	const code = (error as { code?: unknown } | undefined)?.code;
	if (code === "access_denied" || code === "denied") return "denied";
	if (typeof code === "string" && /exchange|token|refresh/i.test(code)) return "exchange_failed";
	if (code === "unsupported" || code === "not_implemented") return "unsupported_method";
	return "internal_error";
}

/** Provider ids that may cross the wire; anything else is refused or skipped. */
export const PROVIDER_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const METHODS: ReadonlySet<string> = new Set(["oauth", "api_key"]);

/** Event names the proxy forwards; anything else a helper sends is dropped. */
const HELPER_EVENTS: ReadonlySet<string> = new Set([
	"login_prompt",
	"login_progress",
	"login_complete",
	"login_failed",
	"login_cancelled",
]);

/** The events that end a flow: the bridge drops its flow behind them and starts the helper's idle countdown. */
const TERMINAL_EVENTS: ReadonlySet<string> = new Set(["login_complete", "login_failed", "login_cancelled"]);

/** Error codes a helper may answer with; anything else is clamped to the closed code. */
const HELPER_ERROR_CODES: ReadonlySet<string> = new Set([
	"invalid_request",
	"unknown_provider",
	"method_unavailable",
	"auth_busy",
	"unknown_login",
	"stale_prompt",
	"logout_failed",
	"auth_unavailable",
	"internal_error",
]);

type HelperReply = { ok: boolean; data?: unknown; error?: { code: string; message: string } };

type Emit = (event: string, data: Record<string, unknown>) => void;

/** A request awaiting its helper answer, with its own deadline so a wedged helper cannot hang the session.
 *
 * `tag` carries the caller's own context (the begin's holding window) so the
 * answer can be tied to the request that produced it, never to whatever slot
 * happens to be current when the line is dispatched.
 */
type PendingRequest = { resolve: (reply: HelperReply) => void; timer: ReturnType<typeof setTimeout>; tag?: unknown };

