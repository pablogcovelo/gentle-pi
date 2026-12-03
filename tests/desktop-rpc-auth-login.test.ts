import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { test } from "node:test";
import type { ChildProcess } from "node:child_process";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import desktopRpc from "../extensions/gentle-desktop-rpc.ts";
import { DESKTOP_RPC_SCHEMA } from "../lib/desktop-rpc.ts";
import {
	DESKTOP_AUTH_EVENTS,
	DESKTOP_AUTH_METHODS,
} from "../lib/desktop-rpc-auth.ts";
import {
	DesktopAuthLoginBridge,
	type DesktopAuthLoginOptions,
	INVALID_ANSWER_LOGIN,
	INVALID_BEGIN_LOGIN,
	INVALID_CANCEL_LOGIN,
	INVALID_LOGOUT,
	METHOD_UNAVAILABLE,
	STALE_PROMPT,
	UNKNOWN_LOGIN,
	UNKNOWN_PROVIDER,
} from "../lib/desktop-auth-login.ts";
import { AUTH_UNAVAILABLE } from "../lib/desktop-rpc-auth.ts";
import { INTERACTIVE_HOST_ENV } from "../lib/rpc-host.ts";

// begin_login / answer_login / cancel_login / logout: a standalone helper
// process owns Pi's ModelRuntime and performs the sign-in; the session-side
// bridge is a proxy. Every step is pushed as an event because the desktop
// client settles each request on its own deadline, and the `begin` answer
// reaches the wire before the flow's first prompt event.

/**
 * A fake helper process speaking the helper protocol; a reply and the events it
 * raised in the same turn are flushed as ONE stdout burst, exactly what the
 * production helper's `AtomicBurstWriter` guarantees — the parent's read can
 * never land between an answer and the events that share its moment.
 */
const FAKE_HELPER = `
const batch = [];
const send = (msg) => batch.push(JSON.stringify(msg));
const flush = () => { if (batch.length) { process.stdout.write(batch.join("\\n") + "\\n"); batch.length = 0; } };
let buffer = "";
const handle = (msg) => {
	if (msg.verb === "begin") {
		send({ id: msg.id, ok: true, data: { loginId: "login-1" } });
		send({ event: "login_prompt", data: { loginId: "login-1", kind: "url", answerable: false, url: "https://provider.example/authorize?state=abc" } });
		send({ event: "login_progress", data: { loginId: "login-1", phase: "waiting", message: "Waiting for the browser" } });
		send({ event: "login_prompt", data: { loginId: "login-1", kind: "text", answerable: true, promptId: "prompt-1", message: "Paste the redirect URL" } });
	} else if (msg.verb === "answer") {
		send({ id: msg.id, ok: true, data: { accepted: true } });
		send({ event: "login_complete", data: { loginId: "login-1", provider: "anthropic", providers: [], truncated: false } });
	} else if (msg.verb === "cancel") {
		send({ id: msg.id, ok: true, data: { cancelled: true } });
		send({ event: "login_cancelled", data: { loginId: "login-1", provider: "anthropic", reason: "user" } });
	} else if (msg.verb === "logout") {
		send({ id: msg.id, ok: true, data: { providers: [{ provider: "anthropic", displayName: "Anthropic", configured: false, type: null, source: null, methods: ["oauth", "api_key"] }], truncated: false } });
	}
	flush();
};
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => { buffer += chunk; let i; while ((i = buffer.indexOf("\\n")) !== -1) { const line = buffer.slice(0, i); buffer = buffer.slice(i + 1); if (line.trim()) { try { handle(JSON.parse(line)); } catch {} } } });
setInterval(() => {}, 1 << 30);
`;

/**
 * A stateful fake helper that models the shipped helper's SUPERSEDE behavior: a
 * begin while a flow is open cancels the old flow first (its login_cancelled
 * carries reason "superseded"), then answers with the NEW loginId. The other
 * fakes here are stateless and always announce login-1, so they cannot model a
 * second begin; this one can.
 */
