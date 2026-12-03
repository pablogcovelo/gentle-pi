import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { AtomicBurstWriter, DesktopAuthHelperServer, type HelperRuntime } from "../lib/desktop-auth-helper.ts";

// The helper is the process that owns Pi's ModelRuntime for sign-in: JSON lines
// on stdio, one request in, at most one answer out plus the flow's events, and
// one ordering guarantee the client depends on — the `begin` answer is written
// before the first prompt event, because a prompt that arrives before the
// answer was lost by the desktop client.

const HELPER_PATH = fileURLToPath(new URL("../lib/desktop-auth-helper.ts", import.meta.url));

/** Env for a helper runtime against a temporary agent directory: no network, no real credentials. */
function isolatedEnv(agentDir: string): NodeJS.ProcessEnv {
	// The helper prefers GENTLE_DESKTOP_AGENT_DIR over Pi's own agent dir, so the
	// temporary directory must win unconditionally: a developer-exported value
	// inherited from process.env would otherwise point a real sign-in outside the
	// sandbox this env promises.
	return { ...process.env, PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: "1", NODE_NO_WARNINGS: "1", GENTLE_DESKTOP_AGENT_DIR: agentDir };
}

/** In-order line reader over a child's stdout; `next()` awaits lines that have not arrived yet. */
function lineReader(child: ChildProcess) {
	const lines: Record<string, unknown>[] = [];
	const waiters: Array<(line: Record<string, unknown>) => void> = [];
	let buffer = "";
	child.stdout?.setEncoding("utf8");
	child.stdout?.on("data", (chunk: string) => {
		buffer += chunk;
		let index = buffer.indexOf("\n");
		while (index !== -1) {
			const line = buffer.slice(0, index);
			buffer = buffer.slice(index + 1);
			index = buffer.indexOf("\n");
			if (!line.trim()) continue;
			const value = JSON.parse(line) as Record<string, unknown>;
			const waiter = waiters.shift();
			if (waiter) waiter(value);
			else lines.push(value);
		}
	});
	return {
		lines,
		next(timeoutMs = 10000): Promise<Record<string, unknown>> {
			const ready = lines.shift();
			if (ready) return Promise.resolve(ready);
			return new Promise((resolve, reject) => {
				const timer = setTimeout(() => reject(new Error(`no helper line within ${timeoutMs}ms`)), timeoutMs);
				waiters.push((value) => {
					clearTimeout(timer);
					resolve(value);
				});
			});
		},
	};
}

function startHelper(agentDir: string, env: NodeJS.ProcessEnv = process.env): ChildProcess {
	return spawn(process.execPath, ["--experimental-strip-types", HELPER_PATH], {
		env: isolatedEnv(agentDir).length ? { ...env, ...isolatedEnv(agentDir) } : isolatedEnv(agentDir),
		stdio: ["pipe", "pipe", "pipe"],
		windowsHide: true,
	});
}

function tempAgentDir(t: test.TestContext): string {
	const agentDir = mkdtempSync(join(tmpdir(), "gentle-desktop-auth-"));
	t.after(() => rmSync(agentDir, { recursive: true, force: true }));
	return agentDir;
}

/** A provider in the built-in catalog with an interactive api-key login, present in every Pi build. */
const KEY_PROVIDER = "anthropic";

// ---- Helper protocol against a real runtime ----
// Both runtime tests below drive a real `ModelRuntime` against a temporary
// agent directory: no network and no real credentials. The api-key half of a
// sign-in is proven end to end; the OAuth half cannot be proven here because a
// real OAuth flow needs a browser to open the authorization URL and answer the
// loopback callback, so only the provider rows' declared methods are asserted.

