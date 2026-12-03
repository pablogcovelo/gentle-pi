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
export class DesktopAuthHelperServer {
	private flow: Flow | undefined;
	private logins = 0;
	private prompts = 0;

	private readonly runtime: HelperRuntime;
	private readonly write: (line: string) => void;

	constructor(runtime: HelperRuntime, write: (line: string) => void) {
		// Written out instead of parameter properties: this file runs under Node's
		// strip-only TypeScript mode, which refuses that syntax.
		this.runtime = runtime;
		this.write = write;
	}

	/** Parses one request line; malformed lines are dropped, an unknown verb is refused `invalid_request` without a correlation id. */
	handleLine(line: string): void {
		if (line.length > HELPER_LINE_LIMIT) return;
		let message: unknown;
		try {
			message = JSON.parse(line);
		} catch {
			return;
		}
		if (!message || typeof message !== "object") return;
		const request = message as Record<string, unknown>;
		if (typeof request.verb !== "string" || !("id" in request)) return;
		void this.handle(request);
	}

	private async handle(request: Record<string, unknown>): Promise<void> {
		const id = request.id;
		switch (request.verb) {
			case "status":
				this.respond(id, this.status());
				return;
			case "begin":
				this.begin(request);
				return;
			case "answer":
				this.respond(id, this.answer(request));
				return;
			case "cancel":
				this.cancel(request);
				return;
			case "logout":
				this.respond(id, await this.logout(request));
				return;
			default:
				// A verb the helper does not know is refused; the id on such a line is
				// not a correlation id the helper honors, so the refusal carries none.
				this.write(JSON.stringify({ ok: false, error: INVALID_HELPER_REQUEST }));
		}
	}

	private respond(id: unknown, response: HelperPayload): void {
		this.write(JSON.stringify({ id, ...response }));
	}

	private status(): HelperPayload {
		try {
			return { ok: true, data: { ...projectAuthStatus(this.runtime) } };
		} catch {
			// A projection failure can carry provider text; the closed code never does.
			return { ok: false, error: AUTH_UNAVAILABLE };
		}
	}

	private begin(request: Record<string, unknown>): void {
		const { provider, method } = request;
		if (
			typeof provider !== "string" || !PROVIDER_ID.test(provider)
			|| typeof method !== "string" || (method !== "oauth" && method !== "api_key")
			|| request.loginId !== undefined || request.promptId !== undefined || request.value !== undefined
			|| request.cancelled !== undefined
		) {
			this.respond(request.id, { ok: false, error: INVALID_BEGIN_LOGIN });
			return;
		}
		const supported = this.status();
		const providers = (supported.data as { providers?: { provider: string; methods: string[] }[] } | undefined)?.providers;
		const row = providers?.find((entry) => entry.provider === provider);
		if (!supported.ok || !row) {
			this.respond(request.id, { ok: false, error: UNKNOWN_PROVIDER });
			return;
		}
		if (!row.methods.includes(method)) {
			this.respond(request.id, { ok: false, error: METHOD_UNAVAILABLE });
			return;
		}
		// A begin while a flow is active SUPERSEDES it instead of refusing. The user's
		// failure mode was exactly the refusal: a client that lost track of its flow
		// could never sign in again, because every begin answered auth_busy and the
		// guessed cancel could not match the child's loginId. So a begin cancels the
		// active flow first — abort its signal, settle it, emit its
		// login_cancelled with reason "superseded" — and only then starts the new
		// one. begin ALWAYS answers {loginId}; there is no case where superseding is
		// wrong, because the runtime owns the flow and the signal abort is the same
		// path a client-driven cancel takes. The superseded event is written before
		// the new begin's answer, in the same burst, so the parent sees the old
		// flow's death before the new flow's identity.
		const active = this.flow;
		if (active) {
			active.superseded = true;
			active.controller.abort();
			this.fail(active, Object.assign(new Error("superseded"), { name: "AbortError" }));
		}
		this.logins += 1;
		const flow: Flow = {
			loginId: `login-${this.logins}`,
			provider,
			controller: new AbortController(),
			prompts: new Map(),
			done: false,
			// Held until the answer line has been written, then released in order.
			held: [],
		};
		this.flow = flow;
		try {
			void this.runtime
				.login(provider, method, this.interaction(flow))
				.then(() => this.complete(flow))
				.catch((error: unknown) => this.fail(flow, error));
		} catch {
			// A login that throws synchronously never started: free the slot.
			flow.done = true;
			flow.held = undefined;
			this.flow = undefined;
			this.respond(request.id, { ok: false, error: LOGIN_NOT_STARTED });
			return;
		}
		// THE ordering guarantee: the answer is written before any interaction line.
		this.respond(request.id, { ok: true, data: { loginId: flow.loginId } });
		this.release(flow);
	}