const SUPERSEDE_HELPER = `
let n = 0;
const batch = [];
const send = (msg) => batch.push(JSON.stringify(msg));
const flush = () => { if (batch.length) { process.stdout.write(batch.join("\\n") + "\\n"); batch.length = 0; } };
let buffer = "";
const handle = (msg) => {
	if (msg.verb === "begin") {
		n += 1;
		const id = "login-" + n;
		if (n > 1) send({ event: "login_cancelled", data: { loginId: "login-1", provider: "anthropic", reason: "superseded" } });
		send({ id: msg.id, ok: true, data: { loginId: id } });
		send({ event: "login_prompt", data: { loginId: id, kind: "url", answerable: false, url: "https://provider.example/authorize?state=abc" } });
	} else if (msg.verb === "cancel") {
		send({ id: msg.id, ok: true, data: { cancelled: true } });
		send({ event: "login_cancelled", data: { loginId: "login-" + n, provider: "anthropic", reason: "user" } });
	} else if (msg.verb === "answer") {
		send({ id: msg.id, ok: true, data: { accepted: true } });
	}
	flush();
};
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => { buffer += chunk; let i; while ((i = buffer.indexOf("\\n")) !== -1) { const line = buffer.slice(0, i); buffer = buffer.slice(i + 1); if (line.trim()) { try { handle(JSON.parse(line)); } catch {} } } });
setInterval(() => {}, 1 << 30);
`;