test("helper status lists the runtime's providers, each with a methods array", async (t) => {
	const agentDir = tempAgentDir(t);
	const child = startHelper(agentDir);
	const reader = lineReader(child);
	t.after(async () => {
		child.stdin?.end();
		await exited(child, 3000);
	});
	child.stdin?.write(`${JSON.stringify({ id: 1, verb: "status" })}\n`);
	const response = await reader.next();
	assert.equal(response.id, 1);
	assert.equal(response.ok, true);
	const providers = (response.data as { providers?: unknown[] }).providers;
	assert.ok(Array.isArray(providers), "status answers a providers list");
	assert.ok(providers.length > 0, "the runtime catalog lists providers");
	for (const row of providers) {
		const record = row as { provider?: unknown; methods?: unknown };
		assert.equal(typeof record.provider, "string");
		assert.ok(Array.isArray(record.methods), `row ${String(record.provider)} carries a methods array`);
		for (const method of record.methods as unknown[]) assert.ok(method === "oauth" || method === "api_key");
	}
	// Catalog-dependent rows are skipped when absent, never the whole test.
	const anthropic = providers.find((row) => (row as { provider: string }).provider === KEY_PROVIDER) as
		| { methods: string[] }
		| undefined;
	if (anthropic) {
		assert.ok(anthropic.methods.includes("oauth"), "a provider with an oauth definition declares it");
		assert.ok(anthropic.methods.includes("api_key"), "a provider with an api-key definition declares it");
	}
});

test("a synthetic api key travels begin, prompt, answer, configured, logout, gone", async (t) => {
	const agentDir = tempAgentDir(t);
	const synthetic = "sk-synthetic-gentle-0001";
	const scrubbed = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_OAUTH_TOKEN", "ANTHROPIC_FEDERATION_RULE_ID", "ANTHROPIC_ORGANIZATION_ID", "ANTHROPIC_IDENTITY_TOKEN_FILE", "ANTHROPIC_SERVICE_ACCOUNT_ID", "ANTHROPIC_WORKSPACE_ID"];
	const saved = new Map(scrubbed.map((name) => [name, process.env[name]]));
	for (const name of scrubbed) delete process.env[name];
	t.after(() => {
		for (const [name, value] of saved) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
	});
	const child = spawn(process.execPath, ["--experimental-strip-types", HELPER_PATH], {
		env: isolatedEnv(agentDir),
		stdio: ["pipe", "pipe", "pipe"],
		windowsHide: true,
	});
	const reader = lineReader(child);
	t.after(async () => {
		child.stdin?.end();
		await exited(child, 3000);
	});
	const send = (message: Record<string, unknown>) => child.stdin?.write(`${JSON.stringify(message)}\n`);
	send({ id: 1, verb: "status" });
	const status = await reader.next();
	const providers = (status.data as { providers: { provider: string; methods: string[] }[] }).providers;
	const row = providers.find((entry) => entry.provider === KEY_PROVIDER && entry.methods.includes("api_key"));
	if (!row) return; // catalog-dependent: skip the assertions when the row is absent
	send({ id: 2, verb: "begin", provider: row.provider, method: "api_key" });
	const begin = await reader.next();
	assert.equal(begin.ok, true, "begin answers before any event");
	const loginId = (begin.data as { loginId: string }).loginId;
	const prompt = await reader.next();
	assert.equal(prompt.event, "login_prompt");
	assert.equal((prompt.data as { answerable?: boolean }).answerable, true);
	const promptId = (prompt.data as { promptId: string }).promptId;
	send({ id: 3, verb: "answer", loginId, promptId, value: synthetic });
	const answer = await reader.next();
	assert.equal(answer.ok, true);
	const complete = await reader.next();
	assert.equal(complete.event, "login_complete");
	send({ id: 4, verb: "status" });
	const configured = await reader.next();
	const configuredRow = (configured.data as { providers: { provider: string; configured: boolean; type: string | null }[] }).providers
		.find((entry) => entry.provider === row.provider);
	assert.equal(configuredRow?.configured, true, "the runtime reports the provider configured after the round trip");
	assert.equal(configuredRow?.type, "api_key");
	send({ id: 5, verb: "logout", provider: row.provider });
	const logout = await reader.next();
	assert.equal(logout.ok, true);
	send({ id: 6, verb: "status" });
	const cleared = await reader.next();
	const clearedRow = (cleared.data as { providers: { provider: string; configured: boolean }[] }).providers
		.find((entry) => entry.provider === row.provider);
	assert.equal(clearedRow?.configured, false, "logout removed the credential");
	// The synthetic key went child-inward only; it is never echoed back out.
	assert.equal(JSON.stringify(reader.lines).includes(synthetic), false, "no answer line ever carries the key");
});

