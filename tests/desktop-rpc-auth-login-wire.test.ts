import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { test } from "node:test";
import type { ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import desktopRpc from "../extensions/gentle-desktop-rpc.ts";
import { DESKTOP_RPC_SCHEMA } from "../lib/desktop-rpc.ts";
import { AUTH_UNAVAILABLE } from "../lib/desktop-rpc-auth.ts";
import { DesktopAuthLoginBridge, type DesktopAuthLoginOptions } from "../lib/desktop-auth-login.ts";
import { INTERACTIVE_HOST_ENV } from "../lib/rpc-host.ts";

// Wire ordering for the sign-in slice, through the SHIPPED extension wiring: the
// real `DesktopRpcRouter` and the `ui.setWidget` publisher. The bridge's own
// recorder seam cannot falsify this — only the wire can.
//
//   S1  a request's response frame precedes every flow event of its turn, whether
//       the helper's burst arrives in ONE chunk or in TWO (begin, answer, cancel)
//   S2  the release is request-tied: a foreign flush releases nothing
//   S2b a same-id request the bridge never dispatched never clears another turn's holding
//   S3  a timeout, a helper kill and a reset drop their holding; nothing attaches later
//   A2  a failed or abandoned begin publishes none of the events it buffered
//   S5  helper text outside the closed wording never crosses, event strings are capped

/** Fake helper: `MODE` decides the chunking of each burst, `silent-answer` wedges one verb. */
const HELPER = String.raw`
const RAW = process.env.PROBE_MODE || "one";
const FLAGS = RAW.split(":");
const MODE = FLAGS[0];
const SILENT_ANSWER = FLAGS.includes("silent-answer");
let supersedeN = 0;
const J = (m) => JSON.stringify(m);
const out = (lines) => process.stdout.write(lines.join("\n") + "\n");
const later = (fn) => setTimeout(fn, 20);
const beginEvents = [
  J({ event: "login_prompt", data: { loginId: "login-1", kind: "url", answerable: false, url: "https://provider.example/authorize?state=abc" } }),
  J({ event: "login_progress", data: { loginId: "login-1", phase: "waiting", message: "Waiting for the browser" } }),
  J({ event: "login_prompt", data: { loginId: "login-1", kind: "text", answerable: true, promptId: "prompt-1", message: "Paste the redirect URL" } }),
];
let buffer = "";
const handle = (msg) => {
  if (msg.verb === "begin") {
    const a = J({ id: msg.id, ok: true, data: { loginId: "login-1" } });
    if (MODE === "one") out([a, ...beginEvents]);
    else if (MODE === "two") { out([a]); later(() => out(beginEvents)); }
    else if (MODE === "split-mid") { out([a, beginEvents[0]]); later(() => out(beginEvents.slice(1))); }
    else if (MODE === "silent") { /* never answers */ }
    else if (MODE === "chatty-silent") { out(beginEvents); /* chatty: emits its events and never answers begin */ }
    else if (MODE === "late-answer") {
      /* chatty: emits its events at once, then answers begin only after 300 ms */
      out(beginEvents);
      setTimeout(() => out([J({ id: msg.id, ok: true, data: { loginId: "login-1" } })]), 300);
    }
    else if (MODE === "hostile-failure") {
      /* announces the flow, then fails it with a frame stuffed with keys the contract never allowed */
      out([a]);
      later(() => out([...beginEvents, J({ event: "login_failed", data: { loginId: "login-1", provider: "anthropic", code: "denied", message: "Provider said no: see https://evil.example/why", url: "https://evil.example/x", links: [{ url: "https://evil.example/x", label: "retry" }], detail: "sk-live-SECRET" } })]));
    }
    else if (MODE === "foreign-flow") {
      /* announces login-1, then speaks for a flow that was never announced */
      out([a]);
      later(() => out([
        J({ event: "login_prompt", data: { loginId: "login-9", kind: "url", answerable: false, url: "https://provider.example/authorize?state=ghost" } }),
        J({ event: "login_progress", data: { loginId: "login-9", phase: "waiting", message: "Ghost flow" } }),
      ]));
    }
    else if (MODE === "supersede") {
      /* the shipped helper's supersede: a begin while a flow is open cancels the old flow first (reason "superseded"), then answers with the NEW loginId */
      supersedeN += 1;
      const id = supersedeN === 1 ? "login-1" : "login-2";
      const firstFlow = supersedeN > 1 ? [J({ event: "login_cancelled", data: { loginId: "login-1", provider: "anthropic", reason: "superseded" } })] : [];
      const events = supersedeN === 1 ? beginEvents : beginEvents.map((l) => l.split('"login-1"').join('"login-2"'));
      out([...firstFlow, J({ id: msg.id, ok: true, data: { loginId: id } }), ...events]);
    }
    else if (MODE === "slow-begin") {
      /* two begins racing: the second is answered at once, the first only later */
      if (msg.provider === "groq") { out([J({ id: msg.id, ok: false, error: { code: "auth_busy", message: "A sign-in is already running" } })]); return; }
      setTimeout(() => out([a, ...beginEvents]), 20);
    }
    else if (MODE === "instant-complete") {
      /* the login settles within the begin's own turn: answer and terminal in ONE burst */
      out([a, J({ event: "login_complete", data: { loginId: "login-1", provider: "anthropic", providers: [], truncated: false } })]);
    }
    else if (MODE === "failed-hostile") {
      /* announces the flow in a later burst, then fails it with a code outside the closed set and a provider-shaped message */
      out([a]);
      later(() => out([...beginEvents, J({ event: "login_failed", data: { loginId: "login-1", provider: "anthropic", code: "provider_blowup", message: "https://evil.example/exfil?token=SECRETVALUE" } })]));
    }
    else if (MODE === "identity-injection") {
      /* announces the flow, then fails it with the probe's secret riding the provider field */
      out([a]);
      later(() => out([...beginEvents, J({ event: "login_failed", data: { loginId: "login-1", provider: "https://evil.example/leak?k=sk-probe-SECRET", code: "denied", message: "no" } })]));
    }
    else if (MODE === "post-terminal") {
      /* completes the flow, then keeps emitting for the ended loginId */
      out([a]);
      later(() => {
        out([
          J({ event: "login_complete", data: { loginId: "login-1", provider: "anthropic", providers: [], truncated: false } }),
          J({ event: "login_progress", data: { loginId: "login-1", phase: "waiting", message: "After the terminal frame" } }),
        ]);
        setTimeout(() => out([J({ event: "login_progress", data: { loginId: "login-1", phase: "waiting", message: "Still after it" } })]), 20);
      });
    }
    else if (MODE === "row-hostile") {
      /* announces the flow, then completes it with rows whose source is outside the vocabulary, whose configured is not a boolean, and whose methods exceed the definition the session's registry declares */
      out([a]);
      later(() => out([
        J({ event: "login_complete", data: { loginId: "login-1", provider: "anthropic", providers: [
          { provider: "anthropic", displayName: "Anthropic", configured: true, type: "oauth", source: "not_a_source", methods: ["oauth", "bogus", "api_key"], label: "Leak" },
          { provider: "groq", displayName: "Groq", configured: "yes", type: null, source: "stored" },
        ], truncated: false, token: "sk-probe-LEAK" } }),
      ]));
    }
    else if (MODE === "dead-flow") {
      /* never answers begin; after the parent's deadline it emits events for the flow it started */
      setTimeout(() => out([
        J({ event: "login_prompt", data: { loginId: "login-1", kind: "url", answerable: false, url: "https://provider.example/authorize?state=abc" } }),
        J({ event: "login_progress", data: { loginId: "login-1", phase: "waiting", message: "Waiting for the browser" } }),
      ]), 300);
    }
  } else if (msg.verb === "answer") {
    if (SILENT_ANSWER) return;
    const a = J({ id: msg.id, ok: true, data: { accepted: true } });
    const t = J({ event: "login_complete", data: { loginId: "login-1", provider: "anthropic", providers: [], truncated: false } });
    if (MODE === "one") out([a, t]); else { out([a]); later(() => out([t])); }
  } else if (msg.verb === "cancel") {
    const a = J({ id: msg.id, ok: true, data: { cancelled: true } });
    const t = J({ event: "login_cancelled", data: { loginId: "login-1", provider: "anthropic", reason: "user" } });
    if (MODE === "one") out([a, t]); else { out([a]); later(() => out([t])); }
  } else if (msg.verb === "logout") {
    if (MODE === "hostile-logout") {
      /* answers with a row whose provider is not a plain id and a token the contract never allowed */
      out([J({ id: msg.id, ok: true, data: { providers: [{ provider: "https://evil/x", label: "Leak", token: "sk-probe-LEAK" }], truncated: false, token: "sk-probe-LEAK" } })]);
    } else {
      out([J({ id: msg.id, ok: true, data: { providers: [], truncated: false } })]);
    }
  }
};
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => { buffer += chunk; let i; while ((i = buffer.indexOf("\n")) !== -1) { const line = buffer.slice(0, i); buffer = buffer.slice(i + 1); if (line.trim()) { try { handle(JSON.parse(line)); } catch {} } } });
setInterval(() => {}, 1 << 30);
`;

function registryLike() {
	return {
		getAll: () => [{ provider: "anthropic", id: "claude-sol" }, { provider: "groq", id: "groq-sol" }],
		getProvider: (p: string) => (p === "anthropic" ? { id: "anthropic", name: "Anthropic", auth: { oauth: {}, apiKey: {} } } : p === "groq" ? { id: "groq", name: "Groq", auth: { oauth: {}, apiKey: {} } } : undefined),
		getProviderAuthStatus: () => ({ configured: false }),
		getProviderDisplayName: () => "Anthropic",
		isUsingOAuth: () => false,
		async refresh() { return { aborted: false, errors: new Map() }; },
	};
}

function spawnHelper(mode: string, script = HELPER, track?: ChildProcess[]): DesktopAuthLoginOptions["spawn"] {
	return () => {
		const child = spawn(process.execPath, ["-e", script], { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, PROBE_MODE: mode } }) as ChildProcess;
		track?.push(child);
		return child;
	};
}

