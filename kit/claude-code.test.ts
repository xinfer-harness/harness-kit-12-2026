// Tests for claude-code.ts: the plain Claude Code adapter's loop, with a fake process, clock and bars check.
import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { type Bars, missedBars } from "./bars.ts";
import { environmentNote, messages, parseLimit, restartMessage, runClaudeCode, type Spawn } from "./claude-code.ts";
import type { Group } from "./group.ts";
import { LIMITS, type RunFolder } from "./run-folder.ts";

const HOUR = 3_600_000;
const folder = (group: Group = 1): RunFolder => {
	const dir = `/tmp/claude-code-test-${process.pid}-${Math.random().toString(36).slice(2)}`;
	return { runId: "t", group, dir, repo: `${dir}/repo`, remote: `${dir}/remote.git`, config: `${dir}/config`, logs: `${dir}/logs` };
};
const MET: Bars = { met: true, misses: [], failed: [], outputEnd: [], coverage: 90, counts: { unit: 1, integration: 1, e2e: 1 } };
const MISSED: Bars = { met: false, misses: ["line coverage 70% is under 80%"], failed: [], outputEnd: [], coverage: 70, counts: { unit: 1, integration: 1, e2e: 1 } };

const init = (session: string) => JSON.stringify({ type: "system", subtype: "init", session_id: session });
const done = (session: string, extra: object = {}) => JSON.stringify({ type: "result", subtype: "success", is_error: false, session_id: session, total_cost_usd: 1.5, ...extra });

/** A fake world: a clock, a sleep that moves it, a bars check that answers from a list, and recorded process calls. */
function world(script: ((call: number, opts: Parameters<Spawn>[2], args: string[]) => Promise<{ code: number; timedOut: boolean }>), bars: Bars[] = [MET]) {
	let now = 1_000_000_000_000;
	const calls: { args: string[]; env: Record<string, string>; cwd: string }[] = [];
	const sleeps: number[] = [];
	let barsCalls = 0;
	const spawn: Spawn = async (_cmd, args, opts) => {
		calls.push({ args, env: opts.env, cwd: opts.cwd });
		return script(calls.length, opts, args);
	};
	const deps = {
		spawn,
		clock: { now: () => now },
		sleep: async (ms: number) => {
			sleeps.push(ms);
			now += ms;
		},
		bars: async () => bars[Math.min(barsCalls++, bars.length - 1)],
		token: "token-for-tests",
	};
	return { deps, calls, sleeps, advance: (ms: number) => void (now += ms), barsCount: () => barsCalls };
}

test("stops a silent run at the time limit", async () => {
	const w = world(async (_n, opts) => {
		w.advance(opts.timeoutMs);
		return { code: 143, timedOut: true };
	});
	const result = await runClaudeCode(folder(), LIMITS[1], w.deps);
	assert.equal(result.stoppedBy, "time");
	assert.equal(result.activeMs, 16 * HOUR);
	assert.equal(w.calls.length, 1);
	assert.equal(w.barsCount(), 0);
});

test("stops at the cost limit from stream usage", async () => {
	let lines = 0;
	const w = world(async (_n, opts) => {
		opts.onLine(init("s1"));
		// Each reply writes a million output tokens: $20 at Opus 5.5's list price. Two events share each reply's id.
		while (!opts.signal.aborted && lines < 100) {
			lines++;
			const event = { type: "assistant", message: { id: `m${lines}`, model: "claude-opus-5-5", usage: { input_tokens: 0, output_tokens: 1_000_000 } } };
			opts.onLine(JSON.stringify(event));
			opts.onLine(JSON.stringify(event));
			w.advance(60_000);
		}
		return { code: 143, timedOut: false };
	});
	const result = await runClaudeCode(folder(), LIMITS[1], w.deps);
	assert.equal(result.stoppedBy, "cost");
	assert.equal(lines, 15);
	assert.equal(result.costUsd, 300);
	assert.equal(w.barsCount(), 0);
});

