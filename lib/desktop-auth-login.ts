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
