// END-TO-END sign-in probe with the REAL child: this suite stage only.
//
// Runs in the maintainer stage (`pnpm test:maintainer`), never in the normal
// `pnpm test` suite, because it spawns the real launcher child exactly the way
// the desktop does — `bin/gentle-shell.mjs --package-root <repo> --link --mode
// rpc` with GENTLE_SHELL_INTERACTIVE_HOST=1 — plus the real sign-in helper
// that child spawns. The agent directory is an isolated temp dir (never the
// real one, never a real credential) reached through PI_CODING_AGENT_DIR,
// which a `--link` launch inherits.
//
// The probe replays the owner's reported sequence over the REAL transport — a
// `prompt` command carrying `/gentle:desktop {schema, requestId, method,
// params}`, answers arriving as `extension_ui_request`/`setWidget` frames on
// `gentle-desktop-rpc` — and ASSERTS NOTHING about the outcomes: it prints
// every observed frame with a timestamp, including any `auth_busy`, any
// `login_cancelled` reason, and the elapsed time between the cancel answer and
// the next begin answer, so the real failure can be diagnosed from observation
// instead of from a fake spawner or a fake helper.
import assert from "node:assert/strict";
import { spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import desktopRpc from "../../extensions/gentle-desktop-rpc.ts";
import { DESKTOP_RPC_SCHEMA, DESKTOP_RPC_WIDGET } from "../../lib/desktop-rpc.ts";
import { INTERACTIVE_HOST_ENV } from "../../lib/rpc-host.ts";

const packageRoot = fileURLToPath(new URL("../..", import.meta.url));
const launcher = resolve(packageRoot, "bin/gentle-shell.mjs");
const STEP_WAIT_TIMEOUT_MS = 45_000;
const TRAILING_DRAIN_MS = 2_000;

/** Isolated filesystem: temp agent dir, no real credentials, no inherited user configuration. */
function isolatedRoot(prefix: string): string {
	const root = mkdtempSync(join(tmpdir(), prefix));
	for (const name of ["home", "agent", "config", "tmp", "workspace"]) mkdirSync(join(root, name));
	return root;
}

/**
 * The helper spawn counter: a `--require` preload handed to the whole launcher
 * tree through NODE_OPTIONS. It appends one line per node process that carries
 * GENTLE_DESKTOP_AGENT_DIR — an env var only the sign-in helper receives
 * (lib/desktop-auth-login.ts `helperSpawnOptions`) — so the log counts HELPER
 * spawns and nothing else in the launcher/pi tree, without touching any edit
 * surface of the product itself.
 */
function writeHelperSpawnCounter(root: string): string {
	const counter = join(root, "helper-spawn-counter.cjs");
	writeFileSync(counter, [
		"try {",
		"  if (process.env.GENTLE_DESKTOP_AGENT_DIR && process.env.GENTLE_DESKTOP_HELPER_SPAWN_LOG) {",
		'    require("node:fs").appendFileSync(process.env.GENTLE_DESKTOP_HELPER_SPAWN_LOG, String(Date.now()) + " pid=" + process.pid + "\\n");',
		"  }",
		"} catch { /* observation only */ }",
		"",
	].join("\n"));
	return counter;
}

/** How many helper spawns the preload has recorded so far. */
function helperSpawnCount(logPath: string): number {
	try {
		return readFileSync(logPath, "utf8").split("\n").filter((line) => line.trim() !== "").length;
	} catch {
		return 0;
	}
}

/**
 * The environment the probe hands the launcher. PI_CODING_AGENT_DIR names the
 * temp agent dir and wins over `--link`'s own home selection (#2015), so the
 * real child — and the helper it spawns — never touch a real credential.
 */
function desktopEnvironment(root: string, spawnCounter: string): Record<string, string> {
	const home = join(root, "home");
	const agent = join(root, "agent");
	const temporary = join(root, "tmp");
	return {
		PATH: process.env.PATH ?? "",
		// Counts helper spawns for the timing table (see writeHelperSpawnCounter).
		NODE_OPTIONS: `--require ${spawnCounter}`,
		GENTLE_DESKTOP_HELPER_SPAWN_LOG: join(root, "helper-spawns.log"),
		HOME: home,
		USERPROFILE: home,
		TMPDIR: temporary,
		TMP: temporary,
		TEMP: temporary,
		PI_OFFLINE: "1",
		PI_NO_LOCAL_LLM: "1",
		NO_COLOR: "1",
		GENTLE_SHELL_INTERACTIVE_HOST: "1",
		GENTLE_SHELL_NO_AUTO_SETUP: "1",
		GENTLE_SHELL_SKIP_STARTUP_UPDATE: "1",
		GENTLE_PI_CONFIG_HOME: join(root, "config"),
		PI_CODING_AGENT_DIR: agent,
		GENTLE_PI_AGENT_HOME: agent,
		GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_TERMINAL_PROMPT: "0",
	};
}

type ObservedFrame = { at: number; frame: Record<string, any> };

/** The real launcher child, spoken to over the real RPC transport. */
class RealDesktopChild {
	readonly root: string;
	private readonly child: ChildProcessWithoutNullStreams;
	/** Every line the child ever put on the wire, in arrival order, with timestamps. */
	readonly transcript: ObservedFrame[] = [];
	private buffer = "";
	private stderr = "";
	private readonly waiters = new Set<() => void>();
	private readonly closed: Promise<number | null>;

	constructor(root: string) {
		this.root = root;
		// The launcher spawns pi with inherited stdio, so the RPC transport runs
		// over this process's pipes. detached + a group kill takes the whole tree
		// (launcher, pi, the sign-in helper) down together in teardown.
		this.child = spawn(process.execPath, [launcher, "--package-root", packageRoot, "--link", "--mode", "rpc"], {
			cwd: join(root, "workspace"),
			env: desktopEnvironment(root, writeHelperSpawnCounter(root)),
			stdio: ["pipe", "pipe", "pipe"],
			detached: true,
		}) as ChildProcessWithoutNullStreams;
		this.closed = new Promise((resolveClosed) => this.child.on("close", (code) => resolveClosed(code)));
		this.child.stdout.setEncoding("utf8");
		this.child.stderr.setEncoding("utf8");
		this.child.stderr.on("data", (chunk: string) => { this.stderr += chunk; });
		this.child.stdout.on("data", (chunk: string) => this.consume(chunk));
	}

	/** Milliseconds since the child was spawned. */
	now(): number {
		return Date.now() - this.bornAt;
	}

	private bornAt = Date.now();

	private consume(chunk: string): void {
		this.buffer += chunk;
		let newline = this.buffer.indexOf("\n");
		while (newline >= 0) {
			const line = this.buffer.slice(0, newline).trim();
			this.buffer = this.buffer.slice(newline + 1);
			if (line.length > 0) {
				try {
					this.transcript.push({ at: this.now(), frame: JSON.parse(line) });
				} catch {
					this.transcript.push({ at: this.now(), frame: { unparseable: line } });
				}
			}
			newline = this.buffer.indexOf("\n");
		}
		for (const waiter of [...this.waiters]) waiter();
	}

	sendPrompt(requestId: string, method: string, params: Record<string, unknown> = {}): void {
		const request = { schema: DESKTOP_RPC_SCHEMA, requestId, method, params };
		this.child.stdin.write(`${JSON.stringify({ id: `probe-${requestId}`, type: "prompt", message: `/gentle:desktop ${JSON.stringify(request)}` })}\n`);
	}

	/** Desktop RPC payloads: every `setWidget` frame on the desktop widget, decoded. */
	private desktopPayloads(): Array<{ at: number; payload: Record<string, any> }> {
		return this.transcript
			.filter((observed) =>
				observed.frame.type === "extension_ui_request"
				&& observed.frame.method === "setWidget"
				&& observed.frame.widgetKey === DESKTOP_RPC_WIDGET
				&& typeof observed.frame.widgetLines?.[0] === "string")
			.map((observed) => ({ at: observed.at, payload: JSON.parse(observed.frame.widgetLines[0]) }));
	}

	/** Every decoded desktop frame observed so far, in arrival order. */
	frames(): Array<{ at: number; payload: Record<string, any> }> {
		return this.desktopPayloads();
	}

	/** Resolves with the response frame for one dispatched request, or null after the deadline. */
	async waitForResponse(requestId: string, sinceIndex = 0): Promise<{ at: number; payload: Record<string, any> } | null> {
		const deadline = Date.now() + STEP_WAIT_TIMEOUT_MS;
		for (;;) {
			const hit = this.frames()
				.slice(sinceIndex)
				.find((observed) => observed.payload.kind === "response" && observed.payload.requestId === requestId);
			if (hit) return hit;
			if (Date.now() > deadline) return null;
			await new Promise<void>((resolveWait) => {
				const timer = setTimeout(resolveWait, 250);
				const check = () => { clearTimeout(timer); resolveWait(); };
				this.waiters.add(check);
			});
			this.waiters.delete(() => {});
		}
	}

	/** Resolves with the first event frame matching a predicate, or null after the deadline. */
	async waitForEvent(event: string, predicate: (data: Record<string, any>) => boolean, sinceIndex = 0): Promise<{ at: number; payload: Record<string, any> } | null> {
		const deadline = Date.now() + STEP_WAIT_TIMEOUT_MS;
		for (;;) {
			const hit = this.frames()
				.slice(sinceIndex)
				.find((observed) => observed.payload.kind === "event" && observed.payload.event === event && predicate(observed.payload.data ?? {}));
			if (hit) return hit;
			if (Date.now() > deadline) return null;
			await new Promise<void>((resolveWait) => {
				const timer = setTimeout(resolveWait, 250);
				const check = () => { clearTimeout(timer); resolveWait(); };
				this.waiters.add(check);
			});
			this.waiters.delete(() => {});
		}
	}

	/** How many desktop frames have been observed so far (the `since` marker for later waits). */
	frameCount(): number {
		return this.frames().length;
	}

	async killTree(): Promise<void> {
		try {
			if (this.child.pid !== undefined) process.kill(-this.child.pid, "SIGKILL");
		} catch { /* already gone */ }
		await this.closed;
	}

	stderrHead(limit = 2000): string {
		return this.stderr.length > limit ? `${this.stderr.slice(0, limit)}…` : this.stderr;
	}
}

function describePayload(payload: Record<string, any>): string {
	return JSON.stringify(payload);
}

// ---- The deterministic regression for the race the real probe observed ----
//
// The real-child probe above caught the owner's failure only in ONE of its
// variants: a `cancel_login` and the next `begin_login` dispatched BACK-TO-BACK
// (the cancel answer not awaited — what the screen's Cancel does when it closes
// the dialog and sign-in restarts at once). The shipped bridge refused that
// begin with `auth_busy` even though no flow was live: the refusal fired on the
// CANCEL turn's still-open wire-ordering window, not on an in-flight begin.
// Every fake-driven suite drove its requests sequentially, so the window was
// always closed by the time the next request arrived and no fake could show it.
// This test replays that race through the SHIPPED extension wiring (the real
// router and the setWidget publisher) against a scripted helper, so it is
// deterministic and fast enough to run beside the probe in this stage.

const RACE_HELPER = String.raw`
const J = (m) => JSON.stringify(m);
const out = (lines) => process.stdout.write(lines.join("\n") + "\n");
const beginEvents = [
  J({ event: "login_prompt", data: { loginId: "login-1", kind: "text", answerable: true, promptId: "prompt-1", message: "Paste the redirect URL" } }),
];
let buffer = "";
const handle = (msg) => {
  if (msg.verb === "begin") out([J({ id: msg.id, ok: true, data: { loginId: "login-1" } }), ...beginEvents]);
  else if (msg.verb === "cancel") out([J({ id: msg.id, ok: true, data: { cancelled: true } }), J({ event: "login_cancelled", data: { loginId: "login-1", provider: "anthropic", reason: "user" } })]);
  else if (msg.verb === "answer") out([J({ id: msg.id, ok: true, data: { accepted: true } }), J({ event: "login_complete", data: { loginId: "login-1", provider: "anthropic", providers: [], truncated: false } })]);
  else if (msg.verb === "logout") out([J({ id: msg.id, ok: true, data: { providers: [], truncated: false } })]);
};
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => { buffer += chunk; let i; while ((i = buffer.indexOf("\n")) !== -1) { const line = buffer.slice(0, i); buffer = buffer.slice(i + 1); if (line.trim()) { try { handle(JSON.parse(line)); } catch {} } } });
setInterval(() => {}, 1 << 30);
`;

function raceRegistry() {
	return {
		getAll: () => [{ provider: "anthropic", id: "claude-sol" }],
		getProvider: (p: string) => (p === "anthropic" ? { id: "anthropic", name: "Anthropic", auth: { oauth: {}, apiKey: {} } } : undefined),
		getProviderAuthStatus: () => ({ configured: false }),
		getProviderDisplayName: () => "Anthropic",
		isUsingOAuth: () => false,
		async refresh() { return { aborted: false, errors: new Map() }; },
	};
}

/** The shipped extension wiring over the real router and setWidget publisher, with a scripted helper child. */
function raceApp(t: test.TestContext, helperScript: string) {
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
	} as unknown as ExtensionAPI, {
		authLoginSpawn: () => {
			const child = spawn(process.execPath, ["-e", helperScript], { stdio: ["pipe", "pipe", "pipe"] });
			spawned.push(child);
			return child;
		},
	} as never);
	const widgets: string[] = [];
	const ctx = {
		mode: "rpc",
		cwd: "/x",
		modelRegistry: raceRegistry(),
		sessionManager: { getCwd: () => "/x", getSessionId: () => "s", getEntries: () => [] },
		ui: { setWidget(_key: string, lines: string[]) { widgets.push(...lines); } },
	};
	for (const handler of handlers.get("session_start") ?? []) handler({}, ctx);
	t.after(() => {
		for (const handler of handlers.get("session_shutdown") ?? []) handler({}, ctx);
		for (const child of spawned) child.kill();
		if (previous === undefined) delete process.env[INTERACTIVE_HOST_ENV];
		else process.env[INTERACTIVE_HOST_ENV] = previous;
	});
	return {
		invoke: (requestId: string, method: string, params: Record<string, unknown> = {}) =>
			commands.get("gentle:desktop")!.handler(JSON.stringify({ schema: DESKTOP_RPC_SCHEMA, requestId, method, params }), ctx),
		wire: () => widgets.map((line) => JSON.parse(line)).map((frame) => (frame.kind === "response" ? `response:${String(frame.requestId)}` : `event:${String(frame.event)}`)),
		responses: () => widgets.map((line) => JSON.parse(line)).filter((frame) => frame.kind === "response"),
	};
}

