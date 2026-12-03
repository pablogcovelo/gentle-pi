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

/** The helper child: JSON lines in, answers and events out, killed with a settle grace.
 *
 * Every outward line the parent sends — every event, the exit failure, the
 * session-change cancellation — is published through the bridge's single
 * `publish` choke point; nothing in this file reaches `emit` directly.
 */
class HelperChild {
	private buffer = "";
	private sequence = 0;
	private readonly pending = new Map<number, PendingRequest>();
	/** Set once the child exited or failed to spawn; further requests answer at once. */
	exited = false;
	/** Set once stdin was ended (an idle retire or a session teardown); such a child is never reused — the next begin spawns a fresh one. */
	retired = false;
	/** The loginIds THIS child announced with a begin answer, mapped to the provider the begin named.
	 * Only events naming one of these belong to a flow the client knows; anything else the child
	 * emits is a ghost flow. The provider is the identity the bridge re-attaches to the flow's
	 * events, so helper text can never ride an identity field outward. */
	readonly announced = new Map<string, string>();
	/** The loginIds THIS child has already ended with a terminal frame. After the terminal, nothing
	 * more of that loginId crosses: the bridge must not depend on the shipped helper suppressing
	 * its own post-terminal events. */
	readonly ended = new Set<string>();

	private readonly child: ChildProcess;
	private readonly timeoutMs: number;
	private readonly onEvent: (event: string, data: Record<string, unknown>) => void;
	private readonly onExit: () => void;
	private readonly onReply: (reply: HelperReply, tag?: unknown) => void;
	private readonly onTimeout: () => void;

	constructor(
		child: ChildProcess,
		timeoutMs: number,
		onEvent: (event: string, data: Record<string, unknown>) => void,
		onExit: () => void,
		onReply: (reply: HelperReply, tag?: unknown) => void,
		onTimeout: () => void,
	) {
		// No parameter properties: this file runs under Node's strip-only TypeScript
		// mode, which refuses that syntax.
		this.child = child;
		this.timeoutMs = timeoutMs;
		this.onEvent = onEvent;
		this.onExit = onExit;
		this.onReply = onReply;
		this.onTimeout = onTimeout;
		child.stdout?.setEncoding("utf8");
		child.stdout?.on("data", (chunk: unknown) => {
			this.buffer += String(chunk);
			let index = this.buffer.indexOf("\n");
			while (index !== -1) {
				const line = this.buffer.slice(0, index);
				this.buffer = this.buffer.slice(index + 1);
				index = this.buffer.indexOf("\n");
				this.dispatch(line);
			}
			if (this.buffer.length > HELPER_LINE_LIMIT) this.buffer = "";
		});
		child.on("error", () => this.settleExit());
		child.on("exit", () => this.settleExit());
		// EPIPE once the helper is gone; a request in flight times out instead.
		child.stdin?.on("error", () => {});
	}

	/** One request in, at most one answer out. Never rejects: failures answer the closed code. */
	request(verb: string, params: Record<string, unknown>, tag?: unknown): Promise<HelperReply> {
		if (this.exited) return Promise.resolve({ ok: false, error: AUTH_UNAVAILABLE });
		const id = ++this.sequence;
		return new Promise((resolve) => {
			const timer = setTimeout(() => {
				this.pending.delete(id);
				// The bridge learns of the deadline synchronously, before the caller's
				// continuation runs, so a flow the deadline kills can be marked dead in
				// the same tick nothing else can dispatch into.
				this.onTimeout();
				resolve({ ok: false, error: AUTH_UNAVAILABLE });
			}, this.timeoutMs);
			this.pending.set(id, { resolve, timer, tag });
			try {
				this.child.stdin?.write(`${JSON.stringify({ id, verb, ...params })}\n`);
			} catch {
				clearTimeout(timer);
				this.pending.delete(id);
				resolve({ ok: false, error: AUTH_UNAVAILABLE });
			}
		});
	}

	private dispatch(line: string): void {
		if (line.length > HELPER_LINE_LIMIT) return;
		let message: unknown;
		try {
			message = JSON.parse(line);
		} catch {
			return;
		}
		if (!message || typeof message !== "object") return;
		const record = message as Record<string, unknown>;
		if (typeof record.event === "string") {
			if (record.data && typeof record.data === "object") this.onEvent(record.event, capEventData(record.data as Record<string, unknown>));
			return;
		}
		const waiter = typeof record.id === "number" ? this.pending.get(record.id) : undefined;
		if (!waiter) return;
		clearTimeout(waiter.timer);
		this.pending.delete(record.id as number);
		// Lines are processed strictly in arrival order and the reply settles at
		// once: its promise continues in the microtask queue, still inside the turn
		// that read it. No deferral and no later read can jump ahead of it, so an
		// event that shares the answer's moment was dispatched either before the
		// caller's continuation resumed (it registered the flow, see onHelperReply)
		// or was held into the bridge's holding window, which only the extension
		// releases after the router settled the response frame.
		const reply: HelperReply = {
			ok: record.ok === true,
			data: record.data,
			error: record.error as { code: string; message: string } | undefined,
		};
		this.onReply(reply, waiter.tag);
		waiter.resolve(reply);
	}

	private settleExit(): void {
		if (this.exited) return;
		this.exited = true;
		for (const waiter of this.pending.values()) {
			clearTimeout(waiter.timer);
			waiter.resolve({ ok: false, error: AUTH_UNAVAILABLE });
		}
		this.pending.clear();
		this.onExit();
	}

	/** Ends stdin so the helper settles its credential writes and exits; never reused afterwards. */
	retire(): void {
		if (this.retired || this.exited) return;
		this.retired = true;
		try {
			this.child.stdin?.end();
		} catch { /* already gone */ }
	}

	/** Ends stdin so the helper settles its credential writes, then kills after a grace period. */
	async kill(): Promise<void> {
		if (this.exited) return;
		try {
			this.child.stdin?.end();
		} catch { /* already gone */ }
		await new Promise<void>((resolve) => {
			const timer = setTimeout(() => {
				try {
					this.child.kill("SIGKILL");
				} catch { /* keep waiting for exit */ }
			}, HELPER_KILL_GRACE_MS);
			this.child.once("exit", () => {
				clearTimeout(timer);
				resolve();
			});
		});
	}
}

const HELPER_LINE_LIMIT = 1024 * 1024;
const HELPER_KILL_GRACE_MS = 1000;
const DEFAULT_HELPER_TIMEOUT_MS = 10_000;