	private release(flow: Flow): void {
		const held = flow.held;
		flow.held = undefined;
		if (!held) return;
		for (const line of held) this.write(line);
	}

	private answer(request: Record<string, unknown>): HelperPayload {
		const { loginId, promptId, value, cancelled } = request;
		if (typeof loginId !== "string" || typeof promptId !== "string") return { ok: false, error: INVALID_ANSWER_LOGIN };
		if (request.provider !== undefined || request.method !== undefined) return { ok: false, error: INVALID_ANSWER_LOGIN };
		if (cancelled !== undefined && cancelled !== true) return { ok: false, error: INVALID_ANSWER_LOGIN };
		if ((value === undefined) === (cancelled === undefined)) return { ok: false, error: INVALID_ANSWER_LOGIN };
		if (value !== undefined && typeof value !== "string") return { ok: false, error: INVALID_ANSWER_LOGIN };
		const flow = this.flow;
		if (!flow || flow.done || flow.loginId !== loginId) return { ok: false, error: UNKNOWN_LOGIN };
		const prompt = flow.prompts.get(promptId);
		if (!prompt) return { ok: false, error: STALE_PROMPT };
		flow.prompts.delete(promptId);
		if (cancelled === true) prompt.reject(new Error("cancelled"));
		else prompt.resolve(value as string);
		return { ok: true, data: { accepted: true } };
	}

	/** Answers first, then aborts and settles: the cancellation answer reaches the parent before the flow's terminal event. */
	private cancel(request: Record<string, unknown>): void {
		const { loginId } = request;
		if (typeof loginId !== "string" || request.provider !== undefined || request.method !== undefined
			|| request.promptId !== undefined || request.value !== undefined || request.cancelled !== undefined) {
			this.respond(request.id, { ok: false, error: INVALID_CANCEL_LOGIN });
			return;
		}
		const flow = this.flow;
		if (!flow || flow.done || flow.loginId !== loginId) {
			this.respond(request.id, { ok: false, error: UNKNOWN_LOGIN });
			return;
		}
		// Abort the runtime's signal, then settle the flow at once: even a provider
		// that ignores its signal cannot wedge the helper or the slot.
		flow.controller.abort();
		this.respond(request.id, { ok: true, data: { cancelled: true } });
		// The answer is on the wire; only now does the terminal event follow.
		this.fail(flow, Object.assign(new Error("cancelled"), { name: "AbortError" }));
	}

	private async logout(request: Record<string, unknown>): Promise<HelperPayload> {
		const { provider } = request;
		if (typeof provider !== "string" || !PROVIDER_ID.test(provider) || request.method !== undefined
			|| request.loginId !== undefined || request.promptId !== undefined || request.value !== undefined
			|| request.cancelled !== undefined) {
			return { ok: false, error: INVALID_LOGOUT };
		}
		// A logout while a sign-in for the same provider is still in flight has to
		// settle that flow first: the runtime keeps writing that login's
		// credentials, so a login that settles after logout would re-persist them
		// and answer login_complete, leaving a logout the user saw succeed with the
		// provider signed in again. Same abort-and-settle path a cancel takes.
		const active = this.flow;
		if (active && !active.done && active.provider === provider) {
			active.controller.abort();
			this.fail(active, Object.assign(new Error("cancelled"), { name: "AbortError" }));
		}
		try {
			await this.runtime.logout(provider);
			// The runtime synchronized its own credential state; a local refresh
			// rebuilds which providers are configured before the projection answers.
			await this.runtime.refresh({ allowNetwork: false });
		} catch {
			// A provider error can carry a URL or a response body; none crosses.
			return { ok: false, error: LOGOUT_FAILED };
		}
		return this.status();
	}