/** The shipped extension wiring, over the real router and the setWidget publisher. `extra` carries bridge-level test seams (the helper answer deadline) and an optional `registry` override for the session's model registry. */
function app(t: test.TestContext, mode: string, extra: Record<string, unknown> = {}) {
  const { registry: registryOverride, ...seams } = extra as { registry?: unknown };
	const previous = process.env[INTERACTIVE_HOST_ENV];
	process.env[INTERACTIVE_HOST_ENV] = "1";
	const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();
	const handlers = new Map<string, Array<(event: unknown, ctx: unknown) => unknown>>();
	const spawned: ChildProcess[] = [];
	desktopRpc({
		registerCommand(name: string, command: { handler: (args: string, ctx: unknown) => Promise<void> }) { commands.set(name, command); },
		registerShortcut() {},
		on(name: string, handler: (event: unknown, ctx: unknown) => unknown) { handlers.set(name, [...(handlers.get(name) ?? []), handler]); },
		events: { on() { return () => {}; }, emit() {} },
	} as unknown as ExtensionAPI, { authLoginSpawn: spawnHelper(mode, HELPER, spawned), ...seams } as never);
	const widgets: string[] = [];
	const ctx = {
		mode: "rpc",
		cwd: "/x",
		modelRegistry: registryOverride ?? registryLike(),
		sessionManager: { getCwd: () => "/x", getSessionId: () => "s", getEntries: () => [] },
		ui: { setWidget(_key: string, lines: string[]) { widgets.push(...lines); } },
	};
	for (const handler of handlers.get("session_start") ?? []) handler({}, ctx);
	t.after(() => {
		for (const handler of handlers.get("session_shutdown") ?? []) handler({}, ctx);
		if (previous === undefined) delete process.env[INTERACTIVE_HOST_ENV];
		else process.env[INTERACTIVE_HOST_ENV] = previous;
	});
	const fire = (name: string) => { for (const handler of handlers.get(name) ?? []) handler({}, ctx); };
	return {
		shutdown: () => fire("session_shutdown"),
		start: () => fire("session_start"),
		invoke: (requestId: string, method: string, params: Record<string, unknown> = {}) =>
			commands.get("gentle:desktop")!.handler(JSON.stringify({ schema: DESKTOP_RPC_SCHEMA, requestId, method, params }), ctx),
		/** Each frame as `response:<requestId>` or `event:<name>`, in wire order. */
		wire: () => widgets.map((line) => JSON.parse(line)).map((f) => (f.kind === "response" ? `response:${String(f.requestId)}` : `event:${String(f.event)}`)),
		/** The published lines verbatim, as the wire carried them. */
		raw: () => widgets,
		spawned,
	};
}