const settle = (ms = 80) => new Promise((resolveSettle) => setTimeout(resolveSettle, ms));

test("E2E race: begin_login dispatched back-to-back with cancel_login is not refused auth_busy", async (t) => {
	const a = raceApp(t, RACE_HELPER);
	// The first flow opens; the screen shows its prompt.
	await a.invoke("req-1", "begin_login", { provider: "anthropic", method: "oauth" });
	await settle();
	assert.deepEqual(a.wire(), ["response:req-1", "event:login_prompt"], `the first flow opened: ${a.wire().join(", ")}`);
	// The screen's Cancel closes the dialog; sign-in restarts AT ONCE, without
	// awaiting the cancel's answer frame.
	const cancel = a.invoke("req-cancel", "cancel_login", { loginId: "login-1" });
	const begin = a.invoke("req-begin-2", "begin_login", { provider: "anthropic", method: "oauth" });
	const [cancelOutcome, beginOutcome] = await Promise.all([cancel, begin]);
	await settle();
	const responses = a.responses();
	const cancelFrame = responses.find((frame) => frame.requestId === "req-cancel");
	const beginFrame = responses.find((frame) => frame.requestId === "req-begin-2");
	assert.ok(cancelFrame, `the cancel answered: ${a.wire().join(", ")}`);
	assert.equal(cancelFrame.ok, true, `the cancel answered ok: ${JSON.stringify(cancelFrame)}`);
	assert.ok(beginFrame, `the restart begin answered: ${a.wire().join(", ")}`);
	assert.deepEqual(
		{ ok: beginFrame.ok, data: beginFrame.data, error: beginFrame.error },
		{ ok: true, data: { loginId: "login-1" }, error: undefined },
		`the restart begin must not be refused by the cancel turn's wire window: ${JSON.stringify(beginFrame)}; wire: ${a.wire().join(", ")}`,
	);
	// The old flow's cancellation still trails the cancel response, and the new
	// flow's events trail the restart begin's own response.
	const wire = a.wire();
	assert.equal(wire[wire.indexOf("response:req-cancel") + 1], "event:login_cancelled", `the cancelled flow still reports: ${wire.join(", ")}`);
	const restartAnswer = wire.indexOf("response:req-begin-2");
	assert.ok(restartAnswer !== -1 && !wire.slice(0, restartAnswer).includes("auth_busy"), `no auth_busy anywhere on the wire: ${wire.join(", ")}`);
	assert.ok(wire.indexOf("event:login_prompt", restartAnswer) > restartAnswer, `the new flow's events follow the restart's response: ${wire.join(", ")}`);
	// The restarted flow is live: its question answers, never unknown_login.
	await a.invoke("req-3", "answer_login", { loginId: "login-1", promptId: "prompt-1", value: "code" });
	await settle();
	const answer = a.responses().find((frame) => frame.requestId === "req-3");
	assert.ok(answer, "the restarted flow's question was answered");
	assert.equal(answer.ok, true, `answering the restarted flow is accepted, not refused: ${JSON.stringify(answer)}`);
	void cancelOutcome;
	void beginOutcome;
});

