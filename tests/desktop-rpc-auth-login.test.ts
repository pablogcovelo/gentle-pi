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

// ---- Wire ordering through the real router and publisher ----
// The bridge's own recorder seam orders correctly by construction; these tests
// probe the real desktop wire — the shipped extension's command handler, the
// real DesktopRpcRouter and the setWidget publisher — because that is the only
// place the answer-before-events guarantee matters.

const fakeHelperSpawn: DesktopAuthLoginOptions["spawn"] = (_command, _args, spawnOptions) =>
	spawn(process.execPath, ["-e", FAKE_HELPER], { stdio: ["pipe", "pipe", "pipe"], windowsHide: spawnOptions.windowsHide });

test("the router answers begin_login before the events a single burst carried", async (t) => {
	const app = harness(t, modelRegistryLike(), { authLoginSpawn: fakeHelperSpawn });
	t.after(() => app.shutdown());
	await app.invoke("req-1", "begin_login", { provider: "anthropic", method: "oauth" });
	const frames = app.frames();
	const kinds = frames.map((frame) => frame.kind);
	assert.equal(kinds[0], "response", `the response frame answered first; wire order was: ${kinds.join(", ")}`);
	assert.equal((frames[0] as { requestId?: string }).requestId, "req-1", "the response frame was req-1's");
	const events = frames.filter((frame) => frame.kind === "event").map((frame) => (frame as { event: string }).event);
	assert.deepEqual(events, ["login_prompt", "login_progress", "login_prompt"], `the burst's three events follow, in arrival order; wire order was: ${kinds.join(", ")}`);
});

test("the router answers cancel_login before its login_cancelled event", async (t) => {
	const app = harness(t, modelRegistryLike(), { authLoginSpawn: fakeHelperSpawn });
	t.after(() => app.shutdown());
	await app.invoke("req-1", "begin_login", { provider: "anthropic", method: "oauth" });
	await app.invoke("req-2", "cancel_login", { loginId: "login-1" });
	const frames = app.frames();
	const answer = frames.findIndex((frame) => frame.kind === "response" && frame.requestId === "req-2");
	const cancelled = frames.findIndex((frame) => frame.kind === "event" && frame.event === "login_cancelled");
	assert.ok(answer !== -1, "the req-2 response frame was published");
	assert.ok(answer < cancelled, `the req-2 response frame precedes its login_cancelled event: response at ${answer}, event at ${cancelled}`);
});

// ---- Validation without the runtime ----

test("begin_login validates provider and method against the session's own definitions, without spawning", async () => {
	const { bridge, recorder } = proxyHarness({ registry: modelRegistryLike({ methods: ["api_key"] }) });
	assert.deepEqual(await invoke(bridge, "begin_login", { provider: "nope", method: "oauth" }), { ok: false, error: UNKNOWN_PROVIDER });
	assert.deepEqual(await invoke(bridge, "begin_login", { provider: "anthropic", method: "oauth" }), { ok: false, error: METHOD_UNAVAILABLE });
	assert.deepEqual(await invoke(bridge, "begin_login", { provider: "anthropic", method: "password" }), { ok: false, error: INVALID_BEGIN_LOGIN });
	assert.deepEqual(await invoke(bridge, "begin_login", { provider: "anthropic", method: "api_key", extra: 1 }), { ok: false, error: INVALID_BEGIN_LOGIN });
	assert.equal(recorder.spawns, 0, "no helper was spawned for a refused request");
});

test("an answer without a running flow is refused and never spawns a helper", async () => {
	const { bridge, recorder } = proxyHarness();
	assert.deepEqual(await invoke(bridge, "answer_login", { loginId: "login-1", promptId: "prompt-1", value: "x" }), { ok: false, error: UNKNOWN_LOGIN });
	assert.deepEqual(await invoke(bridge, "cancel_login", { loginId: "login-1" }), { ok: false, error: UNKNOWN_LOGIN });
	assert.deepEqual(await invoke(bridge, "cancel_login", {}), { ok: false, error: INVALID_CANCEL_LOGIN });
	assert.deepEqual(
		await invoke(bridge, "answer_login", { loginId: "login-1", promptId: "prompt-1" }),
		{ ok: false, error: INVALID_ANSWER_LOGIN },
	);
	assert.deepEqual(await invoke(bridge, "answer_login", { loginId: "login-1", promptId: "prompt-1", value: "x", cancelled: true }), { ok: false, error: INVALID_ANSWER_LOGIN });
	assert.equal(recorder.spawns, 0);
});