// ---- The session snapshot stays stale until an offline refresh ----
// The helper owns its own ModelRuntime; the chat session's pre-existing runtime
// does not learn of the sign-in by itself. This is the defect the bridge's
// terminal-event refresh (lib/desktop-auth-login.ts) exists to close: the
// session registry is refreshed ({allowNetwork: false}) behind login_complete
// so a subsequent get_auth_status agrees with the event.

test("after a helper sign-in the session's own runtime stays stale until refresh({allowNetwork:false})", async (t) => {
	const agentDir = tempAgentDir(t);
	const synthetic = "sk-synthetic-gentle-0002";
	const scrubbed = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_OAUTH_TOKEN", "ANTHROPIC_FEDERATION_RULE_ID", "ANTHROPIC_ORGANIZATION_ID", "ANTHROPIC_IDENTITY_TOKEN_FILE", "ANTHROPIC_SERVICE_ACCOUNT_ID", "ANTHROPIC_WORKSPACE_ID"];
	const saved = new Map(scrubbed.map((name) => [name, process.env[name]]));
	for (const name of scrubbed) delete process.env[name];
	t.after(() => {
		for (const [name, value] of saved) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
	});
	// The session's own runtime, built the way the chat session builds it, BEFORE the helper signs in.
	const sessionRuntime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: null, allowModelNetwork: false });
	const child = spawn(process.execPath, ["--experimental-strip-types", HELPER_PATH], {
		env: isolatedEnv(agentDir),
		stdio: ["pipe", "pipe", "pipe"],
		windowsHide: true,
	});
	const reader = lineReader(child);
	t.after(async () => {
		child.stdin?.end();
		await exited(child, 3000);
	});
	const send = (message: Record<string, unknown>) => child.stdin?.write(`${JSON.stringify(message)}\n`);
	send({ id: 1, verb: "status" });
	const status = await reader.next();
	const providers = (status.data as { providers: { provider: string; methods: string[] }[] }).providers;
	const row = providers.find((entry) => entry.provider === KEY_PROVIDER && entry.methods.includes("api_key"));
	if (!row) return; // catalog-dependent: skip the assertions when the row is absent
	send({ id: 2, verb: "begin", provider: row.provider, method: "api_key" });
	const begin = await reader.next();
	assert.equal(begin.ok, true);
	const loginId = (begin.data as { loginId: string }).loginId;
	const prompt = await reader.next();
	assert.equal(prompt.event, "login_prompt");
	const promptId = (prompt.data as { promptId: string }).promptId;
	send({ id: 3, verb: "answer", loginId, promptId, value: synthetic });
	const answer = await reader.next();
	assert.equal(answer.ok, true);
	const complete = await reader.next();
	assert.equal(complete.event, "login_complete");
	// The helper's own view is current: the sign-in is visible to its runtime.
	send({ id: 4, verb: "status" });
	const helperStatus = await reader.next();
	const helperRow = (helperStatus.data as { providers: { provider: string; configured: boolean }[] }).providers
		.find((entry) => entry.provider === row.provider);
	assert.equal(helperRow?.configured, true, "the helper view is configured:true after sign-in");
	// The pre-existing session runtime does not learn of it by itself.
	assert.equal(sessionRuntime.getProviderAuthStatus(row.provider).configured, false, "the pre-existing session runtime is configured:false until it is refreshed");
	await sessionRuntime.refresh({ allowNetwork: false });
	assert.equal(sessionRuntime.getProviderAuthStatus(row.provider).configured, true, "the session runtime is configured:true after refresh({allowNetwork:false})");
});

// ---- Ordering guarantee ----