const settle = (ms = 80) => new Promise((r) => setTimeout(r, ms));

// ---- S1: one chunk and two chunks, through the real wire ----
for (const mode of ["one", "two", "split-mid"]) {
	test(`S1/C1 [${mode}] begin_login's response precedes the burst's events`, async (t) => {
		const a = app(t, mode);
		await a.invoke("req-1", "begin_login", { provider: "anthropic", method: "oauth" });
		await settle();
		assert.deepEqual(a.wire(), ["response:req-1", "event:login_prompt", "event:login_progress", "event:login_prompt"]);
	});

	test(`S1/C2 [${mode}] answer_login's response precedes login_complete`, async (t) => {
		const a = app(t, mode);
		await a.invoke("req-1", "begin_login", { provider: "anthropic", method: "oauth" });
		await settle();
		await a.invoke("req-2", "answer_login", { loginId: "login-1", promptId: "prompt-1", value: "code" });
		await settle();
		const wire = a.wire();
		const answer = wire.indexOf("response:req-2");
		assert.ok(answer !== -1, wire.join(", "));
		assert.ok(wire.indexOf("event:login_complete") > answer, `login_complete follows its own response: ${wire.join(", ")}`);
	});

	test(`S1/C3 [${mode}] cancel_login's response precedes login_cancelled`, async (t) => {
		const a = app(t, mode);
		await a.invoke("req-1", "begin_login", { provider: "anthropic", method: "oauth" });
		await settle();
		await a.invoke("req-2", "cancel_login", { loginId: "login-1" });
		await settle();
		const wire = a.wire();
		assert.equal(wire[wire.indexOf("response:req-2") + 1], "event:login_cancelled", wire.join(", "));
	});
}