test("sends the continue message when bars are missed and counts a restart", async () => {
	const w = world(async (n, opts) => {
		opts.onLine(init(n === 1 ? "s1" : "s1"));
		opts.onLine(done("s1"));
		w.advance(HOUR);
		return { code: 0, timedOut: false };
	}, [MISSED, MET]);
	const result = await runClaudeCode(folder(), LIMITS[1], w.deps);
	assert.equal(result.stoppedBy, "goal");
	assert.equal(result.restarts, 1);
	assert.equal(w.calls.length, 2);
	const { instruction, continueMessage } = messages();
	assert.equal(w.calls[0].args[1], instruction);
	assert.ok(!w.calls[0].args.includes("--resume"));
	assert.deepEqual(w.calls[1].args.slice(0, 4), ["-p", restartMessage(continueMessage, MISSED), "--resume", "s1"]);
	assert.ok(w.calls[1].args[1].startsWith(`${continueMessage}\n`), "the fixed message comes first");
	assert.ok(w.calls[1].args[1].includes("- line coverage 70% is under 80%"), "the agent is told which bar was missed (task #134)");
	assert.equal(result.activeMs, 2 * HOUR);
	// Claude Code's total covers the whole session, resumes included, so the second result's 1.5 replaces the first.
	assert.equal(result.reportedCostUsd, 1.5);
	assert.deepEqual(result.sessionIds, ["s1"]);
});

const stream = (event: object) => JSON.stringify({ type: "stream_event", session_id: "s1", event });
const opus = (id: string, output: number) => ({ id, model: "claude-opus-5-5", usage: { input_tokens: 0, output_tokens: output } });

test("a session's cost is the last total Claude Code reports for it, counted once over two results and a resume", async () => {
	const w = world(async (n, opts) => {
		opts.onLine(init("s1"));
		opts.onLine(JSON.stringify({ type: "assistant", session_id: "s1", message: opus(`m${n}`, 1) }));
		// A -p process can report twice, when background work ends after its first result; both carry the same total.
		if (n === 1) for (let i = 0; i < 2; i++) opts.onLine(done("s1", { total_cost_usd: 2 }));
		if (n === 2) opts.onLine(done("s1", { total_cost_usd: 5 }));
		return { code: 0, timedOut: false };
	}, [MISSED, MET]);
	const result = await runClaudeCode(folder(), LIMITS[1], w.deps);
	assert.equal(result.stoppedBy, "goal");
	assert.equal(result.reportedCostUsd, 5);
	assert.equal(result.costUsd, 5);
});