/**
 * How long an idle helper — one with no open flow and no request in flight —
 * stays warm before its stdin is ended and it exits. Cold-starting the helper
 * costs ~400 ms (a full node boot plus the helper's own ModelRuntime build),
 * and the owner's flow pays that on EVERY gesture that follows a terminal
 * event: cancel, then begin again, is one cold start per attempt. Keeping the
 * helper warm across terminal events makes the next begin ~1 ms; two minutes
 * is far longer than any human pause between gestures (the cancel→restart gap
 * is sub-second), while bounding the warm helper's memory — it holds a full
 * ModelRuntime — to two minutes after the last activity. A fresh gesture
 * always finds a live helper or pays one cold start after two idle minutes;
 * reset, dispose and a session switch still kill it outright.
 */
const HELPER_IDLE_RETIRE_MS = 120_000;

export interface DesktopAuthLoginOptions {
	/** Spawn seam for tests; production spawns `node --experimental-strip-types` on the helper entry. */
	spawn?: (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess;
	/** Deadline for one helper answer; a wedged helper answers `auth_unavailable` instead of hanging. */
	helperTimeoutMs?: number;
}

/**
 * Pi's `ModelRegistry` predates `getProviders()`: the sign-in methods are
 * declared on each provider definition it returns from `getProvider(id)`. This
 * adapter derives the definitions the credential projection reads, so
 * capability reporting is real from a plain session registry.
 */
export function withProviderDefinitions(registry: DesktopAuthRegistry): DesktopAuthRegistry {
	if (typeof (registry as { getProviders?: unknown }).getProviders === "function") return registry;
	const definitions = () => {
		const ids = new Set<string>();
		try {
			for (const model of registry.getAll()) {
				if (typeof (model as { provider?: unknown } | undefined)?.provider === "string") {
					ids.add((model as { provider: string }).provider);
				}
			}
		} catch {
			return [];
		}
		return [...ids].map((id) => {
			try {
				return { id, auth: registry.getProvider?.(id)?.auth };
			} catch {
				return { id, auth: undefined };
			}
		});
	};
	return new Proxy(registry, {
		get(target, property, receiver) {
			if (property === "getProviders") return definitions;
			return Reflect.get(target, property, receiver);
		},
	});
}

const wrappedContexts = new WeakMap<object, unknown>();

/**
 * Wraps a command context so `ctx.modelRegistry` carries the derived provider
 * definitions: the credential-status bridge then reports real `methods` even
 * though the runtime never exposed `getProviders`.
 */
export function withDeclaredProviderMethods(context: unknown): unknown {
	if (!context || typeof context !== "object") return context;
	const cached = wrappedContexts.get(context);
	if (cached) return cached;
	const registry = (context as { modelRegistry?: unknown }).modelRegistry;
	if (!registry || typeof registry !== "object" || typeof (registry as { getProviders?: unknown }).getProviders === "function") {
		return context;
	}
	const enriched = withProviderDefinitions(registry as DesktopAuthRegistry);
	const proxy = new Proxy(context, {
		get(target, property, receiver) {
			if (property === "modelRegistry") return enriched;
			return Reflect.get(target, property, receiver);
		},
	});
	wrappedContexts.set(context, proxy);
	return proxy;
}

/** The registry lives on the extension context, like every other Desktop slice. */
function loginRegistry(context: unknown): DesktopLoginSessionRegistry | undefined {
	const fromContext = (context as { modelRegistry?: unknown } | undefined)?.modelRegistry;
	let registry: DesktopLoginSessionRegistry | undefined;
	if (isDesktopAuthRegistry(fromContext)) registry = fromContext;
	else if (isDesktopAuthRegistry(context)) registry = context;
	return registry ? withProviderDefinitions(registry) : undefined;
}

/** The helper entry, spawned beside the running Pi process. */
function helperEntry(): string {
	return fileURLToPath(new URL("./desktop-auth-helper.ts", import.meta.url));
}

function helperSpawnOptions(): SpawnOptions {
	return {
		stdio: ["pipe", "pipe", "pipe"],
		windowsHide: true,
		// The helper reads credentials and models from the SAME agent directory
		// the chat resolves, whatever environment the launcher used.
		env: { ...process.env, GENTLE_DESKTOP_AGENT_DIR: getAgentDir(), NODE_NO_WARNINGS: "1" },
	};
}

export class DesktopAuthLoginBridge {
	private host: DesktopLoginSessionRegistry | undefined;
	private emit: Emit | undefined;
	private child: HelperChild | undefined;
	private flow: { loginId: string; provider: string } | undefined;
	/** The idle countdown of the CURRENT helper, when it has no flow to serve. Unref'd:
	 * the countdown never keeps a process alive by itself. */
	private idleTimer: ReturnType<typeof setTimeout> | undefined;
	/** Events raised while a request's answer is still unpublished; released behind its response frame by the extension's flush.
	 *
	 * The window belongs to the auth dispatch that OPENED it: `requestId` names
	 * that dispatch and `settled` is set only when that same dispatch has decided
	 * its outcome. A later request may repeat the id string, but it cannot repeat
	 * the dispatch — one that the bridge never handled as the auth method settles
	 * without opening or settling anything, so its flush finds the window here
	 * unsettled and must leave it intact (see flushHeldAfterAnswer).
	 */
	private holding: { events: { event: string; data: Record<string, unknown> }[]; provider: string; requestId?: string; settled?: boolean; ended?: boolean; announced?: string; kind: "begin" | "answer" | "cancel" } | undefined;
	/** Begins parked on another auth turn's wire window (see begin). Each is woken
	 * by every holding mutation, and each re-checks the holding when it runs. */
	private readonly windowWaiters = new Set<() => void>();
	private readonly options: { spawn?: DesktopAuthLoginOptions["spawn"]; helperTimeoutMs: number };

	constructor(options: DesktopAuthLoginOptions = {}) {
		this.options = { helperTimeoutMs: DEFAULT_HELPER_TIMEOUT_MS, ...options };
	}

	/** Bound context comes from the command handler; `emit` from the router. */
	attach(context: unknown, emit: Emit): void {
		this.host = loginRegistry(context);
		this.emit = emit;
	}

 reset(): void {
		// A reset has no request in flight that could still answer: held events are
		// dropped here, never leaked into a later session's flow.
		this.holding = undefined;
		this.wakeWindowWaiters();
		this.cancelFlow("session_changed");
		this.host = undefined;
		this.emit = undefined;
		// A session switch (or an explicit reset) is the one place the helper is
		// killed outright: its runtime belongs to the ended session.
		void this.stopHelper();
	}