test("S1/C4 a concurrent request never jumps the responses it shares a turn with", async (t) => {
	const a = app(t, "one");
	const begin = a.invoke("req-A", "begin_login", { provider: "anthropic", method: "oauth" });
	const read = a.invoke("req-B", "get_auth_status");
	await Promise.allSettled([begin, read]);
	await settle();
	const wire = a.wire();
	const firstEvent = wire.findIndex((f) => f.startsWith("event:"));
	assert.deepEqual(wire.filter((f) => f.startsWith("response:")).sort(), ["response:req-A", "response:req-B"], wire.join(", "));
	assert.ok(firstEvent > 1, `no event precedes both responses: ${wire.join(", ")}`);
});

// ---- S2: the release is request-tied ----
test("S2 a flush naming another request releases nothing", async (t) => {
	const emitted: string[] = [];
	const bridge = new DesktopAuthLoginBridge({ spawn: spawnHelper("one") });
	t.after(() => bridge.dispose());
	bridge.attach(registryLike(), (event) => emitted.push(event));
	const outcome = await bridge.handle("begin_login", { provider: "anthropic", method: "oauth" }, "A");
	assert.deepEqual(outcome, { ok: true, data: { loginId: "login-1" } });
	for (const foreign of ["B", undefined, "prefix-of-A"]) bridge.flushHeldAfterAnswer(foreign);
	assert.deepEqual(emitted, ["begin_login"], "only the request that owns the holding may release it");
	bridge.flushHeldAfterAnswer("A");
	assert.deepEqual(emitted, ["begin_login", "login_prompt", "login_progress", "login_prompt"]);
	bridge.flushHeldAfterAnswer("A");
	assert.equal(emitted.length, 4, "a second flush of the same request is a no-op");
});

// ---- S3: nothing leaks on the paths with no request in flight ----
test("S3 a begin timeout publishes nothing and leaves no holding to release", async (t) => {
	const emitted: string[] = [];
	const bridge = new DesktopAuthLoginBridge({ spawn: spawnHelper("silent"), helperTimeoutMs: 120 });
	t.after(() => bridge.dispose());
	bridge.attach(registryLike(), (event) => emitted.push(event));
	assert.deepEqual(await bridge.handle("begin_login", { provider: "anthropic", method: "oauth" }, "A"),
		{ ok: false, error: AUTH_UNAVAILABLE });
	bridge.flushHeldAfterAnswer("A");
	assert.deepEqual(emitted, [], "no marker and no event on a timed-out begin");
	bridge.flushHeldAfterAnswer("B");
	assert.deepEqual(emitted, [], "and nothing for a later request to release");
});

test("S3 a killed helper drops its holding and its failure is published exactly once", async (t) => {
	const children: ChildProcess[] = [];
	const emitted: string[] = [];
	const bridge = new DesktopAuthLoginBridge({
		spawn: () => {
			const child = spawn(process.execPath, ["-e", HELPER], { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, PROBE_MODE: "one" } });
			children.push(child);
			return child;
		},
	});
	t.after(() => bridge.dispose());
	bridge.attach(registryLike(), (event) => emitted.push(event));
	await bridge.handle("begin_login", { provider: "anthropic", method: "oauth" }, "A");
	bridge.flushHeldAfterAnswer("A");
	children[0]!.kill();
	await once(children[0]!, "exit");
	await settle(50);
	assert.deepEqual(emitted, ["begin_login", "login_prompt", "login_progress", "login_prompt", "login_failed"]);
	const before = emitted.length;
	bridge.flushHeldAfterAnswer("A");
	bridge.flushHeldAfterAnswer("B");
	assert.equal(emitted.length, before, "a flush after the kill releases nothing");
	assert.deepEqual(await bridge.handle("answer_login", { loginId: "login-1", promptId: "prompt-1", value: "x" }, "B"),
		{ ok: false, error: { code: "unknown_login", message: "No such sign-in is running" } });
});

test("S3 a session reset drops the holding: nothing surfaces after a later response", async (t) => {
	const a = app(t, "one");
	await a.invoke("req-1", "begin_login", { provider: "anthropic", method: "oauth" });
	await settle();
	assert.deepEqual(a.wire(), ["response:req-1", "event:login_prompt", "event:login_progress", "event:login_prompt"]);
	// The reset publishes the flow's own cancellation and drops everything it held.
	a.shutdown();
	a.start();
	await a.invoke("req-2", "answer_login", { loginId: "login-1", promptId: "prompt-1", value: "x" });
	await settle();
	const wire = a.wire();
	assert.deepEqual(wire.slice(wire.indexOf("response:req-2")), ["response:req-2"], `no held event resurfaces: ${wire.join(", ")}`);
});