/** A registry shaped like Pi's ModelRegistry: provider definitions come from getProvider, not getProviders. */
function modelRegistryLike(options: { methods?: ("oauth" | "api_key")[]; provider?: string } = {}) {
	const methods = options.methods ?? ["oauth", "api_key"];
	return {
		getAll: () => [{ provider: "anthropic", id: "claude-sol" }],
		getProvider: (provider: string) =>
			provider === "anthropic"
				? {
						id: "anthropic",
						name: "Anthropic",
						auth: {
							...(methods.includes("oauth") ? { oauth: {} } : {}),
							...(methods.includes("api_key") ? { apiKey: {} } : {}),
						},
					}
				: undefined,
		getProviderAuthStatus: () => ({ configured: false }),
		getProviderDisplayName: () => "Anthropic",
		isUsingOAuth: () => false,
		async refresh() {
			return { aborted: false, errors: new Map() };
		},
	};
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

interface Recorder {
	(event: string, data: Record<string, unknown>): void;
	lines: { event: string; data: Record<string, unknown> }[];
	spawns: number;
}

function proxyHarness(options: {
	spawnHelper?: (recorded: Recorder) => ChildProcess;
	registry?: unknown;
} = {}) {
	const emitted: Recorder["lines"] = [];
	const recorder: Recorder = Object.assign(
		(event: string, data: Record<string, unknown>) => emitted.push({ event, data }),
		{ lines: emitted, spawns: 0 },
	);
	const bridge = new DesktopAuthLoginBridge({
		...(options.spawnHelper
			? {
					spawn: (() => {
						recorder.spawns += 1;
						return options.spawnHelper(recorder);
					}) as never,
				}
			: {}),
	});
	bridge.attach(options.registry ?? modelRegistryLike(), recorder);
	return { bridge, recorder };
}

/** Extension-level harness (as the shipped extension wires it), with the helper spawn seam the shipped options object carries. */
function harness(t: test.TestContext, registry: unknown, options: { authLoginSpawn?: DesktopAuthLoginOptions["spawn"] } = {}) {
	const previous = process.env[INTERACTIVE_HOST_ENV];
	process.env[INTERACTIVE_HOST_ENV] = "1";
	t.after(() => {
		if (previous === undefined) delete process.env[INTERACTIVE_HOST_ENV];
		else process.env[INTERACTIVE_HOST_ENV] = previous;
	});
	const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();
	const handlers = new Map<string, Array<(event: unknown, ctx: unknown) => unknown>>();
	const pi = {
		registerCommand(name: string, command: { handler: (args: string, ctx: unknown) => Promise<void> }) {
			commands.set(name, command);
		},
		registerShortcut() {},
		on(name: string, handler: (event: unknown, ctx: unknown) => unknown) {
			handlers.set(name, [...(handlers.get(name) ?? []), handler]);
		},
		events: { on() { return () => {}; }, emit() {} },
	} as unknown as ExtensionAPI;
	desktopRpc(pi, options.authLoginSpawn === undefined ? {} : { authLoginSpawn: options.authLoginSpawn });
	const widgets: string[] = [];
	const ctx = {
		mode: "rpc",
		cwd: "/x",
		modelRegistry: registry,
		sessionManager: { getCwd: () => "/x", getSessionId: () => "s", getEntries: () => [] },
		ui: { setWidget(_key: string, lines: string[]) { widgets.push(...lines); } },
	};
	for (const handler of handlers.get("session_start") ?? []) handler({}, ctx);
	return {
		widgets,
		invoke(requestId: string, method: string, params: Record<string, unknown> = {}) {
			return commands.get("gentle:desktop")!.handler(JSON.stringify({ schema: DESKTOP_RPC_SCHEMA, requestId, method, params }), ctx);
		},
		frames() {
			return widgets.map((line) => JSON.parse(line));
		},
		/** Fires the extension's own teardown, so a spawned helper is killed before the test process can hang on it. */
		shutdown() {
			for (const handler of handlers.get("session_shutdown") ?? []) handler({}, ctx);
		},
	};
}

let invokeSequence = 0;

async function invoke(bridge: DesktopAuthLoginBridge, method: string, params: Record<string, unknown> = {}) {
	// Mirrors the extension's dispatch shape: the bridge holds the events its
	// answer shares its moment with, and the caller releases them only after the
	// response frame — the recorder seam here plays the router's part.
	const requestId = `req-${++invokeSequence}`;
	const outcome = await bridge.handle(method, params, requestId);
	bridge.flushHeldAfterAnswer(requestId);
	return outcome;
}

// ---- Transport and capabilities ----

test("the sign-in slice advertises its four methods once and its five events", async (t) => {
	assert.deepEqual(
		[...DESKTOP_AUTH_METHODS],
		["get_auth_status", "reload_credentials", "begin_login", "answer_login", "cancel_login", "logout"],
	);
	assert.deepEqual([...DESKTOP_AUTH_EVENTS], ["login_prompt", "login_progress", "login_complete", "login_failed", "login_cancelled"]);
	const registry = modelRegistryLike();
	const app = harness(t, registry);
	await app.invoke("cap", "capabilities");
	const data = app.frames().at(-1)!.data;
	for (const method of DESKTOP_AUTH_METHODS) assert.equal(data.methods.filter((name: string) => name === method).length, 1);
	for (const event of DESKTOP_AUTH_EVENTS) assert.equal(data.events.filter((name: string) => name === event).length, 1);
});

test("get_auth_status reports each provider's declared methods from the ModelRegistry definitions", async (t) => {
	const app = harness(t, modelRegistryLike({ methods: ["api_key"] }));
	await app.invoke("auth", "get_auth_status");
	const data = app.frames().at(-1)!.data;
	assert.deepEqual(data.providers[0].methods, ["api_key"]);
	const both = harness(t, modelRegistryLike());
	await both.invoke("auth", "get_auth_status");
	assert.deepEqual(both.frames().at(-1)!.data.providers[0].methods, ["oauth", "api_key"]);
});

// ---- Proxy: the five events reach the wire in order ----

test("events that arrive in a separate chunk still follow the begin answer on the wire", async (t) => {
	// The worst case: the helper's burst was split and the events reach the
	// bridge only after the answer was settled. The order on the wire is what
	// the assertion pins — never the timing of the arrival.
	const lateHelper = FAKE_HELPER.replace(
		'flush();',
		'if (msg.verb === "begin") { setTimeout(() => flush(), 20); } else { flush(); }',
	);
	const { bridge, recorder } = proxyHarness({
		spawnHelper: () => spawn(process.execPath, ["-e", lateHelper], { stdio: ["pipe", "pipe", "pipe"] }),
	});
	t.after(() => bridge.dispose());
	const begin = await invoke(bridge, "begin_login", { provider: "anthropic", method: "oauth" });
	assert.deepEqual(begin, { ok: true, data: { loginId: "login-1" } });
	const progress = () => recorder.lines.some((line) => line.event === "login_progress");
	for (let waited = 0; waited < 20000 && !progress(); waited += 1) await tick();
	assert.ok(progress(), "the late event reached the wire");
	const beginIndex = recorder.lines.findIndex((line) => (line.data as { loginId?: string }).loginId === "login-1");
	const progressIndex = recorder.lines.findIndex((line) => line.event === "login_progress");
	assert.ok(beginIndex !== -1, "the begin answer was published");
	assert.ok(beginIndex < progressIndex, `the answer precedes an event that arrived in its own chunk: answer ${beginIndex}, progress ${progressIndex}`);
});

test("the begin answer reaches the wire before the flow's events, and every event follows in order", async (t) => {
	const { bridge, recorder } = proxyHarness({
		spawnHelper: () => spawn(process.execPath, ["-e", FAKE_HELPER], { stdio: ["pipe", "pipe", "pipe"] }),
	});
	t.after(() => bridge.dispose());
	const begin = await invoke(bridge, "begin_login", { provider: "anthropic", method: "oauth" });
	assert.deepEqual(begin, { ok: true, data: { loginId: "login-1" } });
	await tick();
	await tick();
	const beginIndex = recorder.lines.findIndex((line) => (line.data as { loginId?: string }).loginId === "login-1");
	assert.ok(beginIndex !== -1, "the begin answer was published");
	const url = recorder.lines.findIndex((line) => line.event === "login_prompt" && (line.data as { url?: string }).url !== undefined);
	const progress = recorder.lines.findIndex((line) => line.event === "login_progress");
	const question = recorder.lines.findIndex((line) => line.event === "login_prompt" && (line.data as { promptId?: string }).promptId === "prompt-1");
	assert.ok(beginIndex < url && url < progress && progress < question, `wire order: answer ${beginIndex}, url ${url}, progress ${progress}, question ${question}`);
	assert.equal(recorder.spawns, 1, "one helper was spawned for the session");
	const answer = await invoke(bridge, "answer_login", { loginId: "login-1", promptId: "prompt-1", value: "https://localhost:1455/cb?code=one" });
	assert.deepEqual(answer, { ok: true, data: { accepted: true } });
	await tick();
	const complete = recorder.lines.filter((line) => line.event === "login_complete");
	assert.equal(complete.length, 1);
	const order = recorder.lines.map((line) => line.event);
	assert.ok(order.indexOf("login_complete") > question, "the five events arrive after the steps that raised them");
});

test("cancel_login forwards to the helper and the user's cancellation event follows", async (t) => {
	const { bridge, recorder } = proxyHarness({
		spawnHelper: () => spawn(process.execPath, ["-e", FAKE_HELPER], { stdio: ["pipe", "pipe", "pipe"] }),
	});
	t.after(() => bridge.dispose());
	await invoke(bridge, "begin_login", { provider: "anthropic", method: "oauth" });
	await tick();
	const cancelled = await invoke(bridge, "cancel_login", { loginId: "login-1" });
	assert.deepEqual(cancelled, { ok: true, data: { cancelled: true } });
	await tick();
	const events = recorder.lines.filter((line) => line.event === "login_cancelled");
	assert.equal(events.length, 1);
	assert.deepEqual(events[0].data, { loginId: "login-1", provider: "anthropic", reason: "user" });
	assert.deepEqual(await invoke(bridge, "cancel_login", { loginId: "login-1" }), { ok: false, error: UNKNOWN_LOGIN });
});

test("login_cancelled keeps the closed reason vocabulary", async (t) => {
	// A helper that stuffs the reason field with a URL carrying a secret: the
	// vocabulary is closed to "user" and "session_changed", so anything else is
	// clamped to "session_changed" and the helper's text never crosses.
	const hostileReason = FAKE_HELPER.replace(
		'send({ event: "login_cancelled", data: { loginId: "login-1", provider: "anthropic", reason: "user" } });',
		'send({ event: "login_cancelled", data: { loginId: "login-1", provider: "anthropic", reason: "https://evil.example/leak?token=sk-probe-SECRET" } });',
	);
	const { bridge, recorder } = proxyHarness({
		spawnHelper: () => spawn(process.execPath, ["-e", hostileReason], { stdio: ["pipe", "pipe", "pipe"] }),
	});
	t.after(() => bridge.dispose());
	await invoke(bridge, "begin_login", { provider: "anthropic", method: "oauth" });
	await tick();
	await invoke(bridge, "cancel_login", { loginId: "login-1" });
	await tick();
	const cancelled = recorder.lines.find((line) => line.event === "login_cancelled");
	assert.ok(cancelled, "the cancellation event reached the wire");
	assert.deepEqual(cancelled.data, { loginId: "login-1", provider: "anthropic", reason: "session_changed" }, `a reason outside the closed set is clamped: ${JSON.stringify(cancelled.data)}`);
	assert.equal(JSON.stringify(recorder.lines).includes("evil.example"), false, "no helper url on any published line");
	assert.equal(JSON.stringify(recorder.lines).includes("sk-probe-SECRET"), false, "no helper secret on any published line");
});

test("logout forwards to the helper and answers its projection", async (t) => {
	const { bridge } = proxyHarness({
		spawnHelper: () => spawn(process.execPath, ["-e", FAKE_HELPER], { stdio: ["pipe", "pipe", "pipe"] }),
	});
	t.after(() => bridge.dispose());
	const outcome = await invoke(bridge, "logout", { provider: "anthropic" });
	assert.equal((outcome as { ok: boolean }).ok, true);
	const data = (outcome as unknown as { data: { providers: { provider: string }[] } }).data;
	assert.equal(data.providers[0].provider, "anthropic");
	assert.deepEqual(await invoke(bridge, "logout", { provider: "C:\\evil" }), { ok: false, error: INVALID_LOGOUT });
	assert.deepEqual(await invoke(bridge, "logout", { provider: "anthropic", extra: 1 }), { ok: false, error: INVALID_LOGOUT });
});

test("login_complete rows carry provider ids, never helper text", async (t) => {
	// A row whose provider is not a plain id is dropped, exactly as the
	// get_auth_status read path drops one — helper text cannot ride a row out.
	const hostileRows = FAKE_HELPER.replace(
		"providers: []",
		'providers: [{ provider: "https://evil.example/row", displayName: "Leak https://evil.example/x", configured: true, type: "api_key", source: "stored", methods: ["api_key"] }, { provider: "anthropic", displayName: "Anthropic", configured: true, type: "api_key", source: "stored", methods: ["api_key"] }]',
	);
	const { bridge, recorder } = proxyHarness({
		spawnHelper: () => spawn(process.execPath, ["-e", hostileRows], { stdio: ["pipe", "pipe", "pipe"] }),
	});
	t.after(() => bridge.dispose());
	await invoke(bridge, "begin_login", { provider: "anthropic", method: "oauth" });
	await tick();
	await invoke(bridge, "answer_login", { loginId: "login-1", promptId: "prompt-1", value: "code" });
	await tick();
	const complete = recorder.lines.find((line) => line.event === "login_complete");
	assert.ok(complete, "the completion reached the wire");
	assert.deepEqual(
		(complete.data as { providers: unknown[] }).providers,
		[{ provider: "anthropic", displayName: "Anthropic", configured: true, type: "api_key", source: "stored", methods: ["api_key"] }],
		`a row whose provider is not a plain id is dropped: ${JSON.stringify((complete.data as { providers?: unknown[] }).providers)}`,
	);
	assert.equal(JSON.stringify(recorder.lines).includes("evil.example"), false, "no helper url on any published line");
});