	/** Aborts the active flow and kills the helper without publishing, for shutdown. */
	dispose(): void {
		this.holding = undefined;
		this.wakeWindowWaiters();
		this.cancelFlow(undefined);
		void this.stopHelper();
	}

	/**
	 * One request in, at most one outcome out. The event-producing methods open a
	 * holding window for the events their answer shares its moment with (see
	 * `begin`, `answer`, `cancel`); `requestId` ties that window to the
	 * dispatching request, so only the request that owns it can release it. The
	 * release itself is the extension's `flushHeldAfterAnswer`, after the router
	 * settled the response frame — the bridge never releases on its own, because
	 * its outcome promise cannot tell which turn the response frame settles in.
	 * Unknown methods answer `undefined` so the router falls through.
	 */
	handle(method: string, params: Record<string, unknown>, requestId?: string): Promise<DesktopRpcOutcome | undefined> | undefined {
		if (method === "begin_login") return this.begin(params, requestId);
		if (method === "answer_login") return this.answer(params, requestId);
		if (method === "cancel_login") return this.cancel(params, requestId);
		if (method === "logout") return this.logout(params);
		return undefined;
	}

	private async begin(params: Record<string, unknown>, requestId?: string): Promise<DesktopRpcOutcome> {
		const { provider, method } = params;
		if (typeof provider !== "string" || !PROVIDER_ID.test(provider)) return { ok: false, error: INVALID_BEGIN_LOGIN };
		if (typeof method !== "string" || !METHODS.has(method)) return { ok: false, error: INVALID_BEGIN_LOGIN };
		if (Object.keys(params).length !== 2) return { ok: false, error: INVALID_BEGIN_LOGIN };
		// A begin while a flow is ALREADY OPEN supersedes it instead of being
		// refused: the shipped helper's own begin cancels the running flow first
		// (its login_cancelled carries reason "superseded") and then starts the new
		// one, so the bridge simply forwards the request and answers the new
		// loginId. The old flow's terminal event crosses in the same burst as the
		// answer and is held behind this response frame — the client sees the old
		// flow's death before the new flow's first question. The user's wedging
		// failure mode was the old refusal: with no flow the dialog could close and
		// lose the loginId, and every begin after that answered auth_busy forever.
		//
		// The ONE auth_busy that remains is a begin racing ANOTHER BEGIN's wire
		// window: its holding window is open but no flow was announced yet, so
		// there is nothing to supersede, and the wire-ordering window is single — a
		// concurrent begin cannot open its own without destroying the first one's
		// held events. This is not stale local state: it exists only from the
		// in-flight begin's dispatch to the flush behind its answer, and it clears
		// by itself then, so it can never wedge. A begin refused here also never
		// opens a window and never touches the live one, so the in-flight request's
		// holding and registration stay its own.
		//
		// A begin that instead races a CANCEL or ANSWER turn's window is NOT
		// refused: the screen's Cancel closes the dialog and sign-in restarts at
		// once, before the cancel's response frame has settled — that window is
		// not an in-flight begin, it is another turn's release window, and it
		// clears by itself behind that turn's own response frame
		// (flushHeldAfterAnswer). Such a begin WAITS for the release instead
		// (bounded by the helper answer deadline; a wait that outlives it still
		// answers auth_busy rather than hanging), opening no window and touching no
		// flow while it waits. A begin-kind window opening under it — another begin
		// won the race — falls back to the refusal above, so a begin-vs-begin race
		// keeps its closed answer whichever dispatch checked first.
		while (this.holding) {
			if (this.holding.kind === "begin") return { ok: false, error: AUTH_BUSY };
			if (!(await this.waitForWindowRelease())) return { ok: false, error: AUTH_BUSY };
		}
		// The registry is read AFTER the wait, never before: a session reset while
		// a begin was parked on a release window must leave the begin answering
		// auth_unavailable against the detached session, not starting a sign-in on
		// a captured, stale registry.
		const registry = this.host;
		if (!registry) return { ok: false, error: AUTH_UNAVAILABLE };
		// Capability reporting stays real even when the helper cannot start: the
		// session's own provider definitions decide, before any spawn.
		let supported: { providers: { provider: string; methods: string[] }[] };
		try {
			supported = projectAuthStatus(registry);
		} catch {
			return { ok: false, error: AUTH_UNAVAILABLE };
		}
		const row = supported.providers.find((entry) => entry.provider === provider);
		if (!row) return { ok: false, error: UNKNOWN_PROVIDER };
		if (!row.methods.includes(method as "oauth" | "api_key")) return { ok: false, error: METHOD_UNAVAILABLE };
		const child = this.startHelper();
		if (!child) return { ok: false, error: AUTH_UNAVAILABLE };
		// Begin-then-events: the helper writes the answer before its first prompt
		// event, and the proxy holds anything that arrives until this answer has
		// been published on the wire.
		this.holding = { events: [], provider, requestId, kind: "begin" };
		const held = this.holding;
		// The window travels with the request: the helper's answer carries it back
		// as the reply's tag, so the registration below belongs to THIS begin even
		// if some other request's window were current at dispatch time.
		const response = await child.request("begin", { provider, method }, held);
		const loginId = (response.data as { loginId?: unknown } | undefined)?.loginId;
		// The answer line registered the flow synchronously (onHelperReply); the
		// outcome is decided from that registration, never from a later turn. The
		// registration is recorded on the window itself (`announced`), so a terminal
		// event that shared the answer's burst — it clears `flow` before this
		// continuation runs — cannot make a settled outcome look abandoned.
		if (response.ok && typeof loginId === "string" && (this.flow?.loginId === loginId || held.announced === loginId)) {
			// This dispatch decided its outcome: from here its response frame is the
			// next thing the router publishes, and only a flush issued after THAT
			// frame may release the window (flushHeldAfterAnswer).
			held.settled = true;
			// A live flow keeps the helper busy; the idle countdown is (re)armed at
			// the flow's end, never here.
			return { ok: true, data: { loginId } };
		}
		// A failed or abandoned begin announced nothing: the flow it was starting
		// never reached the wire, so its window is DROPPED, never released — no
		// event the helper buffered for it may trail the error frame (B2). The
		// helper stays warm; its idle countdown restarts from this failed gesture.
		if (this.holding === held) {
			this.holding = undefined;
			this.wakeWindowWaiters();
		}
		this.updateIdleRetire();
		return { ok: false, error: closedHelperError(response) };
	}