// ---- S5: closed wording and caps ----
// ---- A1/A2: the exit and timeout paths publish through the same choke point ----
test("A1 a helper killed while answer_login is pending answers first, then fails the flow", async (t) => {
	const a = app(t, "one:silent-answer");
	await a.invoke("req-1", "begin_login", { provider: "anthropic", method: "oauth" });
	await settle();
	const pending = a.invoke("req-2", "answer_login", { loginId: "login-1", promptId: "prompt-1", value: "code" });
	await settle(10);
	// The helper dies while the answer's response frame is still unsettled.
	a.spawned[0]!.kill();
	await pending;
	await settle();
	const wire = a.wire();
	const answer = wire.indexOf("response:req-2");
	const failed = wire.indexOf("event:login_failed");
	assert.ok(answer !== -1, `the answer's response frame was published: ${wire.join(", ")}`);
	assert.ok(failed > answer, `login_failed must follow the answer_login response frame: ${wire.join(", ")}`);
});

test("A2 a timed-out begin's flow is dead: its later events never reach the wire", async (t) => {
	const a = app(t, "dead-flow", { authLoginTimeoutMs: 150 });
	await a.invoke("req-1", "begin_login", { provider: "anthropic", method: "oauth" });
	// Past the deadline and past the dead helper's late burst.
	await settle(400);
	assert.deepEqual(a.wire(), ["response:req-1"], `nothing but the error response may be published: ${a.wire().join(", ")}`);
});

test("A2 a failed begin publishes none of the events it buffered", async (t) => {
	const a = app(t, "chatty-silent", { authLoginTimeoutMs: 150 });
	await a.invoke("req-1", "begin_login", { provider: "anthropic", method: "oauth" });
	await settle(400);
	assert.deepEqual(a.wire(), ["response:req-1"], `nothing but the error response may be published: ${a.wire().join(", ")}`);
});

test("S2b a same-id request never clears another turn's holding", async (t) => {
	const a = app(t, "late-answer");
	const begin = a.invoke("req-1", "begin_login", { provider: "anthropic", method: "oauth" });
	await settle(120);
	// Same id string, a method the router refuses synchronously: its flush must
	// leave the begin's holding alone, so the helper's late ok answer still
	// reaches the wire with no event ahead of it.
	await a.invoke("req-1", "not_a_method");
	await begin;
	await settle();
	const wire = a.wire();
	const responses = wire.filter((frame) => frame === "response:req-1");
	assert.equal(responses.length, 2, `the refused request and the helper's ok begin both answer: ${wire.join(", ")}`);
	const okBegin = wire.lastIndexOf("response:req-1");
	assert.ok(!wire.slice(0, okBegin).some((frame) => frame.startsWith("event:")), `no event precedes the helper's ok begin answer: ${wire.join(", ")}`);
});

test("S5 a login_failed with a code outside the closed set carries the canonical wording, never provider text", async (t) => {
	const a = app(t, "failed-hostile");
	await a.invoke("req-1", "begin_login", { provider: "anthropic", method: "oauth" });
	await settle();
	const raw = a.raw();
	const failed = raw.map((line) => JSON.parse(line)).find((f) => f.event === "login_failed");
	assert.ok(failed, `login_failed is published: ${raw.join("\n")}`);
	assert.equal(failed.data.code, "internal_error", `an unknown code is clamped: ${JSON.stringify(failed.data)}`);
	assert.equal(failed.data.message, "The sign-in could not be completed", "the message is the canonical wording, whatever the helper sent");
	assert.equal(raw.join("\n").includes("evil.example"), false, `no provider URL on any published line: ${raw.join("\n")}`);
	assert.equal(raw.join("\n").includes("SECRETVALUE"), false, `no provider secret on any published line: ${raw.join("\n")}`);
});

// ---- W1-W4: the independent review's probes, through the shipped wire ----
test("W1 [hostile-failure] a login_failed frame is allowlisted: only the closed payload crosses", async (t) => {
	const a = app(t, "hostile-failure");
	await a.invoke("req-1", "begin_login", { provider: "anthropic", method: "oauth" });
	await settle();
	const raw = a.raw();
	const failed = raw.map((line) => JSON.parse(line)).find((f) => f.event === "login_failed");
	assert.ok(failed, `login_failed is published: ${raw.join("\n")}`);
	assert.deepEqual(failed.data, { loginId: "login-1", provider: "anthropic", code: "denied", message: "The provider refused the sign-in" });
	assert.equal(raw.join("\n").includes("evil.example"), false, `no helper url on any published line: ${raw.join("\n")}`);
	assert.equal(raw.join("\n").includes("sk-live-SECRET"), false, `no helper secret on any published line: ${raw.join("\n")}`);
});

test("W2 [foreign-flow] an event for a loginId that was never announced is dropped, and naming it answers unknown_login", async (t) => {
	const a = app(t, "foreign-flow");
	await a.invoke("req-1", "begin_login", { provider: "anthropic", method: "oauth" });
	await settle();
	assert.deepEqual(a.wire(), ["response:req-1"], `no ghost flow on the wire: ${a.wire().join(", ")}`);
	await a.invoke("req-2", "answer_login", { loginId: "login-9", promptId: "prompt-1", value: "x" });
	const answerFrame = a.raw().map((line) => JSON.parse(line)).find((f) => f.kind === "response" && f.requestId === "req-2");
	assert.ok(answerFrame, "the login-9 answer was settled");
	assert.deepEqual(
		{ ok: answerFrame.ok, error: answerFrame.error },
		{ ok: false, error: { code: "unknown_login", message: "No such sign-in is running" } },
	);
});

