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