	/**
	 * Runs synchronously while an answer line is dispatched, before its request
	 * promise settles: the `begin` answer registers the flow and marks the wire
	 * HERE, so no event that shares its moment — or any later one — can reach the
	 * wire ahead of it. This is the bridge's half of the ordering guarantee, and
	 * it never waits for a turn.
	 */
	private onHelperReply(child: HelperChild, reply: HelperReply, tag?: unknown): void {
		// The registration belongs to the begin that opened the window: only a reply
		// carrying THAT request's tag may register, and it takes the provider from
		// its own window — never from whatever slot is current.
		if (!reply.ok || tag === undefined || tag !== this.holding) return;
		const holding = this.holding!;
		if (this.flow) return;
		const loginId = (reply.data as { loginId?: unknown } | undefined)?.loginId;
		if (typeof loginId !== "string") return;
		// The announcement is the child's, not just the slot's: from here on, an
		// event of THIS child may only name the loginId its own begin answer
		// carried — even after the flow was cancelled or ended and the slot
		// cleared, its terminal event still belongs to the announced flow.
		child.announced.set(loginId, holding.provider);
		// A begin that re-announces a loginId THIS child already ended — the same
		// warm helper now serving another flow under a name it handed out before —
		// starts a NEW flow under that name: the old flow's post-terminal gate
		// (child.ended) must not swallow the new flow's events. The gate still
		// holds for every loginId no begin has re-announced, which is the case it
		// was built for (a helper that keeps emitting after a flow's terminal).
		child.ended.delete(loginId);
		// The announcement is recorded on the window independent of the live slot:
		// the begin's continuation reads it from there, so a terminal event that
		// shared the answer's burst — it clears `flow` before the continuation runs
		// — cannot make a settled outcome look abandoned.
		holding.announced = loginId;
		// A terminal event in the same burst already ended the flow: the slot stays
		// empty, and the held terminal publishes behind the response frame. A live
		// flow registers as always.
		if (!holding.ended) this.flow = { loginId, provider: holding.provider };
		// The marker is the begin answer's own position on the wire, published from
		// the reply line itself — it is the response frame's twin, not a flow event,
		// so it does not queue behind the holding it opens (the shipped extension
		// filters the `begin_login` name off the wire; only a recorder seam sees it).
		this.publish("begin_login", { loginId }, { beginMarker: true });
	}

	/**
	 * Publishes everything one request's answer held back, in arrival order; a
	 * terminal event among them ends the helper too. The extension calls this
	 * AFTER the router settled that request's response frame, so a held event can
	 * never precede its response on the wire.
	 *
	 * The release is tied to the dispatch that OPENED the window, not to the id
	 * string alone: a flush is honoured only when it names that request AND that
	 * same auth dispatch has settled its outcome. A request the bridge never
	 * handled as the auth dispatch — refused by the router, rejected before
	 * dispatch, or answered by another slice — settles without opening anything,
	 * so its flush (however often the id string is repeated) finds the window
	 * unsettled and leaves it intact for its own request; and once the owning
	 * flush ran, the window is gone, so every later flush is a no-op.
	 *
	 * The release runs with the holding already cleared, so every event below
	 * publishes through the choke point's no-request path — the same single rule
	 * every other outward publish obeys.
	 */
	flushHeldAfterAnswer(requestId: string | undefined): void {
		const held = this.holding;
		if (!held || held.requestId !== requestId || held.settled !== true) return;
		this.holding = undefined;
		this.wakeWindowWaiters();
		for (const event of held.events) this.publish(event.event, event.data);
		// The helper is never retired here — it stays warm for the session's next
		// gesture. This only (re)arms its idle countdown, which itself does nothing
		// while a flow is alive: a superseding begin's window holds the OLD flow's
		// terminal first, but the new flow registers before the flush runs, and the
		// helper still owns that live flow.
		this.updateIdleRetire();
	}

	private answer(params: Record<string, unknown>, requestId?: string): Promise<DesktopRpcOutcome> {
		const { loginId, promptId, value, cancelled } = params;
		if (typeof loginId !== "string" || typeof promptId !== "string") return Promise.resolve({ ok: false, error: INVALID_ANSWER_LOGIN });
		// Every sibling rejects unknown keys; an answer carries a value or a refusal, never both.
		if (Object.keys(params).some((key) => !ANSWER_KEYS.has(key))) return Promise.resolve({ ok: false, error: INVALID_ANSWER_LOGIN });
		if (cancelled !== undefined && cancelled !== true) return Promise.resolve({ ok: false, error: INVALID_ANSWER_LOGIN });
		if ((value === undefined) === (cancelled === undefined)) return Promise.resolve({ ok: false, error: INVALID_ANSWER_LOGIN });
		if (value !== undefined && typeof value !== "string") return Promise.resolve({ ok: false, error: INVALID_ANSWER_LOGIN });
		const flow = this.flow;
		if (!flow || flow.loginId !== loginId) return Promise.resolve({ ok: false, error: UNKNOWN_LOGIN });
		const child = this.child;
		if (!child) {
			this.flow = undefined;
			return Promise.resolve({ ok: false, error: UNKNOWN_LOGIN });
		}
		// The answer's own events (a completion among them) are held behind its
		// response frame, whatever chunk they arrive in. `announced` names the flow
		// this window acts on, so a terminal it holds is known to be the window's
		// own flow's death (the idle rearm at flush time).
		this.holding = { events: [], provider: flow.provider, requestId, announced: flow.loginId, kind: "answer" };
		this.wakeWindowWaiters();
		const held = this.holding;
		const forwarded = value === undefined ? { loginId, promptId, cancelled: true } : { loginId, promptId, value };
		return child.request("answer", forwarded).then((response) => {
			// The flow was announced before this dispatch opened the window, so even
			// a failed answer's window is released behind its own error frame, never
			// dropped: the flow's death still has to be told.
			held.settled = true;
			// If the answer's own burst ended the flow (a completion), the terminal
			// path or the flush below rearms the idle countdown; a still-live flow
			// keeps the helper busy and the countdown disarmed.
			if (!response.ok) {
				this.updateIdleRetire();
				return { ok: false, error: closedHelperError(response) };
			}
			this.updateIdleRetire();
			return { ok: true, data: { accepted: true } };
		});
	}