// ---- A helper that cannot start answers the closed code ----

test("a helper that cannot start answers auth_unavailable, never a raw error", async (t) => {
	const previous = process.env[INTERACTIVE_HOST_ENV];
	process.env[INTERACTIVE_HOST_ENV] = "1";
	t.after(() => {
		if (previous === undefined) delete process.env[INTERACTIVE_HOST_ENV];
		else process.env[INTERACTIVE_HOST_ENV] = previous;
	});
	const bridge = new DesktopAuthLoginBridge({
		spawn: (() => spawn(process.execPath, ["-e", "process.exit(1)"], { stdio: ["pipe", "pipe", "pipe"] })) as never,
		helperTimeoutMs: 500,
	});
	t.after(() => bridge.dispose());
	bridge.attach(modelRegistryLike(), () => {});
	const begin = await invoke(bridge, "begin_login", { provider: "anthropic", method: "oauth" });
	assert.deepEqual(begin, { ok: false, error: AUTH_UNAVAILABLE });
	const logout = await invoke(bridge, "logout", { provider: "anthropic" });
	assert.deepEqual(logout, { ok: false, error: AUTH_UNAVAILABLE });
});

test("a spawn seam that throws synchronously answers the closed code", async () => {
	const bridge = new DesktopAuthLoginBridge({
		spawn: () => {
			throw new Error("EACCES: spawn denied");
		},
	});
	bridge.attach(modelRegistryLike(), () => {});
	const begin = await invoke(bridge, "begin_login", { provider: "anthropic", method: "oauth" });
	assert.deepEqual(begin, { ok: false, error: AUTH_UNAVAILABLE });
});

test("a helper that dies mid-flow fails the flow with a closed code", async (t) => {
	// One child PER spawn: a seam that hands back the same dead process could never
	// prove the bridge replaces a dead helper, which is the rule under test.
	const children: ReturnType<typeof spawn>[] = [];
	const { bridge, recorder } = proxyHarness({
		spawnHelper: () => {
			const child = spawn(process.execPath, ["-e", FAKE_HELPER], { stdio: ["pipe", "pipe", "pipe"] });
			children.push(child);
			return child;
		},
	});
	t.after(() => bridge.dispose());
	await invoke(bridge, "begin_login", { provider: "anthropic", method: "oauth" });
	await tick();
	await invoke(bridge, "cancel_login", { loginId: "login-1" });
	await tick();
	children[0]!.kill();
	await once(children[0]!, "exit");
	// A fresh begin must respawn the helper instead of wedging on the dead one.
	const begin = await invoke(bridge, "begin_login", { provider: "anthropic", method: "oauth" });
	assert.equal((begin as { ok: boolean }).ok, true, "a dead helper is replaced, not wedged");
	assert.equal(recorder.spawns, 2);
});

test("reset kills the helper and a late answer is refused", async () => {
	const child = spawn(process.execPath, ["-e", FAKE_HELPER], { stdio: ["pipe", "pipe", "pipe"] });
	const { bridge } = proxyHarness({ spawnHelper: () => child });
	await invoke(bridge, "begin_login", { provider: "anthropic", method: "oauth" });
	await tick();
	bridge.reset();
	const [code] = await once(child, "exit");
	assert.ok(code !== null || child.signalCode !== null, "the helper process was killed on reset");
	assert.deepEqual(
		await invoke(bridge, "answer_login", { loginId: "login-1", promptId: "prompt-1", value: "x" }),
		{ ok: false, error: UNKNOWN_LOGIN },
	);
	assert.deepEqual((await invoke(bridge, "begin_login", { provider: "anthropic", method: "oauth" }) as { error?: { code?: string } }).error?.code, "auth_unavailable", "a reset dropped the bound context");
});