function fakeRuntime(overrides: Partial<HelperRuntime> = {}): HelperRuntime {
	return {
		getAll: () => [{ provider: KEY_PROVIDER }],
		getProviderAuthStatus: () => ({ configured: false }),
		getProviderDisplayName: () => "Anthropic",
		getProviders: () => [{ id: KEY_PROVIDER, auth: { oauth: {}, apiKey: {} } }],
		isUsingOAuth: () => false,
		refresh: async () => ({ aborted: false, errors: new Map() }),
		logout: async () => {},
		settleCredentialWrites: async () => {},
		login: async () => {
			throw new Error("not scripted");
		},
		...overrides,
	} as HelperRuntime;
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

test("the begin answer is written before a prompt the login raised synchronously", () => {
	const lines: Record<string, unknown>[] = [];
	const prompts: unknown[] = [];
	const runtime = fakeRuntime({
		login: (_provider: string, _type: string, interaction: { prompt: (prompt: unknown) => Promise<string>; notify: (event: unknown) => void }) => {
			// The reported blocker: a runtime that notifies before begin answers.
			interaction.notify({ type: "progress", message: "Preparing sign-in" });
			prompts.push(interaction.prompt({ type: "secret", message: "Enter Anthropic API key" }));
			return new Promise(() => {});
		},
	});
	const server = new DesktopAuthHelperServer(runtime, (line) => lines.push(JSON.parse(line) as Record<string, unknown>));
	server.handleLine(JSON.stringify({ id: 1, verb: "begin", provider: KEY_PROVIDER, method: "api_key" }));
	assert.equal((lines[0] as { id: number }).id, 1, "the answer comes first");
	assert.equal((lines[0] as { ok: boolean }).ok, true);
	assert.equal((lines[0] as { data: { loginId: string } }).data.loginId, "login-1");
	const events = lines.slice(1);
	assert.equal((events[0] as { event: string }).event, "login_progress", "the queued notice follows the answer");
	assert.equal((events[1] as { event: string }).event, "login_prompt", "the queued question follows the notice");
	assert.equal(typeof (events[1] as { data: { promptId?: string } }).data.promptId, "string");
});

// ---- Atomic bursts ----

const drainMicrotasks = () => new Promise<void>((resolve) => queueMicrotask(() => queueMicrotask(() => resolve())));

test("lines written in one turn flush as a single write, in order", async () => {
	const chunks: string[] = [];
	const writer = new AtomicBurstWriter({ write: (chunk: string) => chunks.push(chunk) } as unknown as NodeJS.WritableStream);
	writer.write(JSON.stringify({ id: 1, ok: true }));
	writer.write(JSON.stringify({ event: "login_prompt" }));
	await drainMicrotasks();
	const bursts = chunks.map((chunk) => chunk.split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>));
	assert.deepEqual(bursts, [[{ id: 1, ok: true }, { event: "login_prompt" }]], "one flush carried both lines of the turn");
	writer.write(JSON.stringify({ id: 2, ok: true }));
	await drainMicrotasks();
	assert.deepEqual(
		chunks.map((chunk) => chunk.split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>)),
		[[{ id: 1, ok: true }, { event: "login_prompt" }], [{ id: 2, ok: true }]],
		"the next turn flushed separately, in write order",
	);
});

// ---- Cancel settles ----

test("cancel aborts the runtime's signal, settles the flow, and frees the slot", async () => {
	const lines: Record<string, unknown>[] = [];
	const signals: AbortSignal[] = [];
	let loginRejected: unknown;
	let settled: Promise<void> | undefined;
	const runtime = fakeRuntime({
		login: (_provider: string, _type: string, interaction: { signal: AbortSignal }) => {
			signals.push(interaction.signal);
			const pending = new Promise((_resolve, reject) => {
				interaction.signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })), { once: true });
			});
			// The flow's own promise, observed: the abort listener must REJECT it, which is
			// what tells the helper to end the flow instead of waiting forever.
			settled = pending.then(() => undefined, (error: unknown) => { loginRejected = error; });
			return pending;
		},
	});
	const server = new DesktopAuthHelperServer(runtime, (line) => lines.push(JSON.parse(line) as Record<string, unknown>));
	server.handleLine(JSON.stringify({ id: 1, verb: "begin", provider: KEY_PROVIDER, method: "oauth" }));
	server.handleLine(JSON.stringify({ id: 2, verb: "cancel", loginId: "login-1" }));
	assert.equal(signals[0]?.aborted, true, "the runtime's signal fired");
	assert.equal((lines[1] as { id: number }).id, 2);
	assert.deepEqual((lines[1] as { data: unknown }).data, { cancelled: true });
	await tick();
	await settled;
	assert.equal((loginRejected as { name?: string } | undefined)?.name, "AbortError", "the abort listener rejected the flow");
	const cancelled = lines.filter((line) => (line as { event?: string }).event === "login_cancelled");
	assert.equal(cancelled.length, 1);
	assert.deepEqual((cancelled[0] as { data: unknown }).data, { loginId: "login-1", provider: KEY_PROVIDER, reason: "user" });
	// The slot is free: a second sign-in is accepted instead of wedged on auth_busy.
	lines.length = 0;
	server.handleLine(JSON.stringify({ id: 3, verb: "begin", provider: KEY_PROVIDER, method: "oauth" }));
	assert.equal((lines[0] as { ok?: boolean }).ok, true);
	assert.equal((lines[0] as { data: { loginId?: string } }).data.loginId, "login-2");
});