	private async cancel(params: Record<string, unknown>, requestId?: string): Promise<DesktopRpcOutcome> {
		const { loginId } = params;
		if (typeof loginId !== "string" || Object.keys(params).length !== 1) return { ok: false, error: INVALID_CANCEL_LOGIN };
		const flow = this.flow;
		if (!flow || flow.loginId !== loginId) return { ok: false, error: UNKNOWN_LOGIN };
		const child = this.child;
		if (!child) {
			this.flow = undefined;
			return { ok: false, error: UNKNOWN_LOGIN };
		}
		// The user's cancellation event follows the cancel response, whatever
		// chunk it arrives in. `announced` names the flow this window acts on (see
		// the answer path).
		this.holding = { events: [], provider: flow.provider, requestId, announced: flow.loginId, kind: "cancel" };
		this.wakeWindowWaiters();
		const held = this.holding;
		const response = await child.request("cancel", { loginId });
		this.flow = undefined;
		// Same rule as the answer: the flow was announced, so its window is
		// released behind this dispatch's own frame whatever the outcome.
		held.settled = true;
		// The flow is gone and the helper has nothing left to do: the idle
		// countdown starts here (the flush behind the response releases the
		// window and rearms it the same way). The helper itself stays warm —
		// the owner's cancel-then-begin-again must not pay a cold start.
		this.updateIdleRetire();
		if (!response.ok) return { ok: false, error: closedHelperError(response) };
		return { ok: true, data: { cancelled: true } };
	}

	private async logout(params: Record<string, unknown>): Promise<DesktopRpcOutcome> {
		const { provider } = params;
		if (typeof provider !== "string" || !PROVIDER_ID.test(provider) || Object.keys(params).length !== 1) {
			return { ok: false, error: INVALID_LOGOUT };
		}
		if (!this.host) return { ok: false, error: AUTH_UNAVAILABLE };
		const child = this.startHelper();
		if (!child) return { ok: false, error: AUTH_UNAVAILABLE };
		const response = await child.request("logout", { provider });
		if (!response.ok) return { ok: false, error: closedHelperError(response) };
		const data = response.data;
		if (!(data && typeof data === "object" && "providers" in (data as Record<string, unknown>))) {
			return { ok: false, error: AUTH_UNAVAILABLE };
		}
		// The helper's runtime removed the credential; the session's own registry
		// still answers from its pre-sign-out snapshot. Refresh it offline — the
		// same call `login_complete` makes — BEFORE the answer publishes, so a
		// status read issued right after this answer agrees with it.
		await this.host.refresh({ allowNetwork: false }).catch(() => undefined);
		// The answer is the same projection `get_auth_status` answers — only
		// `{providers, truncated}`, every row allowlisted — never the helper's
		// raw payload: a frame stuffed with a token, a status `label` or a
		// provider-shaped url loses the extras here. The identity is the empty
		// one: this answer carries no flow, so nothing rides `loginId`/`provider`
		// out either.
		// The logout gesture also restarts the helper's idle countdown: this was
		// its last work for now.
		this.updateIdleRetire();
		return { ok: true, data: sanitizeLoginComplete(data as Record<string, unknown>, {}) };
	}

	private startHelper(): HelperChild | undefined {
		// Any helper acquisition is activity: the idle countdown restarts from the
		// gesture that asked for it.
		this.disarmIdleRetire();
		// A warm, usable helper is reused as-is — across terminal events, flows and
		// cancels — so a gesture that follows one pays no cold start. Only a child
		// that has exited (crashed, killed, idled out) or one whose stdin was ended
		// (retired, wedged, torn down) is replaced.
		if (this.child && !this.child.exited && !this.child.retired) return this.child;
		let child: ChildProcess;
		try {
			const spawn = this.options.spawn ?? defaultSpawn;
			child = spawn(process.execPath, ["--experimental-strip-types", helperEntry()], helperSpawnOptions());
		} catch {
			return undefined;
		}
		const helper = new HelperChild(
			child,
			this.options.helperTimeoutMs,
			(event, data) => this.onHelperEvent(helper, event, data),
			() => {
				// Only the current child retires the bridge state; a killed predecessor must not.
				if (this.child === helper) this.onHelperExit();
			},
			(reply, tag) => this.onHelperReply(helper, reply, tag),
			() => {
				// Only the current child's deadline can stop the bridge state.
				if (this.child === helper) this.onHelperTimeout(helper);
			},
		);
		this.child = helper;
		return helper;
	}

	/** Resolves once the holding holds no non-begin window: the wake is any holding
	 * mutation — the owning flush's release (or drop), a reset, an exit, or a
	 * later window replacing the one the waiter saw. Answers false on the helper
	 * answer deadline, so a begin parked on a window that never releases answers
	 * auth_busy instead of hanging. */
	private async waitForWindowRelease(): Promise<boolean> {
		const deadline = Date.now() + this.options.helperTimeoutMs;
		for (;;) {
			const holding = this.holding;
			if (!holding) return true;
			if (holding.kind === "begin") return false;
			const remaining = deadline - Date.now();
			if (remaining <= 0) return false;
			await new Promise<void>((resolve) => {
				let waiter: () => void = () => {};
				const timer = setTimeout(() => {
					this.windowWaiters.delete(waiter);
					resolve();
				}, remaining);
				waiter = () => {
					clearTimeout(timer);
					this.windowWaiters.delete(waiter);
					resolve();
				};
				this.windowWaiters.add(waiter);
			});
		}
	}

	/** Every holding mutation wakes the window waiters: a cleared, released or
	 * replaced window all change what a parked begin must do next. */
	private wakeWindowWaiters(): void {
		for (const waiter of [...this.windowWaiters]) waiter();
	}

	/** Marks a holding window as having held ITS OWN flow's terminal event, so the
	 * flush behind the response retires the now-idle helper. A terminal for a
	 * DIFFERENT loginId — the superseded flow's cancellation, which shares a
	 * superseding begin's burst and arrives before that begin's answer — must not
	 * mark the window: the new flow it is about to announce is still alive. */
	private markHoldingEnded(held: NonNullable<DesktopAuthLoginBridge["holding"]>, loginId: string): void {
		if (held.announced === loginId) held.ended = true;
	}