	private interaction(flow: Flow): DesktopLoginInteraction {
		return {
			signal: flow.controller.signal,
			notify: (event: DesktopAuthNotification) => {
				if (flow.done) return;
				if (event.type === "progress") {
					this.emit(flow, "login_progress", { loginId: flow.loginId, phase: "waiting", message: event.message });
					return;
				}
				this.emit(flow, "login_prompt", notificationData(flow.loginId, event));
			},
			prompt: (prompt: DesktopAuthPrompt) =>
				new Promise<string>((resolve, reject) => {
					if (flow.done) return reject(new Error("cancelled"));
					this.prompts += 1;
					const promptId = `prompt-${this.prompts}`;
					flow.prompts.set(promptId, { resolve, reject });
					// Pi cancels a prompt it has already resolved elsewhere (a manual-code
					// prompt losing the race to the loopback callback); drop it silently.
					prompt.signal?.addEventListener("abort", () => {
						if (flow.prompts.delete(promptId)) reject(new Error("cancelled"));
					}, { once: true });
					this.emit(flow, "login_prompt", promptData(flow.loginId, promptId, prompt));
				}),
		};
	}

	private emit(flow: Flow, event: string, data: Record<string, unknown>): void {
		if (flow.done) return;
		const line = JSON.stringify({ event, data });
		if (flow.held) flow.held.push(line);
		else this.write(line);
	}

	private complete(flow: Flow): void {
		if (flow.done) return;
		flow.done = true;
		flow.held = undefined;
		this.flow = undefined;
		// Pi synchronizes its credential state during login; re-project so the
		// client's provider list is current. When the projection fails, the list is
		// omitted: the client keeps its list and re-reads the session's status.
		const status = this.status();
		this.write(JSON.stringify({
			event: "login_complete",
			data: {
				loginId: flow.loginId,
				provider: flow.provider,
				...(status.ok ? status.data as Record<string, unknown> : {}),
			},
		}));
	}

	private fail(flow: Flow, error: unknown): void {
		if (flow.done) return;
		flow.done = true;
		flow.held = undefined;
		this.flow = undefined;
		for (const prompt of flow.prompts.values()) prompt.reject(new Error("cancelled"));
		flow.prompts.clear();
		const code = flow.controller.signal.aborted ? "cancelled" : failureCode(error);
		if (code === "cancelled") {
			this.write(JSON.stringify({ event: "login_cancelled", data: { loginId: flow.loginId, provider: flow.provider, reason: flow.superseded ? "superseded" : "user" } }));
			return;
		}
		this.write(JSON.stringify({
			event: "login_failed",
			data: { loginId: flow.loginId, provider: flow.provider, code, message: failureMessage(code) },
		}));
	}
}

/**
 * The registry adapter over a `ModelRuntime`: the same safe reads
 * `projectAuthStatus` consumes, plus the login/logout/settle surface. Display
 * names come from the provider definition, and the sign-in methods come from
 * the real provider definitions (`auth.oauth` / `auth.apiKey`).
 */
export function helperRegistry(runtime: ModelRuntime): HelperRuntime {
	return {
		getAll: () => runtime.getModels(),
		getProviderAuthStatus: (provider) => runtime.getProviderAuthStatus(provider),
		getProviderDisplayName: (provider) => {
			const name = runtime.getProvider(provider)?.name;
			return typeof name === "string" ? name : provider;
		},
		getProviders: () => runtime.getProviders().map((provider) => ({ id: provider.id, auth: provider.auth })),
		isUsingOAuth: (model) => runtime.isUsingOAuth(model.provider),
		refresh: (options) => runtime.refresh(options),
		login: (providerId, type, interaction) => runtime.login(providerId, type, interaction),
		logout: (providerId) => runtime.logout(providerId),
		settleCredentialWrites: () => runtime.settleCredentialWrites(),
	};
}