test("a begin while a flow is active supersedes it instead of refusing", () => {
	const lines: Record<string, unknown>[] = [];
	const signals: AbortSignal[] = [];
	const settled: Array<PromiseSettledResult<unknown> | undefined> = [];
	const runtime = fakeRuntime({
		login: (_provider: string, _type: string, interaction: { signal: AbortSignal; prompt: (prompt: unknown) => Promise<string> }) => {
			signals.push(interaction.signal);
			const pending = new Promise<string>((_resolve, reject) => {
				interaction.signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })), { once: true });
			});
			void pending.then((value) => settled.push({ status: "fulfilled", value } as PromiseSettledResult<unknown>), (error: unknown) => settled.push({ status: "rejected", reason: error }));
			void interaction.prompt({ type: "secret", message: "Enter the API key" }).catch(() => undefined);
			return pending;
		},
	});
	const server = new DesktopAuthHelperServer(runtime, (line) => lines.push(JSON.parse(line) as Record<string, unknown>));
	server.handleLine(JSON.stringify({ id: 1, verb: "begin", provider: KEY_PROVIDER, method: "api_key" }));
	server.handleLine(JSON.stringify({ id: 2, verb: "begin", provider: KEY_PROVIDER, method: "api_key" }));
	// The second begin answers ok with its own loginId — never auth_busy.
	assert.deepEqual(lines[0], { id: 1, ok: true, data: { loginId: "login-1" } });
	assert.equal((lines[1] as { event?: string }).event, "login_prompt");
	assert.equal((lines[1] as { data?: { loginId?: string } }).data?.loginId, "login-1");
	// The first flow is cancelled with the superseded reason, BEFORE the second begin answers.
	assert.deepEqual(lines[2], { event: "login_cancelled", data: { loginId: "login-1", provider: KEY_PROVIDER, reason: "superseded" } });
	assert.deepEqual(lines[3], { id: 2, ok: true, data: { loginId: "login-2" } });
	// The second flow is live: its own prompt arrives.
	assert.equal((lines[4] as { event?: string }).event, "login_prompt");
	assert.equal((lines[4] as { data?: { loginId?: string } }).data?.loginId, "login-2");
	// The superseded flow's signal fired; the new flow's did not.
	assert.equal(signals[0]?.aborted, true, "the superseded flow's signal fired");
	assert.equal(signals[1]?.aborted, false, "the new flow's signal is untouched");
	return Promise.allSettled(signals[0] ? [settled[0]!] : []).then(() => {
		assert.equal((settled[0] as { status?: string })?.status, "rejected", "the superseded login settled with a rejection");
		assert.equal(((settled[0] as { status?: string; reason?: { name?: string } }).reason)?.name, "AbortError");
	});
});