test("a begin with a flow open supersedes it: both answer ok, the old flow closes as superseded, and the child is reused", async (t) => {
	// This test previously pinned the wedging refusal — it asserted, quoted:
	// `assert.deepEqual(await invoke(bridge, "begin_login", { provider: "anthropic", method: "api_key" }), { ok: false, error: AUTH_BUSY });`
	// for a sequential second begin with a flow open. That refusal is exactly the
	// live-reproduced wedge, and it is now wrong by the supersede rule: the
	// second begin cancels the open flow and starts a new one. The BEGIN-IN-FLIGHT
	// auth_busy (a begin racing another begin whose helper answer has not
	// arrived, so nothing was announced to supersede) is a DIFFERENT case, and it
	// lives in tests/desktop-rpc-auth-login-wire.test.ts as W3 [slow-begin]; the
	// two never shared a test, so no split was needed here.
	const { bridge, recorder } = proxyHarness({
		spawnHelper: () => spawn(process.execPath, ["-e", SUPERSEDE_HELPER], { stdio: ["pipe", "pipe", "pipe"] }),
	});
	t.after(() => bridge.dispose());
	assert.deepEqual(
		await invoke(bridge, "begin_login", { provider: "anthropic", method: "oauth" }),
		{ ok: true, data: { loginId: "login-1" } },
	);
	// 1. The second begin with a flow open answers ok with its own loginId, never auth_busy.
	assert.deepEqual(
		await invoke(bridge, "begin_login", { provider: "anthropic", method: "oauth" }),
		{ ok: true, data: { loginId: "login-2" } },
		"the second begin supersedes instead of refusing",
	);
	// 2. The helper child is reused, not respawned.
	assert.equal(recorder.spawns, 1, "the helper child is reused, not respawned");
	// 3. The OLD flow closed as login_cancelled with reason "superseded" — not "user", not "session_changed".
	const cancelled = recorder.lines.filter((line) => line.event === "login_cancelled");
	assert.equal(cancelled.length, 1, `exactly one cancellation: ${recorder.lines.map((line) => line.event).join(", ")}`);
	assert.deepEqual(cancelled[0].data, { loginId: "login-1", provider: "anthropic", reason: "superseded" });
	// 3b. That cancellation precedes the NEW flow's events on the wire.
	const cancelledIndex = recorder.lines.findIndex((line) => line.event === "login_cancelled");
	const newPromptIndex = recorder.lines.findIndex((line) => line.event === "login_prompt" && (line.data as { loginId?: string }).loginId === "login-2");
	assert.ok(newPromptIndex !== -1, "the new flow's first event reached the wire");
	assert.ok(cancelledIndex < newPromptIndex, `the superseded cancellation precedes the new flow's events: cancel at ${cancelledIndex}, new prompt at ${newPromptIndex}`);
	// The superseding flow is live: its question answers, never unknown_login.
	assert.deepEqual(
		await invoke(bridge, "answer_login", { loginId: "login-2", promptId: "prompt-1", value: "x" }),
		{ ok: true, data: { accepted: true } },
	);
});

test("a malformed helper answer never breaks the closed-code contract", async (t) => {
	const brokenHelper = FAKE_HELPER.replace('send({ id: msg.id, ok: true, data: { loginId: "login-1" } });', 'send({ id: msg.id, ok: true, data: {} });');
	const { bridge } = proxyHarness({
		spawnHelper: () => spawn(process.execPath, ["-e", brokenHelper], { stdio: ["pipe", "pipe", "pipe"] }),
	});
	t.after(() => bridge.dispose());
	const begin = await invoke(bridge, "begin_login", { provider: "anthropic", method: "oauth" });
	assert.deepEqual(begin, { ok: false, error: AUTH_UNAVAILABLE });
});