	private onHelperEvent(child: HelperChild, event: string, data: Record<string, unknown>): void {
		if (!HELPER_EVENTS.has(event)) return;
		// Only the current child speaks. A replaced, retired-to-death or stopped
		// helper's leftovers — buffered lines included — are not events of any flow
		// the client knows; this is what makes a dead flow's late event impossible
		// (see onHelperTimeout), whatever the child already had in flight.
		if (child !== this.child) return;
		// Only the announced flow's events cross: an event is dropped unless it
		// names a loginId THIS child announced with its own begin answer — and one
		// it never announced is a ghost flow, dropped here, never invented, never
		// forwarded. (Events already held were gated the same way when they
		// arrived; the flush publishes them with the same announced identity.)
		const loginId = typeof data.loginId === "string" ? data.loginId : undefined;
		if (loginId === undefined || !child.announced.has(loginId)) return;
		// The event's identity is the ANNOUNCED flow's, taken from the begin answer
		// this child wrote — never from the frame: a hostile helper cannot use a
		// provider field to carry its own text outward.
		const identity = { loginId, provider: child.announced.get(loginId) };
		// After a flow's terminal frame, nothing more of that loginId crosses, even
		// from the same child: the shipped helper suppresses its own post-terminal
		// events, but the bridge must not depend on that.
		if (child.ended.has(loginId)) return;
		if (TERMINAL_EVENTS.has(event)) {
			child.ended.add(loginId);
			// A terminal event ends the flow: a later answer is `unknown_login`, and
			// the helper has nothing left to do, so it is retired behind the event.
			this.flow = undefined;
			const held = this.holding;
			if (event === "login_complete" && this.host) {
				// The helper's runtime wrote the credential; the session's own registry
				// still answers from its pre-sign-in snapshot until something refreshes
				// it. Refresh it offline — the same call `reload_credentials` makes — so
				// a subsequent `get_auth_status` agrees with this event, and publish the
				// event only once that refresh has settled: "the same projection
				// `get_auth_status` answers" must be true the moment the client sees it.
				// The helper is NOT retired here (it never is on a terminal event): it
				// stays warm for the session's next gesture, and its idle countdown
				// starts at the flush behind this response frame.
				if (held) this.markHoldingEnded(held, loginId);
				else this.updateIdleRetire();
				this.host.refresh({ allowNetwork: false })
					.catch(() => undefined)
					.then(() => this.publish(event, data, { identity }));
				return;
			}
			this.publish(event, data, { identity });
			if (held) this.markHoldingEnded(held, loginId);
			else this.updateIdleRetire();
			return;
		}
		this.publish(event, data, { identity });
	}

	/**
	 * A helper answer missed its deadline. When no flow is registered this was a
	 * `begin` (or a `logout`): the flow the helper was starting was never
	 * announced to the client, so it is dead and no event of it may ever be
	 * published. Of the two ways to make that guarantee — kill the helper, or
	 * mark its flow abandoned — this picks KILLING, because a helper that misses
	 * the begin deadline can never serve the client again (no flow was ever
	 * registered, so every later answer and cancel is `unknown_login`); the slot
	 * must not stay wedged for the session. The kill alone would not make the late event
	 * impossible — a dying child can still drain buffered stdout lines — so the
	 * bridge publishes only from the current child (see onHelperEvent): the
	 * moment `stopHelper` detaches this child, everything it had in flight is
	 * dropped with it. A deadline miss on an answer or cancel leaves the
	 * announced flow live and keeps publishing its events.
	 */
	private onHelperTimeout(child: HelperChild): void {
		if (this.child !== child || this.flow) return;
		void this.stopHelper();
	}

	/** Ends an idle helper's stdin so it settles its credential writes and exits on its own;
	 * a later gesture spawns a fresh helper. The graceful counterpart of `stopHelper`'s kill. */
	private async retireHelper(): Promise<void> {
		this.disarmIdleRetire();
		this.child?.retire();
	}

	/** Rearms the idle countdown from scratch: disarm, then — when the CURRENT
	 * helper is alive, reusable and has no flow to serve — arm it for
	 * HELPER_IDLE_RETIRE_MS. Every end of activity calls this, so the countdown
	 * always measures idleness from the last gesture, never from an earlier one.
	 * Unref'd: the countdown is a cleanup, never a reason for a process to stay
	 * alive.
	 */
	private updateIdleRetire(): void {
		this.disarmIdleRetire();
		const child = this.child;
		if (!child || child.exited || child.retired || this.flow) return;
		this.idleTimer = setTimeout(() => {
			this.idleTimer = undefined;
			// A flow opened between arm and fire, or a replaced child, is not idle.
			if (this.child === child && !child.exited && !child.retired && !this.flow) void this.retireHelper();
		}, HELPER_IDLE_RETIRE_MS);
		this.idleTimer.unref?.();
	}

	/** Cancels a pending idle countdown, if any. */
	private disarmIdleRetire(): void {
		if (this.idleTimer === undefined) return;
		clearTimeout(this.idleTimer);
		this.idleTimer = undefined;
	}

	private onHelperExit(): void {
		this.child = undefined;
		this.disarmIdleRetire();
		const flow = this.flow;
		this.flow = undefined;
		if (!flow) {
			// No flow was ever announced: held events belong to no flow the client
			// knows, so they are dropped, and the request's own error response is
			// what the client sees.
			this.holding = undefined;
			return;
		}
		// The flow died with the helper; the closed code, never a raw exit reason.
		const failure = { event: "login_failed", data: { loginId: flow.loginId, provider: flow.provider, code: "internal_error", message: failureMessage("internal_error") } };
		if (this.holding) {
			// A request is still in flight whose answer this death shares its moment
			// with: the failure queues behind that request's response frame (see
			// publish) instead of jumping it on the wire.
			this.holding.events.push(failure);
			return;
		}
		this.publish(failure.event, failure.data);
	}

	private cancelFlow(reason: "user" | "session_changed" | undefined): void {
		const flow = this.flow;
		this.flow = undefined;
		if (!flow || !reason) return;
		this.publish("login_cancelled", { loginId: flow.loginId, provider: flow.provider, reason });
	}

	private async stopHelper(): Promise<void> {
		this.disarmIdleRetire();
		const child = this.child;
		this.child = undefined;
		if (!child) return;
		await child.kill();
	}