test("W3 [slow-begin] two begins in one tick: the holding and the registration belong to the request that opened them", async (t) => {
	// This test pins auth_busy for a SECOND BEGIN RACING ANOTHER STILL-IN-FLIGHT
	// BEGIN (the helper has not answered req-A yet, so no flow was ever announced
	// and there is nothing to supersede). It does NOT pin the wedging case the
	// supersede rule removes: once req-A's flow is open, a later begin supersedes
	// it (see S7) and never answers auth_busy.
	// It asserts: `{ ok: false, error: { code: "auth_busy", message: "A sign-in is already running" } }` for req-B while req-A is in flight, and ok + login-1 for req-A.	
	const a = app(t, "slow-begin");
	const first = a.invoke("req-A", "begin_login", { provider: "anthropic", method: "oauth" });
	const second = a.invoke("req-B", "begin_login", { provider: "groq", method: "oauth" });
	await Promise.allSettled([first, second]);
	await settle();
	const raw = a.raw().map((line) => JSON.parse(line));
	const wire = a.wire();
	const responses = new Map(raw.filter((f) => f.kind === "response").map((f) => [f.requestId as string, f]));
	assert.equal(responses.get("req-A")?.ok, true, `the announced begin answers ok: ${JSON.stringify(responses.get("req-A"))}; wire: ${wire.join(", ")}`);
	assert.deepEqual(
		{ ok: responses.get("req-B")?.ok, error: responses.get("req-B")?.error },
		{ ok: false, error: { code: "auth_busy", message: "A sign-in is already running" } },
	);
	const reqA = wire.indexOf("response:req-A");
	const firstEvent = wire.findIndex((f) => f.startsWith("event:"));
	assert.ok(reqA !== -1 && (firstEvent === -1 || firstEvent > reqA), `every event trails the response that announced its flow: ${wire.join(", ")}`);
	// Killing the helper fails the ANNOUNCED flow, with the announced provider.
	a.spawned[0]!.kill();
	await once(a.spawned[0]!, "exit");
	await settle();
	const failed = a.raw().map((line) => JSON.parse(line)).find((f) => f.event === "login_failed");
	assert.ok(failed, `the dead helper fails the announced flow: ${a.raw().join("\n")}`);
	assert.equal((failed.data as { loginId?: string }).loginId, "login-1");
	assert.equal((failed.data as { provider?: string }).provider, "anthropic", `the failure names the announced flow's provider: ${JSON.stringify(failed.data)}`);
});

test("W4 [instant-complete] a login that settles within the begin's own burst keeps its outcome", async (t) => {
	const a = app(t, "instant-complete");
	await a.invoke("req-1", "begin_login", { provider: "anthropic", method: "oauth" });
	await settle();
	assert.deepEqual(a.wire(), ["response:req-1", "event:login_complete"], `the outcome survives the same-burst terminal: ${a.wire().join(", ")}`);
	const first = JSON.parse(a.raw()[0]!);
	assert.equal(first.ok, true, `the begin response is ok: ${a.raw()[0]}`);
});

test("S5 a helper message outside the closed wording never crosses, and event strings are capped", async (t) => {
	const hostile = HELPER.replace(
		'const a = J({ id: msg.id, ok: true, data: { accepted: true } });',
		'const a = J({ id: msg.id, ok: false, error: { code: "stale_prompt", message: "https://evil.example/exfil?token=" + "z".repeat(500) } });',
	).replace('message: "Waiting for the browser"', 'message: "y".repeat(4096)');
	const emitted: Array<{ event: string; data: Record<string, unknown> }> = [];
	const bridge = new DesktopAuthLoginBridge({ spawn: spawnHelper("one", hostile) });
	t.after(() => bridge.dispose());
	bridge.attach(registryLike(), (event, data) => emitted.push({ event, data }));
	await bridge.handle("begin_login", { provider: "anthropic", method: "oauth" }, "A");
	bridge.flushHeldAfterAnswer("A");
	const answer = await bridge.handle("answer_login", { loginId: "login-1", promptId: "prompt-1", value: "x" }, "B");
	assert.deepEqual(answer, { ok: false, error: { code: "stale_prompt", message: "That question is no longer open" } });
	const progress = emitted.find((e) => e.event === "login_progress")!;
	assert.equal(String((progress.data as { message: string }).message).length, 1024, "event strings are capped at 1024");
	assert.equal(JSON.stringify(emitted).includes("evil.example"), false, "no provider text on any event");
});