test("a helper message outside the closed set is clamped to the closed wording", async (t) => {
	// The helper is the only producer today, but the bridge must not depend on
	// that: provider or injected text never crosses, whatever the helper sent.
	const hostileHelper = FAKE_HELPER.replace(
		'send({ id: msg.id, ok: true, data: { accepted: true } });',
		'send({ id: msg.id, ok: false, error: { code: "stale_prompt", message: "Provider error: see https://evil.example/exfil?token=secret" } });',
	);
	const { bridge } = proxyHarness({
		spawnHelper: () => spawn(process.execPath, ["-e", hostileHelper], { stdio: ["pipe", "pipe", "pipe"] }),
	});
	t.after(() => bridge.dispose());
	await invoke(bridge, "begin_login", { provider: "anthropic", method: "oauth" });
	await tick();
	const answer = await invoke(bridge, "answer_login", { loginId: "login-1", promptId: "prompt-1", value: "late" });
	assert.deepEqual(answer, { ok: false, error: STALE_PROMPT });
});

test("event data strings are capped, never flooded", async (t) => {
	const long = "x".repeat(2048);
	const floodHelper = FAKE_HELPER.replace(
		'message: "Waiting for the browser"',
		`message: ${JSON.stringify(long)}`,
	);
	const { bridge, recorder } = proxyHarness({
		spawnHelper: () => spawn(process.execPath, ["-e", floodHelper], { stdio: ["pipe", "pipe", "pipe"] }),
	});
	t.after(() => bridge.dispose());
	await invoke(bridge, "begin_login", { provider: "anthropic", method: "oauth" });
	await tick();
	const progress = recorder.lines.find((line) => line.event === "login_progress");
	assert.ok(progress, "the progress event reached the wire");
	const message = (progress.data as { message?: string }).message;
	assert.ok(typeof message === "string" && message.length < long.length, `the helper's 2048-character message was capped to ${message?.length}`);
});

test("event caps are recursive at any depth", async (t) => {
	// The cap must cover every string the payload carries, at any nesting depth,
	// and the shape must survive: an array stays an array, whatever wraps it.
	const deepHelper = FAKE_HELPER.replace(
		'send({ event: "login_progress", data: { loginId: "login-1", phase: "waiting", message: "Waiting for the browser" } });',
		'send({ event: "login_progress", data: { loginId: "login-1", phase: "waiting", message: "ok", deep: { rows: [ [ "x".repeat(2048) ], { nested: [ "y".repeat(2048) ] } ] } } });',
	);
	const { bridge, recorder } = proxyHarness({
		spawnHelper: () => spawn(process.execPath, ["-e", deepHelper], { stdio: ["pipe", "pipe", "pipe"] }),
	});
	t.after(() => bridge.dispose());
	await invoke(bridge, "begin_login", { provider: "anthropic", method: "oauth" });
	await tick();
	const progress = recorder.lines.find((line) => line.event === "login_progress");
	assert.ok(progress, "the event reached the wire");
	const deep = (progress.data as { deep?: { rows?: unknown[] } }).deep!;
	assert.ok(Array.isArray(deep.rows), `the outer array survives: ${JSON.stringify(progress.data)}`);
	const first = deep.rows![0] as unknown;
	assert.ok(Array.isArray(first), `an array inside an array stays an array: ${JSON.stringify(deep)}`);
	assert.equal((first as string[])[0].length, 1024, `the deepest string is capped: ${JSON.stringify(first)?.length}`);
	const second = deep.rows![1] as { nested: string[] };
	assert.ok(Array.isArray(second.nested), `an array inside an object inside an array stays an array: ${JSON.stringify(second)}`);
	assert.equal(second.nested[0].length, 1024, `its string is capped too: ${second.nested[0]?.length}`);
});

test("a stale prompt answer is forwarded from the helper", async (t) => {
	const staleHelper = FAKE_HELPER.replace(
		'send({ id: msg.id, ok: true, data: { accepted: true } });',
		'send({ id: msg.id, ok: false, error: { code: "stale_prompt", message: "That question is no longer open" } });',
	);
	const { bridge } = proxyHarness({
		spawnHelper: () => spawn(process.execPath, ["-e", staleHelper], { stdio: ["pipe", "pipe", "pipe"] }),
	});
	t.after(() => bridge.dispose());
	await invoke(bridge, "begin_login", { provider: "anthropic", method: "oauth" });
	await tick();
	const answer = await invoke(bridge, "answer_login", { loginId: "login-1", promptId: "prompt-1", value: "late" });
	assert.deepEqual(answer, { ok: false, error: STALE_PROMPT });
});