test("real child end-to-end: the owner's cancel-then-begin-again sequence, frame by frame", async () => {
	const root = isolatedRoot("desktop-rpc-auth-e2e-");
	try {
		const child = new RealDesktopChild(root);
		const log = (line: string) => console.log(line);

		// --- the timing table: the owner's flow, step by step --------------------
		// One row per OBSERVED step of exactly the owner's sequence: elapsed
		// milliseconds since the previous row, plus how many helper spawns had
		// been observed by then (delta in parentheses). A cold helper respawn
		// shows up as a large `since prev` with a spawn delta of 1 on the row
		// that follows a terminal event; a warm helper answers with no delta.
		const spawnLog = join(root, "helper-spawns.log");
		const tableRows: { step: string; atMs: number; sincePrevMs: number | null; spawns: number; spawnDelta: number }[] = [];
		let lastRowAt: number | null = null;
		let lastRowSpawns = 0;
		const mark = (step: string) => {
			const atMs = child.now();
			const spawns = helperSpawnCount(spawnLog);
			tableRows.push({ step, atMs, sincePrevMs: lastRowAt === null ? null : atMs - lastRowAt, spawns, spawnDelta: spawns - lastRowSpawns });
			lastRowAt = atMs;
			lastRowSpawns = spawns;
		};
		const printTable = () => {
			log("[probe] ===== timing table: the owner's flow, step by step =====");
			log("[probe] step                                              |    at    | since prev | spawns (delta)");
			for (const row of tableRows) {
				const since = row.sincePrevMs === null ? "      --  " : String(row.sincePrevMs).padStart(6) + "ms";
				log(`[probe] ${row.step.padEnd(54)}| +${String(row.atMs).padStart(5)}ms | ${since} | ${row.spawns} (${row.spawnDelta >= 0 ? "+" : ""}${row.spawnDelta})`);
			}
			log("[probe] ===== end of timing table =====");
		};
		try {
			log(`[probe] launcher: ${launcher}`);
			log(`[probe] agent dir: ${join(root, "agent")} (isolated; never a real credential)`);

			// --- (a) get_auth_status -------------------------------------------------
			let since = child.frameCount();
			child.sendPrompt("probe-status-1", "get_auth_status");
			log(`[probe] -> get_auth_status (requestId probe-status-1) at +${child.now()}ms`);
			const status = await child.waitForResponse("probe-status-1", since);
			if (status) {
				mark("get_auth_status answer");
				log(`[probe] <- get_auth_status response at +${status.at}ms ${describePayload(status.payload)}`);
				const providers = (status.payload.data as { providers?: unknown[] } | undefined)?.providers;
				log(`[probe]    providers: ${JSON.stringify(providers)}`);
			} else {
				log(`[probe] !! get_auth_status response did not arrive within ${STEP_WAIT_TIMEOUT_MS}ms`);
			}
			since = child.frameCount();

			// --- (b) begin_login {provider:"openai-codex", method:"oauth"} -----------
			child.sendPrompt("probe-begin-1", "begin_login", { provider: "openai-codex", method: "oauth" });
			const begin1SentAt = child.now();
			log(`[probe] -> begin_login openai-codex/oauth (requestId probe-begin-1) at +${begin1SentAt}ms`);
			const begin1 = await child.waitForResponse("probe-begin-1", since);
			if (!begin1) {
				log(`[probe] !! first begin_login response did not arrive within ${STEP_WAIT_TIMEOUT_MS}ms; stopping the replay here`);
				return;
			}
			const begin1LoginId = (begin1.payload.data as { loginId?: unknown } | undefined)?.loginId;
			mark("first begin answer");
			log(`[probe] <- begin_login #1 answer at +${begin1.at}ms (sent +${begin1SentAt}ms, answered after ${begin1.at - begin1SentAt}ms) ${describePayload(begin1.payload)}`);
			if (begin1.payload.ok !== true || typeof begin1LoginId !== "string") {
				log(`[probe] !! first begin_login was refused; the cancel/second-begin legs of the owner's sequence cannot be replayed`);
				return;
			}
			since = child.frameCount();

			// --- (c) wait for its login_prompt --------------------------------------
			const prompt = await child.waitForEvent("login_prompt", (data) => data.loginId === begin1LoginId, since);
			if (!prompt) {
				log(`[probe] !! login_prompt for ${begin1LoginId} did not arrive within ${STEP_WAIT_TIMEOUT_MS}ms; stopping the replay here`);
				return;
			}
			mark("first login_prompt");
			log(`[probe] <- login_prompt at +${prompt.at}ms (begin answer -> prompt: ${prompt.at - begin1.at}ms) ${describePayload(prompt.payload)}`);
			since = child.frameCount();

			// --- (d) cancel_login {loginId}, as the screen's Cancel would ------------
			child.sendPrompt("probe-cancel-1", "cancel_login", { loginId: begin1LoginId });
			const cancelSentAt = child.now();
			log(`[probe] -> cancel_login (requestId probe-cancel-1) at +${cancelSentAt}ms`);
			const cancel = await child.waitForResponse("probe-cancel-1", since);
			if (!cancel) {
				log(`[probe] !! cancel_login response did not arrive within ${STEP_WAIT_TIMEOUT_MS}ms; stopping the replay here`);
				return;
			}
			mark("cancel answer");
			log(`[probe] <- cancel_login answer at +${cancel.at}ms (sent +${cancelSentAt}ms, answered after ${cancel.at - cancelSentAt}ms) ${describePayload(cancel.payload)}`);
			const cancelledEvent = await child.waitForEvent("login_cancelled", (data) => data.loginId === begin1LoginId, since);
			if (cancelledEvent) mark("login_cancelled event");
			log(cancelledEvent
				? `[probe] <- login_cancelled at +${cancelledEvent.at}ms (cancel answer -> event: ${cancelledEvent.at - cancel.at}ms) ${describePayload(cancelledEvent.payload)}`
				: `[probe] !! login_cancelled for ${begin1LoginId} did not arrive within ${STEP_WAIT_TIMEOUT_MS}ms`);
			since = child.frameCount();

			// --- (e) immediately begin_login again ----------------------------------
			const attempt = async (label: string): Promise<{ sentAt: number; answer: { at: number; payload: Record<string, any> } | null; loginId: unknown }> => {
				const requestId = `probe-${label}`;
				child.sendPrompt(requestId, "begin_login", { provider: "openai-codex", method: "oauth" });
				const sentAt = child.now();
				log(`[probe] -> begin_login openai-codex/oauth (requestId ${requestId}) at +${sentAt}ms`);
				const answer = await child.waitForResponse(requestId, since);
				if (!answer) {
					log(`[probe] !! ${requestId} response did not arrive within ${STEP_WAIT_TIMEOUT_MS}ms`);
					return { sentAt, answer: null, loginId: undefined };
				}
				log(`[probe] <- ${requestId} answer at +${answer.at}ms (sent +${sentAt}ms, answered after ${answer.at - sentAt}ms) ${describePayload(answer.payload)}`);
				return { sentAt, answer, loginId: (answer.payload.data as { loginId?: unknown } | undefined)?.loginId };
			};

			const begin2 = await attempt("begin-2");
			if (!begin2.answer) return;
			mark("second begin answer (awaited)");
			log(`[probe]    elapsed cancel answer -> second begin answer: ${begin2.answer.at - cancel.at}ms`);
			let repeatLoginId = begin2.loginId;
			if (begin2.answer.payload.ok !== true) {
				// --- (f) repeat (e) once more if the first repeat was refused ---------
				log(`[probe] --- second begin was refused (${String((begin2.answer.payload.error as { code?: unknown } | undefined)?.code)}); repeating once more`);
				since = child.frameCount();
				const begin3 = await attempt("begin-3");
				if (!begin3.answer) return;
				log(`[probe]    elapsed refused begin answer -> third begin answer: ${begin3.answer.at - begin2.answer.at}ms`);
				repeatLoginId = begin3.loginId;
			}
			// Whatever the second flow now raises (its own login_prompt, a
			// login_cancelled, a login_failed), let it arrive and print it.
			since = child.frameCount();
			const trailingPrompt = await child.waitForEvent("login_prompt", () => true, since);
			if (trailingPrompt) mark("second login_prompt");
			log(trailingPrompt
				? `[probe] <- login_prompt (second flow) at +${trailingPrompt.at}ms ${describePayload(trailingPrompt.payload)}`
				: `[probe]    no second-flow login_prompt within ${STEP_WAIT_TIMEOUT_MS}ms`);
			since = child.frameCount();
			const trailingTerminal = await Promise.race([
				child.waitForEvent("login_cancelled", () => true, since),
				child.waitForEvent("login_failed", () => true, since),
			]);
			log(trailingTerminal
				? `[probe] <- second-flow terminal event at +${trailingTerminal.at}ms ${describePayload(trailingTerminal.payload)}`
				: `[probe]    no second-flow terminal event within ${STEP_WAIT_TIMEOUT_MS}ms`);

			// --- variant B: the screen's Cancel without awaiting its answer ---------
			// A desktop that fires Cancel and immediately re-begins (no await on the
			// cancel answer) exercises the bridge's in-flight window directly.
			log(`[probe] ===== variant B: cancel_login then begin_login sent back-to-back (cancel answer not awaited) =====`);
			since = child.frameCount();
			const flow2LoginId = typeof trailingPrompt?.payload.data?.loginId === "string" ? trailingPrompt.payload.data.loginId : undefined;
			if (flow2LoginId !== undefined) {
				child.sendPrompt("probe-cancel-2", "cancel_login", { loginId: flow2LoginId });
				child.sendPrompt("probe-begin-3", "begin_login", { provider: "openai-codex", method: "oauth" });
				log(`[probe] -> cancel_login (requestId probe-cancel-2) at +${child.now()}ms; begin_login (requestId probe-begin-3) sent unawaited at +${child.now()}ms`);
				const begin3 = await child.waitForResponse("probe-begin-3", since);
				const cancel2 = await child.waitForResponse("probe-cancel-2", since);
				if (cancel2) {
					mark("cancel answer #2 (back-to-back leg)");
					log(`[probe] <- cancel_login #2 answer at +${cancel2.at}ms ${describePayload(cancel2.payload)}`);
				} else log(`[probe] !! cancel_login #2 answer did not arrive within ${STEP_WAIT_TIMEOUT_MS}ms`);
				if (begin3) {
					mark("second begin answer (back-to-back leg)");
					log(`[probe] <- begin_login #3 answer at +${begin3.at}ms ${describePayload(begin3.payload)}`);
					if (begin3.payload.ok !== true) {
						log(`[probe] --- refused; repeating begin once more after a 300ms settle`);
						await new Promise((resolveSettle) => setTimeout(resolveSettle, 300));
						since = child.frameCount();
						child.sendPrompt("probe-begin-4", "begin_login", { provider: "openai-codex", method: "oauth" });
						const begin4 = await child.waitForResponse("probe-begin-4", since);
						if (begin4) log(`[probe] <- begin_login #4 answer at +${begin4.at}ms ${describePayload(begin4.payload)}`);
						else log(`[probe] !! begin_login #4 response did not arrive within ${STEP_WAIT_TIMEOUT_MS}ms`);
					}
				} else {
					log(`[probe] !! begin_login #3 response did not arrive within ${STEP_WAIT_TIMEOUT_MS}ms`);
				}
			} else {
				log(`[probe]    skipped: no second-flow loginId to cancel`);
			}

			// --- variant C: cancel at the auth_url stage, after answering the select -
			// The real dialog's later Cancel: the user picks "Browser login", the
			// flow starts its loopback callback server and shows the URL, and the
			// user cancels from THAT screen before beginning again.
			log(`[probe] ===== variant C: answer_login browser -> auth_url stage -> cancel -> begin again =====`);
			since = child.frameCount();
			let variantCLoginId: unknown;
			const liveSelect = await child.waitForEvent("login_prompt", (data) => data.answerable === true && data.kind === "select", since);
			if (liveSelect) {
				variantCLoginId = liveSelect.payload.data?.loginId;
				log(`[probe] <- live select prompt at +${liveSelect.at}ms ${describePayload(liveSelect.payload)}`);
				child.sendPrompt("probe-answer-1", "answer_login", { loginId: variantCLoginId, promptId: liveSelect.payload.data?.promptId, value: "browser" });
				log(`[probe] -> answer_login browser (requestId probe-answer-1) at +${child.now()}ms`);
				const answer1 = await child.waitForResponse("probe-answer-1", since);
				if (answer1) log(`[probe] <- answer_login answer at +${answer1.at}ms ${describePayload(answer1.payload)}`);
				else log(`[probe] !! answer_login response did not arrive within ${STEP_WAIT_TIMEOUT_MS}ms`);
				const urlPrompt = await child.waitForEvent("login_prompt", (data) => data.loginId === variantCLoginId && data.answerable === false, since);
				if (urlPrompt) {
					log(`[probe] <- auth_url login_prompt at +${urlPrompt.at}ms ${describePayload(urlPrompt.payload)}`);
					since = child.frameCount();
					child.sendPrompt("probe-cancel-3", "cancel_login", { loginId: variantCLoginId });
					log(`[probe] -> cancel_login (requestId probe-cancel-3) at +${child.now()}ms`);
					const cancel3 = await child.waitForResponse("probe-cancel-3", since);
					if (cancel3) log(`[probe] <- cancel_login #3 answer at +${cancel3.at}ms ${describePayload(cancel3.payload)}`);
					else log(`[probe] !! cancel_login #3 response did not arrive within ${STEP_WAIT_TIMEOUT_MS}ms`);
					since = child.frameCount();
					child.sendPrompt("probe-begin-5", "begin_login", { provider: "openai-codex", method: "oauth" });
					const begin5SentAt = child.now();
					log(`[probe] -> begin_login openai-codex/oauth (requestId probe-begin-5) at +${begin5SentAt}ms`);
					const begin5 = await child.waitForResponse("probe-begin-5", since);
					if (begin5) {
						log(`[probe] <- begin_login #5 answer at +${begin5.at}ms (answered after ${begin5.at - begin5SentAt}ms) ${describePayload(begin5.payload)}`);
						if (cancel3) log(`[probe]    elapsed cancel answer -> begin #5 answer: ${begin5.at - cancel3.at}ms (cancel answered at +${cancel3.at}ms)`);
						if (begin5.payload.ok !== true) {
							log(`[probe] --- refused; repeating begin once more after a 300ms settle`);
							await new Promise((resolveSettle) => setTimeout(resolveSettle, 300));
							since = child.frameCount();
							child.sendPrompt("probe-begin-6", "begin_login", { provider: "openai-codex", method: "oauth" });
							const begin6 = await child.waitForResponse("probe-begin-6", since);
							if (begin6) log(`[probe] <- begin_login #6 answer at +${begin6.at}ms ${describePayload(begin6.payload)}`);
							else log(`[probe] !! begin_login #6 response did not arrive within ${STEP_WAIT_TIMEOUT_MS}ms`);
						}
					} else {
						log(`[probe] !! begin_login #5 response did not arrive within ${STEP_WAIT_TIMEOUT_MS}ms`);
					}
				} else {
					log(`[probe]    skipped the auth_url leg: no unanswerable login_prompt within ${STEP_WAIT_TIMEOUT_MS}ms`);
				}
			} else {
				log(`[probe]    skipped variant C: no answerable select prompt within ${STEP_WAIT_TIMEOUT_MS}ms`);
			}

			// A short drain so any late frame still lands in the printed transcript.
			await new Promise((resolveDrain) => setTimeout(resolveDrain, TRAILING_DRAIN_MS));

			// --- the full observed transcript ---------------------------------------
			log("[probe] ===== observed desktop frames, in arrival order =====");
			for (const observed of child.frames()) log(`[frame +${observed.at}ms] ${describePayload(observed.payload)}`);
			log("[probe] ===== end of transcript =====");

			// --- the diagnosis-relevant summary --------------------------------------
			log("[probe] ===== summary =====");
			printTable();
			const busy = child.frames().filter((observed) => (observed.payload.error as { code?: unknown } | undefined)?.code === "auth_busy");
			log(`[probe] auth_busy answers observed: ${busy.length}${busy.length > 0 ? ` at +${busy.map((observed) => observed.at).join(", +")}ms` : ""}`);
			const cancellations = child.frames().filter((observed) => observed.payload.event === "login_cancelled");
			for (const observed of cancellations) {
				log(`[probe] login_cancelled at +${observed.at}ms: loginId=${String((observed.payload.data as { loginId?: unknown } | undefined)?.loginId)} reason=${String((observed.payload.data as { reason?: unknown } | undefined)?.reason)} (first flow watched: ${begin1LoginId})`);
			}
			log(`[probe] second-flow loginId observed: ${String(repeatLoginId)}`);
			log(`[probe] child stderr (head): ${child.stderrHead(600).replace(/\n+/g, " | ")}`);
			log(`[probe] (this run is offline: PI_OFFLINE=1; the observed window up to the second flow's login_prompt needs no network)`);
		} finally {
			await child.killTree();
			log(`[probe] child closed; stderr tail: ${child.stderrHead(600).replace(/\n+/g, " | ")}`);
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