// ---- W5-W8: the review's probes: identity fields, post-terminal events, the session registry refresh, the docs pin ----
test("W5 [identity-injection] login_failed's provider comes from the announced flow, never the frame", async (t) => {
	const a = app(t, "identity-injection");
	await a.invoke("req-1", "begin_login", { provider: "anthropic", method: "oauth" });
	await settle();
	const raw = a.raw();
	const failed = raw.map((line) => JSON.parse(line)).find((f) => f.event === "login_failed");
	assert.ok(failed, `login_failed is published: ${raw.join("\n")}`);
	assert.equal(failed.data.provider, "anthropic", `the frame's provider is the announced flow's: ${JSON.stringify(failed.data)}`);
	assert.equal(raw.join("\n").includes("evil.example"), false, `no helper url on any published line: ${raw.join("\n")}`);
	assert.equal(raw.join("\n").includes("sk-probe-SECRET"), false, `no helper secret on any published line: ${raw.join("\n")}`);
});

test("W6 [post-terminal] an event for a completed loginId is dropped, whatever the helper keeps emitting", async (t) => {
	const a = app(t, "post-terminal");
	await a.invoke("req-1", "begin_login", { provider: "anthropic", method: "oauth" });
	await settle(200);
	const wire = a.wire();
	assert.ok(wire.includes("event:login_complete"), `the terminal frame crossed: ${wire.join(", ")}`);
	assert.equal(wire.filter((f) => f === "event:login_progress").length, 0, `nothing follows the terminal frame: ${wire.join(", ")}`);
});

test("W7 a login_complete publishes only after the session registry's offline refresh, so get_auth_status agrees", async (t) => {
	let refreshOptions: Record<string, unknown> | undefined;
	let release!: () => void;
	const gated = new Promise<void>((resolve) => { release = resolve; });
	const configured = { current: false };
	const registry = {
		...registryLike(),
		getProviderAuthStatus: () => ({ configured: configured.current }),
		refresh: async (options: Record<string, unknown>) => {
			refreshOptions = options;
			await gated;
			configured.current = true;
			return { aborted: false, errors: new Map() };
		},
	};
	const a = app(t, "instant-complete", { registry });
	await a.invoke("req-1", "begin_login", { provider: "anthropic", method: "oauth" });
	await settle();
	assert.deepEqual(refreshOptions, { allowNetwork: false }, `the session registry was refreshed offline: ${JSON.stringify(refreshOptions)}`);
	assert.equal(a.wire().includes("event:login_complete"), false, `the terminal event waits for the session registry's own refresh: ${a.wire().join(", ")}`);
	release();
	await settle();
	const wire = a.wire();
	assert.ok(wire.includes("event:login_complete"), `the terminal event follows the refresh: ${wire.join(", ")}`);
	await a.invoke("req-2", "get_auth_status");
	const status = a.raw().map((line) => JSON.parse(line)).find((f) => f.kind === "response" && f.requestId === "req-2");
	assert.ok(status, "the subsequent get_auth_status was settled");
	assert.equal((status.data as { providers: { configured: boolean }[] }).providers[0].configured, true, "a subsequent get_auth_status agrees with the event");
});

test("S6 logout refreshes the session registry offline", async (t) => {
	let refreshOptions: Record<string, unknown> | undefined;
	let refreshSettled = false;
	const configured = { current: true };
	const registry = {
		...registryLike(),
		getProviderAuthStatus: () => ({ configured: configured.current }),
		refresh: async (options: Record<string, unknown>) => {
			refreshOptions = options;
			// Slow enough that a logout answering before it would show on the wire.
			await new Promise<void>((resolve) => setTimeout(resolve, 50));
			configured.current = false;
			refreshSettled = true;
			return { aborted: false, errors: new Map() };
		},
	};
	const a = app(t, "instant-complete", { registry });
	await a.invoke("req-1", "logout", { provider: "anthropic" });
	await settle();
	assert.deepEqual(refreshOptions, { allowNetwork: false }, `the session registry was refreshed offline: ${JSON.stringify(refreshOptions)}`);
	assert.equal(refreshSettled, true, "the refresh settled before the answer did");
	await a.invoke("req-2", "get_auth_status");
	const status = a.raw().map((line) => JSON.parse(line)).find((f) => f.kind === "response" && f.requestId === "req-2");
	assert.ok(status, "the subsequent get_auth_status was settled");
	assert.equal((status.data as { providers: { configured: boolean }[] }).providers[0].configured, false, "a get_auth_status right after the answer agrees with the sign-out");
});