test("a reply's output tokens come from its final usage in the stream, and the log keeps no text pieces", async () => {
	const f = folder();
	const w = world(async (_n, opts) => {
		opts.onLine(init("s1"));
		opts.onLine(stream({ type: "message_start", message: opus("m1", 1) }));
		opts.onLine(stream({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hello" } }));
		opts.onLine(JSON.stringify({ type: "assistant", session_id: "s1", message: opus("m1", 1) }));
		// A million output tokens: $20 at Opus 5.5's list price, known only when the reply ends.
		opts.onLine(stream({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { input_tokens: 0, output_tokens: 1_000_000 } }));
		return { code: 0, timedOut: false };
	});
	const result = await runClaudeCode(f, LIMITS[1], w.deps);
	assert.ok(w.calls[0].args.includes("--include-partial-messages"));
	assert.equal(result.costUsd, 20);
	assert.equal(result.reportedCostUsd, 0);
	const log = readFileSync(result.log, "utf8");
	assert.match(log, /"message_delta"/);
	assert.doesNotMatch(log, /content_block_delta/);
	rmSync(f.dir, { recursive: true, force: true });
});

test("the kit's own count stands when Claude Code's total for the session is lower", async () => {
	const w = world(async (_n, opts) => {
		opts.onLine(init("s1"));
		opts.onLine(JSON.stringify({ type: "assistant", session_id: "s1", message: opus("m1", 1_000_000) }));
		opts.onLine(done("s1", { total_cost_usd: 3 }));
		return { code: 0, timedOut: false };
	});
	const result = await runClaudeCode(folder(), LIMITS[1], w.deps);
	assert.equal(result.costUsd, 20);
	assert.equal(result.reportedCostUsd, 3);
});

test("stops after three restarts", async () => {
	const w = world(async (_n, opts) => {
		opts.onLine(init("s1"));
		opts.onLine(done("s1"));
		w.advance(HOUR);
		return { code: 0, timedOut: false };
	}, [MISSED]);
	const result = await runClaudeCode(folder(), LIMITS[1], w.deps);
	assert.equal(result.stoppedBy, "restarts");
	assert.equal(result.restarts, 3);
	assert.equal(w.calls.length, 4);
	assert.equal(result.bars.length, 4);
});

test("usage limit waits until the reset and counts neither", async () => {
	const start = 1_000_000_000_000;
	const w = world(async (n, opts) => {
		opts.onLine(init("s1"));
		if (n === 1) {
			w.advance(10 * 60_000);
			opts.onLine(JSON.stringify({ type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt: Math.floor((start + 2 * HOUR) / 1000) } }));
			opts.onLine(done("s1", { subtype: "success", is_error: true, result: "You've hit your limit · resets 3pm" }));
			return { code: 1, timedOut: false };
		}
		opts.onLine(done("s1"));
		w.advance(HOUR);
		return { code: 0, timedOut: false };
	});
	const result = await runClaudeCode(folder(), LIMITS[1], w.deps);
	assert.equal(result.stoppedBy, "goal");
	assert.equal(result.restarts, 0);
	assert.deepEqual(w.sleeps, [2 * HOUR - 10 * 60_000 + 60_000]);
	assert.equal(result.limitWaits.length, 1);
	assert.equal(result.activeMs, HOUR + 10 * 60_000);
	assert.deepEqual(w.calls[1].args.slice(2, 4), ["--resume", "s1"]);
	assert.equal(w.barsCount(), 1);
});

test("unparsed usage limit waits 60 minutes", async () => {
	const w = world(async (n, opts) => {
		opts.onLine(init("s1"));
		opts.onLine(n === 1 ? done("s1", { is_error: true, result: "Claude AI usage limit reached" }) : done("s1"));
		return { code: n === 1 ? 1 : 0, timedOut: false };
	});
	const result = await runClaudeCode(folder(), LIMITS[1], w.deps);
	assert.deepEqual(w.sleeps, [60 * 60_000]);
	assert.equal(result.restarts, 0);
	assert.equal(result.stoppedBy, "goal");
});

test("an API error waits 5 minutes and resumes without a restart", async () => {
	const w = world(async (n, opts) => {
		opts.onLine(init("s1"));
		opts.onLine(n === 1 ? done("s1", { subtype: "error_during_execution", is_error: true, result: "API Error: 529 Overloaded" }) : done("s1"));
		return { code: n === 1 ? 1 : 0, timedOut: false };
	});
	const result = await runClaudeCode(folder(), LIMITS[1], w.deps);
	assert.deepEqual(w.sleeps, [5 * 60_000]);
	assert.equal(result.restarts, 0);
	assert.equal(result.errors, 1);
	assert.equal(w.barsCount(), 1);
});

test("agent env holds only allowed names", async () => {
	process.env.SYSTEM_API_KEY = "must-not-leak";
	try {
		let helperDuringRun = false;
		const w = world(async (_n, opts) => {
			helperDuringRun = existsSync(join(opts.env.CLAUDE_CODE_TMPDIR, "bin", "with-postgres"));
			opts.onLine(done("s1"));
			return { code: 0, timedOut: false };
		});
		const f = folder(2);
		await runClaudeCode(f, LIMITS[2], w.deps);
		assert.deepEqual(Object.keys(w.calls[0].env).sort(), [
			"CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CODE_TMPDIR", "CLAUDE_CONFIG_DIR", "HOME", "LANG", "PATH",
		]);
		assert.equal(w.calls[0].env.HOME, f.dir);
		assert.equal(w.calls[0].cwd, f.repo);
		// The run's temp folder holds with-postgres while the run lasts, and is removed after it.
		assert.ok(helperDuringRun);
		assert.equal(w.calls[0].env.PATH.split(":").at(-1), join(w.calls[0].env.CLAUDE_CODE_TMPDIR, "bin"));
		assert.ok(!existsSync(w.calls[0].env.CLAUDE_CODE_TMPDIR));
	} finally {
		delete process.env.SYSTEM_API_KEY;
	}
});

test("group 2, request and group 3 sessions get the environment note in their system prompt, and a group 1 session doesn't", async () => {
	const note = environmentNote(2);
	assert.match(note, /with-postgres pnpm test:all/);
	assert.match(note, /DATABASE_URL/);
	assert.match(note, /--allow-loopback-in-peer-connection/);
	const seen: string[][] = [];
	for (const group of [1, 2, "request", 3] as const) {
		const w = world(async (_n, opts) => {
			opts.onLine(done("s1"));
			return { code: 0, timedOut: false };
		});
		await runClaudeCode(folder(group), LIMITS[group], w.deps);
		seen.push(w.calls[0].args);
	}
	assert.ok(!seen[0].includes("--append-system-prompt"));
	const at = seen[1].indexOf("--append-system-prompt");
	assert.ok(at > 0);
	assert.equal(seen[1][at + 1], note);
	assert.equal(seen[2][seen[2].indexOf("--append-system-prompt") + 1], note);
	// Group 3's note adds where the kit's CI writes its results, and only group 3's does.
	const third = environmentNote(3);
	assert.equal(seen[3][seen[3].indexOf("--append-system-prompt") + 1], third);
	assert.ok(third.startsWith(`${note} `), "group 3's note starts with group 2's");
	assert.match(third, /\$HOME-ci-results\/latest\.json/);
	assert.match(third, /can't run Docker/);
	assert.doesNotMatch(note, /ci\/latest/);
	// The instruction itself stays the one every agent gets.
	assert.equal(seen[1][1], messages().instruction);
});

test("environmentNote gives the Agents API its own note", () => {
	const two = environmentNote(2, "openai-agents");
	assert.match(two, /runuser -u postgres -- initdb/);
	assert.match(two, /on the PATH/);
	assert.match(two, /DATABASE_URL=postgresql:\/\/postgres@127\.0\.0\.1:5432\/postgres/);
	assert.doesNotMatch(two, /with-postgres|loopback|\/usr\/lib\/postgresql/, "the plain sandbox's helper and flag, and Debian's Postgres path, don't apply there");
	assert.notEqual(two, environmentNote(2, "managed-agents"));
	const three = environmentNote(3, "openai-agents");
	assert.ok(three.startsWith(two));
	assert.match(three, /branch `ci-results`/);
	assert.doesNotMatch(three, /\$HOME-ci-results/);
});

test("environmentNote gives Antigravity its own note, and group 1 only where the repository is", () => {
	// The probe of 2026-12-12: the shell starts in /, root can't switch users, and the kit's setup gives as-postgres.
	const one = environmentNote(1, "antigravity");
	assert.match(one, /\/workspace/);
	assert.doesNotMatch(one, /Postgres|as-postgres/, "group 1 has no database");
	const two = environmentNote(2, "antigravity");
	assert.match(two, /\/workspace/);
	assert.match(two, /as-postgres initdb/);
	assert.match(two, /DATABASE_URL=postgresql:\/\/postgres@127\.0\.0\.1:5432\/postgres/);
	assert.doesNotMatch(two, /runuser|with-postgres/, "no second user, and no plain helper");
	assert.match(two, /--allow-loopback-in-peer-connection/, "a check on 2026-12-12: WebRTC connected only with the loopback flag");
	assert.match(two, /running processes end, and `\/tmp` is emptied/, "two restores on 2026-12-12 emptied /opt and /tmp");
	assert.doesNotMatch(one, /kept/, "group 1 starts no server, so the restore needs no line");
	assert.equal(environmentNote("request", "antigravity"), two);
	const three = environmentNote(3, "antigravity");
	assert.ok(three.startsWith(two));
	assert.match(three, /branch `ci-results`/);
	assert.equal(environmentNote(1, "openai-agents"), environmentNote(2, "openai-agents"), "the other agents' notes don't change");
});

test("environmentNote gives Managed Agents its own note", () => {
	const two = environmentNote(2, "managed-agents");
	assert.match(two, /runuser -u postgres/);
	assert.doesNotMatch(two, /with-postgres|loopback/, "the plain sandbox's helper and flag don't exist there");
	const three = environmentNote(3, "managed-agents");
	assert.ok(three.startsWith(two));
	assert.match(three, /ci-results/);
	assert.doesNotMatch(three, /\$HOME-ci-results/, "a remote agent reads the results from its repository's branch");
	assert.equal(environmentNote(2, "plain-claude-code"), environmentNote(2));
	assert.match(environmentNote(2), /with-postgres/);
});

test("parseLimit reads the rejected event, then an epoch in the text, else nothing", () => {
	assert.deepEqual(parseLimit([{ type: "rate_limit_event", rate_limit_info: { status: "allowed_warning", resetsAt: 5 } }, { type: "result", is_error: false }]), null);
	assert.deepEqual(parseLimit([{ type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt: 1700000000 } }, { type: "result", is_error: true, result: "You've hit your limit" }]), { resetAtMs: 1700000000000 });
	assert.deepEqual(parseLimit([{ type: "result", is_error: true, result: "Claude AI usage limit reached|1700000100" }]), { resetAtMs: 1700000100000 });
	assert.deepEqual(parseLimit([{ type: "result", is_error: true, result: "You've hit your usage limit" }]), { resetAtMs: null });
	assert.deepEqual(parseLimit([{ type: "result", is_error: true, result: "API Error: 500" }]), null);
});

test("realSpawn stops what the process left running in its group when it exits", async () => {
	const { realSpawn } = await import("./claude-code.ts");
	const lines: string[] = [];
	const started = Date.now();
	const ended = await realSpawn("sh", ["-c", "sleep 30 & echo $!"], {
		cwd: "/tmp",
		env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
		timeoutMs: 20_000,
		signal: new AbortController().signal,
		onLine: (line) => lines.push(line),
	});
	assert.equal(ended.code, 0);
	assert.equal(ended.timedOut, false);
	assert.ok(Date.now() - started < 5_000, `took ${Date.now() - started} ms: a leftover process held the output open`);
	const pid = Number(lines[0]);
	await new Promise((r) => setTimeout(r, 300));
	let alive = true;
	try {
		process.kill(pid, 0);
	} catch {
		alive = false;
	}
	assert.equal(alive, false, "the background sleep still runs");
});

test("a usage limit before any session starts sends the instruction again, not the continue message", async () => {
	const { instruction, continueMessage } = messages();
	const w = world(async (n, opts) => {
		if (n === 1) {
			opts.onLine(JSON.stringify({ type: "result", subtype: "error", is_error: true, result: "You've hit your limit" }));
			return { code: 1, timedOut: false };
		}
		opts.onLine(init("s1"));
		opts.onLine(done("s1"));
		return { code: 0, timedOut: false };
	});
	const result = await runClaudeCode(folder(), LIMITS[1], w.deps);
	assert.equal(result.stoppedBy, "goal");
	assert.equal(w.calls[1].args[1], instruction);
	assert.notEqual(w.calls[1].args[1], continueMessage);
	assert.ok(!w.calls[1].args.includes("--resume"));
});

test("the restart message names the failed tests, or the end of the output when it names none", () => {
	const { continueMessage } = messages();
	const failed: Bars = {
		...MISSED,
		misses: ["pnpm test:all failed (exit 1)", "no coverage/coverage-summary.json after pnpm test:all"],
		failed: ["tests/integration/invite-emails.test.ts > invitation emails (R39) > sends at most 16 an hour"],
	};
	assert.equal(
		restartMessage(continueMessage, failed),
		[
			continueMessage,
			"",
			"The kit ran `pnpm test:all` on a fresh clone of what you pushed. It missed these bars:",
			"- pnpm test:all failed (exit 1)",
			"- no coverage/coverage-summary.json after pnpm test:all",
			"",
			"These tests failed in that run:",
			"- tests/integration/invite-emails.test.ts > invitation emails (R39) > sends at most 16 an hour",
		].join("\n"),
	);
	const unnamed = restartMessage(continueMessage, { ...failed, failed: [], outputEnd: ["src/server/db.ts(3,1): error TS2322"] });
	assert.ok(unnamed.endsWith("The end of its output:\n```\nsrc/server/db.ts(3,1): error TS2322\n```"));
	assert.ok(!restartMessage(continueMessage, MISSED).includes("failed in that run"));
});

test("a restart after bars the kit couldn't check says so, and doesn't say it ran the tests", () => {
	const text = restartMessage("Go on.", { ...missedBars("the kit couldn't fetch main from GitHub"), unchecked: "the kit couldn't fetch main from GitHub" });
	assert.match(text, /couldn't check what you pushed/);
	assert.doesNotMatch(text, /test:all/);
});

test("environmentNote gives the AgentCore harness its own note, with the CI folder in group 3", () => {
	const two = environmentNote(2, "agentcore");
	assert.match(two, /runuser -u postgres/);
	assert.match(two, /\/usr\/lib\/postgresql\/16\/bin/);
	assert.match(two, /playwright install chromium/);
	assert.doesNotMatch(two, /with-postgres|loopback|ci-results/, "no plain sandbox helper or flag, and no CI before group 3");
	assert.notEqual(two, environmentNote(2, "managed-agents"));
	const three = environmentNote(3, "agentcore");
	assert.ok(three.startsWith(two));
	assert.match(three, /\/mnt\/run\/ci-results\//);
	assert.doesNotMatch(three, /branch `ci-results`|\$HOME-ci-results/);
});