test("a logout during an active sign-in settles the flow first, and a late completion cannot resurrect it", async () => {
	const lines: Record<string, unknown>[] = [];
	const signals: AbortSignal[] = [];
	const logouts: string[] = [];
	let configured = false;
	let resolveLogin: (() => void) | undefined;
	const runtime = fakeRuntime({
		getProviderAuthStatus: () => ({ configured }),
		logout: async (provider: string) => {
			logouts.push(provider);
			configured = false;
		},
		login: (_provider: string, _type: string, interaction: { signal: AbortSignal }) => {
			configured = true;
			signals.push(interaction.signal);
			// A provider that ignores its own signal and settles only when it wants to:
			// the case the helper's own cancel path is written not to wedge on.
			return new Promise<void>((resolve) => {
				resolveLogin = resolve;
			});
		},
	});
	const server = new DesktopAuthHelperServer(runtime, (line) => lines.push(JSON.parse(line) as Record<string, unknown>));
	server.handleLine(JSON.stringify({ id: 1, verb: "begin", provider: KEY_PROVIDER, method: "api_key" }));
	assert.deepEqual(lines[0], { id: 1, ok: true, data: { loginId: "login-1" } });

	// The user logs out while that sign-in is still in flight.
	server.handleLine(JSON.stringify({ id: 2, verb: "logout", provider: KEY_PROVIDER }));
	// The flow is settled first, so its terminal event precedes the logout answer...
	assert.deepEqual(lines[1], { event: "login_cancelled", data: { loginId: "login-1", provider: KEY_PROVIDER, reason: "user" } });
	// ...the runtime's signal fired, so the login cannot keep writing credentials...
	assert.equal(signals[0]?.aborted, true, "the in-flight sign-in's signal fired before logout");
	// ...and the logout still answers with the fresh status, once its awaits settle.
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal((lines[2] as { id?: number })?.id, 2);
	assert.equal((lines[2] as { ok?: boolean }).ok, true);
	assert.deepEqual(logouts, [KEY_PROVIDER]);
	assert.equal(configured, false, "logout cleared the credential");

	// The provider settles the abandoned login anyway: it must not answer login_complete
	// behind a logout the user already saw succeed.
	resolveLogin?.();
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(lines.some((line) => line.event === "login_complete"), false, "a login that settles after logout never completes");
	assert.equal(configured, false, "no credential survives the logout");
});

test("cancelling an already-ended flow answers unknown_login and leaves the next begin possible", () => {
	const lines: Record<string, unknown>[] = [];
	const runtime = fakeRuntime({
		login: () => new Promise(() => {}),
	});
	const server = new DesktopAuthHelperServer(runtime, (line) => lines.push(JSON.parse(line) as Record<string, unknown>));
	server.handleLine(JSON.stringify({ id: 1, verb: "begin", provider: KEY_PROVIDER, method: "api_key" }));
	server.handleLine(JSON.stringify({ id: 2, verb: "cancel", loginId: "login-1" }));
	server.handleLine(JSON.stringify({ id: 3, verb: "cancel", loginId: "login-1" }));
	const byId = (id: number) => lines.find((line) => (line as { id?: number }).id === id) as { ok?: boolean; error?: { code?: string; message?: string } } | undefined;
	assert.equal(byId(2)?.ok, true, "the first cancel answers ok");
	assert.deepEqual(byId(3)?.error, { code: "unknown_login", message: "No such sign-in is running" }, "a second cancel of the ended flow answers unknown_login");
	// The refusal never wedges the slot: the next begin is accepted.
	lines.length = 0;
	server.handleLine(JSON.stringify({ id: 4, verb: "begin", provider: KEY_PROVIDER, method: "api_key" }));
	assert.equal((lines[0] as { ok?: boolean }).ok, true, "a begin after the refused cancel is accepted");
});

test("an answer after the flow ended is refused as unknown, and garbage is refused", async () => {
	const lines: Record<string, unknown>[] = [];
	const runtime = fakeRuntime({
		login: () => new Promise(() => {}),
	});
	const server = new DesktopAuthHelperServer(runtime, (line) => lines.push(JSON.parse(line) as Record<string, unknown>));
	server.handleLine(JSON.stringify({ id: 1, verb: "begin", provider: KEY_PROVIDER, method: "api_key" }));
	server.handleLine(JSON.stringify({ id: 2, verb: "answer", loginId: "login-9", promptId: "prompt-1", value: "x" }));
	server.handleLine("not json");
	server.handleLine(JSON.stringify({ id: 3, verb: "frobnicate" }));
	assert.equal((lines[1] as { ok?: boolean }).ok, false, "an unknown login is refused");
	assert.equal((lines[2] as { id?: number }).id, undefined, "an unparseable line gets no answer");
	assert.equal((lines[2] as { ok?: boolean }).ok, false, "an unknown verb is refused");
});

async function exited(child: ChildProcess, timeoutMs: number): Promise<void> {
	if (child.exitCode !== null || child.signalCode !== null) return;
	await new Promise<void>((resolve) => {
		const timer = setTimeout(() => resolve(), timeoutMs);
		child.once("exit", () => {
			clearTimeout(timer);
			resolve();
		});
	});
}