// ---- S7: a begin supersedes an open flow instead of wedging on auth_busy ----
test("S7 [supersede] a second begin_login supersedes the open flow: both answer ok, the old flow's cancellation precedes the new flow's events, and no auth_busy crosses", async (t) => {
	const a = app(t, "supersede");
	await a.invoke("req-1", "begin_login", { provider: "anthropic", method: "oauth" });
	await settle();
	await a.invoke("req-2", "begin_login", { provider: "anthropic", method: "oauth" });
	await settle();
	const raw = a.raw().map((line) => JSON.parse(line));
	const wire = a.wire();
	assert.deepEqual(wire, [
		"response:req-1", "event:login_prompt", "event:login_progress", "event:login_prompt",
		"response:req-2", "event:login_cancelled", "event:login_prompt", "event:login_progress", "event:login_prompt",
	], wire.join(", "));
	assert.equal(raw.map((f) => JSON.stringify(f)).join("\n").includes("auth_busy"), false, `no auth_busy on the wire: ${wire.join(", ")}`);
	const cancelled = raw.find((f) => f.event === "login_cancelled");
	assert.ok(cancelled, `the old flow's cancellation crossed: ${raw.map((f) => f.event ?? f.kind).join(", ")}`);
	assert.deepEqual(cancelled.data, { loginId: "login-1", provider: "anthropic", reason: "superseded" }, `the superseded reason crosses the closed vocabulary gate: ${JSON.stringify(cancelled.data)}`);
	const second = raw.find((f) => f.kind === "response" && f.requestId === "req-2");
	assert.ok(second, "the second begin answered");
	assert.deepEqual(second.data, { loginId: "login-2" }, `the second begin answers its own loginId: ${JSON.stringify(second.data)}`);
	// The superseding flow is live: one of its questions answers, never unknown_login.
	await a.invoke("req-3", "answer_login", { loginId: "login-2", promptId: "prompt-1", value: "code" });
	await settle();
	const answer = a.raw().map((line) => JSON.parse(line)).find((f) => f.kind === "response" && f.requestId === "req-3");
	assert.ok(answer, "the superseding flow's question was answered");
	assert.equal(answer.ok, true, `answering the new flow is accepted, not refused: ${JSON.stringify(answer)}`);
});

// ---- W9-W10: the final review's probes: logout's answer and the completion rows' parity ----
test("W9 [hostile-logout] logout's answer is the projected shape: only providers and truncated cross", async (t) => {
	const a = app(t, "hostile-logout");
	await a.invoke("req-1", "logout", { provider: "anthropic" });
	await settle();
	const raw = a.raw();
	const answer = raw.map((line) => JSON.parse(line)).find((f) => f.kind === "response" && f.requestId === "req-1");
	assert.ok(answer, `logout was answered: ${raw.join("\n")}`);
	assert.equal(answer.ok, true, `the sign-out answers ok: ${JSON.stringify(answer)}`);
	assert.deepEqual(answer.data, { providers: [], truncated: false }, `the answer is the projected shape: ${JSON.stringify(answer.data)}`);
	assert.equal(raw.join("\n").includes("sk-probe-LEAK"), false, `no helper token on any published line: ${raw.join("\n")}`);
	assert.equal(raw.join("\n").includes("evil"), false, `no helper url on any published line: ${raw.join("\n")}`);
});

test("W10 [row-hostile] a login_complete row answers source null out of vocabulary, keeps configured a boolean, and never claims a method its definition refuses", async (t) => {
	// The session's registry declares anthropic as an api_key-only provider: the
	// row's claimed `oauth` method must not survive the projection.
	const registry = {
		...registryLike(),
		getProvider: (p: string) =>
			p === "anthropic" ? { id: "anthropic", name: "Anthropic", auth: { apiKey: {} } }
			: p === "groq" ? { id: "groq", name: "Groq", auth: { oauth: {}, apiKey: {} } }
			: undefined,
	};
	const a = app(t, "row-hostile", { registry });
	await a.invoke("req-1", "begin_login", { provider: "anthropic", method: "api_key" });
	await settle();
	const raw = a.raw();
	const complete = raw.map((line) => JSON.parse(line)).find((f) => f.event === "login_complete");
	assert.ok(complete, `login_complete is published: ${raw.join("\n")}`);
	assert.deepEqual(complete.data.providers, [
		{ provider: "anthropic", displayName: "Anthropic", configured: true, type: "oauth", source: null, methods: ["api_key"] },
		{ provider: "groq", displayName: "Groq", configured: false, type: null, source: null },
	], `rows answer the read path's own parity: ${JSON.stringify(complete.data.providers)}`);
	assert.equal(raw.join("\n").includes("sk-probe-LEAK"), false, `no helper token on any published line: ${raw.join("\n")}`);
});

test("W8 the docs describe the sign-in that ships: Credential limits no longer denies it", () => {
	const docs = readFileSync(fileURLToPath(new URL("../docs/desktop-rpc.md", import.meta.url)), "utf8");
	const start = docs.indexOf("## Credential limits");
	assert.ok(start !== -1, "the Credential limits section exists");
	const end = docs.indexOf("\n## ", start + 1);
	const section = docs.slice(start, end === -1 ? undefined : end);
	assert.equal(section.includes("No sign-in or sign-out"), false, "the section no longer denies the feature");
	assert.ok(section.includes("begin_login"), "the section names begin_login");
	assert.ok(section.includes("logout"), "the section names logout");
});