/**
 * The agent directory the helper's runtime reads credentials and models from:
<arg_value>the one the chat session resolves, passed explicitly by the launcher, or
 * `getAgentDir()` honouring the same environment the launcher used.
 */
function helperAgentDir(env: NodeJS.ProcessEnv = process.env): string {
	const passed = env.GENTLE_DESKTOP_AGENT_DIR;
	return typeof passed === "string" && passed.trim().length > 0 ? passed : getAgentDir();
}

/** Creates the runtime the way the chat session does, pointed at the same agent directory. */
export async function createHelperRuntime(env: NodeJS.ProcessEnv = process.env): Promise<ModelRuntime> {
	const agentDir = helperAgentDir(env);
	// modelsPath: null keeps the helper on Pi's built-in catalog (the same one
	// the chat session reads), and no model catalog is ever fetched over the
	// network from a sign-in helper.
	return ModelRuntime.create({
		authPath: join(agentDir, "auth.json"),
		modelsPath: null,
		allowModelNetwork: false,
	});
}

/** Runs the helper on the current process's stdio. Resolves with the exit code once stdin ends. */
export async function helperMain(
	deps: { stdin?: NodeJS.ReadableStream; stdout?: NodeJS.WritableStream; stderr?: NodeJS.WritableStream; env?: NodeJS.ProcessEnv } = {},
): Promise<number> {
	const stdin = deps.stdin ?? process.stdin;
	const stdout = deps.stdout ?? process.stdout;
	const stderr = deps.stderr ?? process.stderr;
	let runtime: ModelRuntime;
	try {
		runtime = await createHelperRuntime(deps.env);
	} catch (error) {
		// Diagnostics go to stderr; stdout stays pure protocol for the parent.
		stderr.write(`desktop-auth-helper: ${error instanceof Error ? error.message : String(error)}\n`);
		return 1;
	}
	// One atomic write per turn: an answer and the events it raised in the same
	// turn reach the parent as one chunk, so its read can never split them apart.
	const writer = new AtomicBurstWriter(stdout);
	const server = new DesktopAuthHelperServer(helperRegistry(runtime), (line) => writer.write(line));
	let buffer = "";
	stdin.setEncoding("utf8");
	stdin.on("data", (chunk: unknown) => {
		buffer += String(chunk);
		let index = buffer.indexOf("\n");
		while (index !== -1) {
			const line = buffer.slice(0, index);
			buffer = buffer.slice(index + 1);
			index = buffer.indexOf("\n");
			server.handleLine(line);
		}
		if (buffer.length > HELPER_LINE_LIMIT) buffer = "";
	});
	const settle = async (): Promise<number> => {
		// A background OAuth refresh may still be writing a rotated token.
		try {
			await runtime.settleCredentialWrites();
		} catch { /* the parent learns of failures through its own status reads */ }
		return 0;
	};
	if (stdin === process.stdin) {
		await new Promise<void>((resolve) => stdin.once("end", () => resolve()));
		return settle();
	}
	return settle();
}

/** The command line the parent launches: node strip-types on this file, never a key on argv. */
export function helperCommand(helperPath: string, env: NodeJS.ProcessEnv = process.env): { command: string; args: string[]; options: SpawnOptions } {
	return {
		command: process.execPath,
		args: ["--experimental-strip-types", helperPath],
		options: {
			stdio: ["pipe", "pipe", "pipe"],
			windowsHide: true,
			env: { ...env, GENTLE_DESKTOP_AGENT_DIR: helperAgentDir(env), NODE_NO_WARNINGS: "1" },
		},
	};
}

export function spawnHelper(helperPath: string, spawn = nodeSpawn): ChildProcess {
	const { command, args, options } = helperCommand(helperPath);
	return spawn(command, args, options);
}

const invokedDirectly = (() => {
	const entry = process.argv[1];
	if (!entry) return false;
	try {
		return pathToFileURL(entry).href === import.meta.url;
	} catch {
		return false;
	}
})();

if (invokedDirectly) {
	void helperMain().then((code) => {
		if (code !== 0) process.exitCode = code;
	});
}

export { DESKTOP_AUTH_LIMITS };