	/**
	 * THE one outward publish. Every path that puts anything event-shaped on the
	 * wire — a helper event, a terminal event, the exit failure, the
	 * session-change cancellation — goes through here and only here, and the
	 * holding window is honoured unconditionally: with a request holding, an
	 * event queues behind that request's response frame in arrival order; with
	 * no request in flight, it publishes at once. The ordering rule lives in
	 * this one place instead of being repeated per caller, so no path — exit,
	 * timeout, cancel, terminal — can reach `emit` around it.
	 *
	 * The single exception is the begin answer's own marker (see
	 * onHelperReply): it IS that answer's position, not a flow event, so it
	 * publishes at reply time and never queues.
	 */
	/**
	 * The projection's own derivation — provider id to the sign-in methods its
	 * definition allows, the same map `get_auth_status` answers — built from this
	 * session's registry. Undefined when no registry is attached or its read
	 * fails; the row sanitiser then keeps the vocabulary filter alone.
	 */
	private providerDerivation(): Map<string, DesktopAuthMethod[]> | undefined {
		if (!this.host) return undefined;
		try {
			return new Map(projectAuthStatus(this.host).providers.map((row) => [row.provider, row.methods]));
		} catch {
			return undefined;
		}
	}

	private publish(event: string, data: Record<string, unknown>, options: { beginMarker?: boolean; identity?: { loginId: string; provider: string } } = {}): void {
		// The one event-payload gate: a failure frame is closed-worded here, before
		// it is held or emitted, so every path that publishes one is covered, and a
		// completion carries only the fields the `get_auth_status` read path exposes.
		// Every terminal frame also takes its identity from the announced flow: no
		// event may carry a `loginId` or `provider` the helper chose for itself.
		// A completion's rows are validated against the projection's own
		// derivation for this session's registry — the same methods map
		// `get_auth_status` answers — so a row cannot claim a method its own
		// definition refuses. Computed only when a completion publishes.
		const payload = gateEventPayload(event, data, options.identity, event === "login_complete" ? this.providerDerivation() : undefined);
		const holding = this.holding;
		if (holding && !options.beginMarker) {
			holding.events.push({ event, data: payload });
			return;
		}
		// Transport failures are never retried as a second response; an emit that
		// throws inside a stdout handler must not crash the session either.
		try {
			this.emit?.(event, payload);
		} catch {
			/* dropped */
		}
	}
}

/**
 * The failure codes a `login_failed` may carry. A `cancelled` flow travels as
 * `login_cancelled`, never as a failure, so it is outside this set.
 */
const FAILURE_CODES: ReadonlySet<Exclude<DesktopLoginFailure, "cancelled">> = new Set(["denied", "exchange_failed", "unsupported_method", "internal_error"]);

/**
 * The only keys a `login_failed` payload may carry. A helper frame stuffed with
 * anything else — urls, link rows, detail blobs — loses the extras here: the
 * payload is allowlisted, never spread through.
 */
/** The fields of one `login_complete` provider row the `get_auth_status` read path exposes; anything else a helper stuffed into the row is dropped here, never forwarded. */
const COMPLETE_ROW_KEYS: readonly string[] = ["provider", "displayName", "configured", "type", "source", "methods"];

/** The source values the `get_auth_status` read path may answer; anything else it scrubs to `null`. */
const COMPLETE_SOURCES: ReadonlySet<string> = new Set(["stored", "runtime", "environment", "models_json", "extension"]);

/** One row of a `login_complete` payload, allowlisted to the read path's own shape. */
function sanitizeCompleteRow(row: Record<string, unknown>, derivation?: ReadonlyMap<string, DesktopAuthMethod[]>): Record<string, unknown> {
	const clean: Record<string, unknown> = {};
	// The read path answers `status?.configured === true` — a boolean, always.
	const configured = row.configured === true;
	for (const key of COMPLETE_ROW_KEYS) {
		const value = row[key];
		if (key === "configured") {
			clean[key] = configured;
		} else if (key === "type") {
			if (value === "oauth" || value === "api_key" || value === null) clean[key] = value;
		} else if (key === "source") {
			// The read path answers `configured && SOURCES[source] ? source : null`
			// — the key is ALWAYS present: a value outside the vocabulary, or one
			// claimed while unconfigured, is `null`, never a dropped key.
			clean[key] = configured && typeof value === "string" && COMPLETE_SOURCES.has(value) ? value : null;
		} else if (key === "methods") {
			if (Array.isArray(value)) {
				const inVocabulary = value.filter((method) => method === "oauth" || method === "api_key");
				// The vocabulary filter alone would still let a row claim a method
				// its own definition refuses. When the projection's own derivation
				// has an entry for THIS row's provider — the same methods map
				// `get_auth_status` answers — the claim is intersected with it;
				// when the derivation has no entry (no provider definitions
				// available, or an id the projection does not list), only the
				// vocabulary filter applies, because there is nothing to prove a
				// refusal against.
				const allowed = derivation?.get(typeof row.provider === "string" ? row.provider : "");
				clean[key] = allowed ? inVocabulary.filter((method) => allowed.includes(method)) : inVocabulary;
			}
		} else if (typeof value === "string") {
			clean[key] = value.length <= DESKTOP_AUTH_LIMITS.displayName ? value : value.slice(0, DESKTOP_AUTH_LIMITS.displayName);
		}
	}
	return clean;
}

/**
 * A `login_complete` passes the read path's own projection: only the identity
 * (the ANNOUNCED flow's, when the bridge supplies it) plus `providers` and
 * `truncated` — the fields `get_auth_status` answers — cross. A row the helper
 * stuffed with anything the read path does not expose (a status `label`, urls,
 * detail blobs) loses the extras here; the payload is allowlisted, never spread
 * through. Applied at the single publish choke point, so every path that
 * publishes the event is covered.
 */
function sanitizeLoginComplete(
	data: Record<string, unknown>,
	identity?: { loginId?: string; provider?: string },
	derivation?: ReadonlyMap<string, DesktopAuthMethod[]>,
): Record<string, unknown> {
	// An identity object the bridge supplies is authoritative field by field:
	// `logout` passes `{}` because its answer carries no flow identity, so
	// nothing the helper stuffed into `loginId`/`provider` crosses either. Only
	// a MISSING identity falls back to the frame, and then only for well-formed
	// strings.
	const loginId = identity ? identity.loginId : typeof data.loginId === "string" ? data.loginId : undefined;
	const provider = identity ? identity.provider : typeof data.provider === "string" ? data.provider : undefined;
	const payload: Record<string, unknown> = {};
	if (loginId !== undefined) payload.loginId = loginId;
	if (provider !== undefined) payload.provider = provider;
	if (Array.isArray(data.providers)) {
		payload.providers = data.providers
			.slice(0, DESKTOP_AUTH_LIMITS.providers)
			.filter((row): row is Record<string, unknown> => row !== null && typeof row === "object" && !Array.isArray(row))
			// The read path answers only plain provider ids; a row whose provider is
			// not one — helper text cannot ride an identity field outward — is
			// dropped here, exactly as projectAuthStatus drops it.
			.filter((row) => typeof row.provider === "string" && PROVIDER_ID.test(row.provider))
			.map((row) => sanitizeCompleteRow(row, derivation));
	}
	if (typeof data.truncated === "boolean") payload.truncated = data.truncated;
	return payload;
}

/**
 * A `login_failed` passes the same closed-wording gate as the helper's answers:
 * the payload is allowlisted to the flow's identity plus the closed failure
 * wording, a code outside the closed set is clamped to `internal_error`, and the
 * message is ALWAYS that code's canonical wording — provider text never crosses,
 * even for a code the helper sent legitimately. Applied at the single publish
 * choke point, so no caller can bypass it and an event queued in a holding
 * window is sanitized before it is held.
 */
function sanitizeLoginFailure(data: Record<string, unknown>, identity?: { loginId: string; provider: string }): Record<string, unknown> {
	const code = typeof data.code === "string" && FAILURE_CODES.has(data.code as Exclude<DesktopLoginFailure, "cancelled">)
		? data.code as Exclude<DesktopLoginFailure, "cancelled">
		: "internal_error";
	const payload: Record<string, unknown> = { code, message: failureMessage(code) };
	// The identity is the ANNOUNCED flow's when the bridge supplies it; without it
	// the payload is the bridge's own closed construction, whose loginId and
	// provider come from the registered flow, never from helper text.
	const loginId = identity ? identity.loginId : typeof data.loginId === "string" ? data.loginId : undefined;
	const provider = identity ? identity.provider : typeof data.provider === "string" ? data.provider : undefined;
	if (loginId !== undefined) payload.loginId = loginId;
	if (provider !== undefined) payload.provider = provider;
	return payload;
}

/** The only helper messages that may cross, keyed by the code they answer with. */
const HELPER_ERROR_MESSAGES: Readonly<Record<string, string>> = {
	invalid_request: INVALID_HELPER_REQUEST.message,
	unknown_provider: UNKNOWN_PROVIDER.message,
	method_unavailable: METHOD_UNAVAILABLE.message,
	auth_busy: AUTH_BUSY.message,
	unknown_login: UNKNOWN_LOGIN.message,
	stale_prompt: STALE_PROMPT.message,
	logout_failed: LOGOUT_FAILED.message,
	auth_unavailable: AUTH_UNAVAILABLE.message,
	internal_error: LOGIN_NOT_STARTED.message,
};

/** One message field of a helper answer is capped; a wedged helper cannot flood the wire. */
const HELPER_MESSAGE_LIMIT = 200;

/** Any string an event carries is capped; the same flood bound on the event side. */
const HELPER_EVENT_TEXT_LIMIT = 1024;

/** One helper event payload after string capping; the shape the bridge publishes. */
type CappedEventData = { [key: string]: CappedEventValue };

/**
 * Caps every string in an event payload; the contract's payloads are flat rows
 * plus one array of flat rows (`links`, `options`), and those rows' strings are
 * capped too. Numbers and booleans are bounded by nature.
 */
function capEventData(data: Record<string, unknown>): CappedEventData {
	const capped: CappedEventData = {};
	for (const [key, item] of Object.entries(data)) capped[key] = capValue(item);
	return capped;
}

/** One capped event value: a string (possibly truncated), an array or record of capped values, or a JSON primitive. */
type CappedEventValue = string | number | boolean | null | CappedEventValue[] | { [key: string]: CappedEventValue };

/** One value of an event payload, capped and shape-preserving at any depth: an array stays an array, a nested object stays an object, and every string inside either is capped. */
function capValue(item: unknown): CappedEventValue {
	if (typeof item === "string") {
		return item.length <= HELPER_EVENT_TEXT_LIMIT ? item : item.slice(0, HELPER_EVENT_TEXT_LIMIT);
	}
	if (Array.isArray(item)) {
		return item.map((row) => capValue(row));
	}
	if (item !== null && typeof item === "object") {
		// A nested plain object recurses: the cap is over every string the
		// payload carries, not only the flat ones — a nested object cannot
		// bypass the flood bound.
		return capEventData(item as Record<string, unknown>);
	}
	// Whatever remains is a JSON primitive (number, boolean, null); nothing
	// else survives a helper JSON line.
	return item as number | boolean | null;
}

/**
 * A helper answer is trusted only when it carries one of the closed codes; its
 * message crosses only from the closed wording, capped. The helper is the only
 * producer today, but the bridge must not depend on that: a message outside the
 * closed set is replaced by the closed wording for its code, never forwarded.
 */
function closedHelperError(response: HelperReply): { code: string; message: string } {
	const error = response.error;
	if (!error || typeof error !== "object" || typeof error.code !== "string" || !HELPER_ERROR_CODES.has(error.code)) {
		return AUTH_UNAVAILABLE;
	}
	const code = error.code;
	const canonical = HELPER_ERROR_MESSAGES[code] ?? AUTH_UNAVAILABLE.message;
	const message =
		typeof error.message === "string"
			&& error.message.length <= HELPER_MESSAGE_LIMIT
			&& Object.values(HELPER_ERROR_MESSAGES).includes(error.message)
			? error.message
			: canonical;
	return { code, message };
}

/**
 * The single event-payload gate: every frame that reaches the wire passes here,
 * held or immediate. A failure is closed-worded, a completion carries only what
 * the read path exposes, and a terminal frame takes its identity from the flow
 * the child announced — never from the frame, so a hostile helper cannot ride a
 * `provider` field outward.
 */
function gateEventPayload(
	event: string,
	data: Record<string, unknown>,
	identity: { loginId: string; provider: string } | undefined,
	derivation?: ReadonlyMap<string, DesktopAuthMethod[]>,
): Record<string, unknown> {
	if (event === "login_failed") return sanitizeLoginFailure(data, identity);
	if (event === "login_complete") return sanitizeLoginComplete(data, identity, derivation);
	if (event === "login_cancelled") {
		// The reason vocabulary is closed: "user", "superseded" (a begin superseded
		// the flow) or "session_changed". Anything else a helper stuffed into the
		// field — a URL can carry a secret — is clamped to "session_changed", never
		// forwarded verbatim.
		const reason = data.reason === "user" || data.reason === "superseded" ? data.reason : "session_changed";
		return identity ? { loginId: identity.loginId, provider: identity.provider, reason } : { ...data, reason };
	}
	return data;
}
