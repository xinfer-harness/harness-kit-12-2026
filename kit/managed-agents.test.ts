import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { type Bars, missedBars } from "./bars.ts";
import { messages, restartMessage } from "./claude-code.ts";
import type { Group } from "./group.ts";
import type { MaApi, MaEvent } from "./ma-client.ts";
import { runManagedAgents } from "./managed-agents.ts";
import { LIMITS, type RunFolder } from "./run-folder.ts";

const met: Bars = { met: true, misses: [], failed: [], outputEnd: [], coverage: 0.9, counts: { unit: 1, integration: 1, e2e: 1 } };
const missed = (): Bars => ({ ...missedBars("coverage 50% is under 80%"), failed: ["rules > a bomb beats a straight"] });
const unchecked = (): Bars => ({ ...missedBars("the kit couldn't fetch main from GitHub"), unchecked: "the kit couldn't fetch main from GitHub" });

type Turn = { stop: string; error?: string } | "hang" | "deaf" | "terminated" | "quiet" | { fails: string } | { drops: string };

/**
 * A fake Managed Agents API. Each open of a session's stream plays its next turn:
 * - a stop reason gives an idle with it, after a session.error of the given type;
 * - "hang" waits for an interrupt, then gives an end_turn idle; "deaf" ignores interrupts;
 * - "terminated" ends the session; "quiet" is a stream that ends with nothing in it;
 * - `fails` refuses to open the stream; `drops` gives an event, then drops the connection.
 * Usage is per session. The session's status is idle, as a session is between turns.
 */
function fakeApi(sessions: { turns: Turn[]; cents?: number; seconds?: number }[], opts: { usageFails?: boolean; interruptFailsOnce?: boolean; createFails?: "before" | "after"; createFailsAt?: number } = {}) {
	let creates = 0;
	const titles = new Map<string, string>();
	const created: Parameters<MaApi["createSession"]>[0][] = [];
	const sent: string[] = [];
	const interrupts: string[] = [];
	const streams: AbortSignal[] = [];
	let n = 0;
	let opened = 0;
	let wake: (() => void) | null = null;
	let interruptFails = opts.interruptFailsOnce ?? false;
	const plan = new Map<string, { turns: Turn[]; cents: number; seconds: number }>();
	const ended = (signal: AbortSignal) => new Promise<void>((r) => (signal.aborted ? r() : signal.addEventListener("abort", () => r(), { once: true })));
	const api: MaApi = {
		async createSession(o) {
			// Only the given call fails: before it makes the session, or after, as a timeout that lost the answer.
			const fails = ++creates === (opts.createFailsAt ?? 1) ? opts.createFails : undefined;
			if (fails === "before") throw new Error("Request timed out.");
			created.push(o);
			const id = `sesn_${++n}`;
			const s = sessions.shift() ?? { turns: [{ stop: "end_turn" }] };
			plan.set(id, { turns: [...s.turns], cents: s.cents ?? 0, seconds: s.seconds ?? 0 });
			titles.set(id, o.title);
			if (fails === "after") throw new Error("Request timed out.");
			return id;
		},
		async sessionsSince(o) {
			return [...titles].filter(([, title]) => title === o.title).map(([id]) => id).reverse();
		},
		async stream(id, signal) {
			streams.push(signal);
			const s = plan.get(id);
			const turn = s?.turns.shift() ?? { stop: "end_turn" };
			const k = `${id}-${++opened}`;
			if (typeof turn === "object" && "fails" in turn) throw new Error(turn.fails);
			return (async function* (): AsyncIterable<MaEvent> {
				if (turn === "quiet") return;
				yield { id: `${k}-msg`, type: "agent.message", processed_at: "t", content: [{ type: "text", text: "working" }] };
				if (typeof turn === "object" && "drops" in turn) throw new Error(turn.drops);
				if (turn === "terminated") {
					yield { id: `${k}-end`, type: "session.status_terminated", processed_at: "t" };
					return;
				}
				if (turn === "deaf") {
					await ended(signal);
					return;
				}
				if (turn === "hang") {
					await Promise.race([new Promise<void>((r) => (wake = r)), ended(signal)]);
					if (signal.aborted) return;
				}
				const stop = turn === "hang" ? { stop: "end_turn" } : turn;
				if (stop.error) yield { id: `${k}-error`, type: "session.error", processed_at: "t", error: { type: stop.error, message: "limit" } };
				yield { id: `${k}-idle`, type: "session.status_idle", processed_at: "t", stop_reason: { type: stop.stop, event_ids: [] } };
			})();
		},
		async *history() {},
		async status() {
			return "idle";
		},
		async confirm() {},
		async send(_id, text) {
			sent.push(text);
		},
		async interrupt(id) {
			interrupts.push(id);
			if (interruptFails) {
				interruptFails = false;
				throw new Error("529 overloaded");
			}
			wake?.();
		},
		async usage(id) {
			if (opts.usageFails) throw new Error("529 overloaded");
			const s = plan.get(id);
			return { listCostCents: s?.cents ?? 0, activeSeconds: s?.seconds ?? 0 };
		},
	};
	return { api, created, sent, interrupts, streams };
}

function folderFor(group: Group): RunFolder {
	const dir = mkdtempSync(join(tmpdir(), "ma-run-"));
	return { runId: "ma-t", group, dir, repo: join(dir, "repo"), remote: join(dir, "remote.git"), config: join(dir, "config"), logs: join(dir, "config", "kit", "logs") };
}

const FIVE_MINUTES = 5 * 60_000;

/** Runs a stage against the fake. A sleep with a signal is a timer: it waits for its abort, unless the test lets the
 * time run out; then it passes after one turn of the event loop, so events already waiting come first, as they would
 * before a real wait ran out. A sleep without one is a wait between errors or opens, and passes at once. */
async function run(group: Group, api: MaApi, bars: Bars[], opts: { timeRunsOut?: boolean } = {}) {
	const folder = folderFor(group);
	let now = 0;
	const sleeps: number[] = [];
	const timers: AbortSignal[] = [];
	const says: string[] = [];
	let checks = 0;
	const result = await runManagedAgents(folder, LIMITS[group], {
		api,
		agentId: "agent_1",
		environmentId: "env_1",
		repoUrl: "https://github.com/org/managed-agents-ma-t",
		githubToken: "token-value",
		note: "the note",
		clock: { now: () => now },
		sleep: (ms, signal) => {
			if (!signal) {
				sleeps.push(ms);
				now += ms;
				return Promise.resolve();
			}
			timers.push(signal);
			if (opts.timeRunsOut) {
				now += ms;
				return new Promise<void>((r) => setImmediate(r));
			}
			return new Promise<void>((r) => signal.addEventListener("abort", () => r(), { once: true }));
		},
		bars: async () => {
			checks++;
			return bars.shift() ?? met;
		},
		say: (text) => says.push(text),
	});
	return { result, folder, sleeps, says, errorWaits: () => sleeps.filter((ms) => ms === FIVE_MINUTES).length, timers, checks: () => checks };
}

test("creates the session with the budget in cents, the note and the instruction", async () => {
	const f = fakeApi([{ turns: [{ stop: "end_turn" }] }]);
	await run(2, f.api, [met]);
	assert.equal(f.created.length, 1);
	const o = f.created[0];
	assert.equal(o.budgetCents, 20000);
	assert.equal(o.system, "the note");
	assert.equal(o.instruction, messages().instruction);
	assert.equal(o.agentId, "agent_1");
	assert.equal(o.environmentId, "env_1");
	assert.equal(o.repoUrl, "https://github.com/org/managed-agents-ma-t");
	assert.equal(o.githubToken, "token-value");
});

test("group 1 has no system prompt", async () => {
	const f = fakeApi([{ turns: [{ stop: "end_turn" }] }]);
	await run(1, f.api, [met]);
	assert.equal(f.created[0].system, null);
});

test("stops on the goal when the bars are met after the first end_turn", async () => {
	const f = fakeApi([{ turns: [{ stop: "end_turn" }] }]);
	const { result } = await run(2, f.api, [met]);
	assert.equal(result.stoppedBy, "goal");
	assert.equal(result.restarts, 0);
	assert.deepEqual(result.sessionIds, ["sesn_1"]);
	assert.deepEqual(result.limitWaits, []);
});

test("sends the restart message when the bars are missed", async () => {
	const f = fakeApi([{ turns: [{ stop: "end_turn" }, { stop: "end_turn" }] }]);
	const first = missed();
	const { result } = await run(2, f.api, [first, met]);
	assert.deepEqual(f.sent, [restartMessage(messages().continueMessage, first)]);
	assert.equal(result.restarts, 1);
	assert.equal(result.stoppedBy, "goal");
	assert.equal(result.bars.length, 2);
});

test("stops after three restarts", async () => {
	const f = fakeApi([{ turns: [{ stop: "end_turn" }, { stop: "end_turn" }, { stop: "end_turn" }, { stop: "end_turn" }] }]);
	const { result } = await run(2, f.api, [missed(), missed(), missed(), missed()]);
	assert.equal(result.stoppedBy, "restarts");
	assert.equal(result.restarts, 3);
	assert.equal(f.sent.length, 3);
});

test("stops at budget_reached, with no bars check", async () => {
	const f = fakeApi([{ turns: [{ stop: "budget_reached" }], cents: 20000 }]);
	const r = await run(2, f.api, []);
	assert.equal(r.result.stoppedBy, "cost");
	assert.equal(r.checks(), 0);
});

test("interrupts at the time limit", async () => {
	const f = fakeApi([{ turns: ["hang"], seconds: 10 * 3600 }]);
	const r = await run(2, f.api, [], { timeRunsOut: true });
	assert.deepEqual(f.interrupts, ["sesn_1"]);
	assert.equal(r.result.stoppedBy, "time");
	assert.equal(r.checks(), 0);
});

test("a session that doesn't stop at the interrupt is interrupted again, and the kit stops following it", async () => {
	const f = fakeApi([{ turns: ["deaf"], seconds: 10 * 3600 }]);
	const r = await run(2, f.api, [], { timeRunsOut: true });
	assert.equal(r.result.stoppedBy, "time");
	assert.deepEqual(f.interrupts, ["sesn_1", "sesn_1"]);
	assert.ok(f.streams.every((s) => s.aborted), "no stream is left open");
});

test("an interrupt that fails is tried again", async () => {
	const f = fakeApi([{ turns: ["hang"], seconds: 10 * 3600 }], { interruptFailsOnce: true });
	const r = await run(2, f.api, [], { timeRunsOut: true });
	assert.equal(r.result.stoppedBy, "time");
	assert.equal(f.interrupts.length, 2);
});

test("a turn within the time limit isn't interrupted", async () => {
	const f = fakeApi([{ turns: [{ stop: "end_turn" }] }]);
	await run(2, f.api, [met]);
	assert.deepEqual(f.interrupts, []);
});

test("a terminated session starts a new one with the instruction, counted as a restart", async () => {
	const f = fakeApi([{ turns: ["terminated"], cents: 500 }, { turns: [{ stop: "end_turn" }] }]);
	const { result } = await run(2, f.api, [missed(), met]);
	assert.deepEqual(result.sessionIds, ["sesn_1", "sesn_2"]);
	assert.equal(result.restarts, 1);
	assert.equal(f.created[1].instruction, messages().instruction);
	assert.equal(f.created[1].budgetCents, 19500, "the new session's budget is what is left");
	assert.equal(result.stoppedBy, "goal");
});

test("a terminated session whose pushed work meets the bars stops on the goal", async () => {
	const f = fakeApi([{ turns: ["terminated"] }]);
	const { result } = await run(2, f.api, [met]);
	assert.equal(result.stoppedBy, "goal");
	assert.deepEqual(result.sessionIds, ["sesn_1"]);
});

test("a wait that the kit can't answer counts an error, and the work goes on in a new session as a restart", async () => {
	const f = fakeApi([{ turns: [{ stop: "requires_action" }, "quiet", "quiet", "quiet", "quiet", "quiet"] }, { turns: [{ stop: "end_turn" }] }]);
	const r = await run(2, f.api, [missed(), met]);
	assert.equal(r.result.errors, 1);
	assert.deepEqual(f.sent, [], "no user.message goes to a session that accepts only settle events");
	assert.deepEqual(r.result.sessionIds, ["sesn_1", "sesn_2"]);
	assert.equal(r.result.restarts, 1);
	assert.equal(r.result.stoppedBy, "goal");
});

test("retries_exhausted waits five minutes and sends the continue message", async () => {
	const f = fakeApi([{ turns: [{ stop: "retries_exhausted", error: "model_overloaded_error" }, { stop: "end_turn" }] }]);
	const r = await run(2, f.api, [met]);
	assert.equal(r.result.errors, 1);
	assert.equal(r.errorWaits(), 1);
	assert.deepEqual(f.sent, [messages().continueMessage]);
});

test("the tool round limit and the compaction limit send the continue message at once, with no error", async () => {
	for (const error of ["tool_use_limit_reached_error", "compaction_limit_reached_error"]) {
		const f = fakeApi([{ turns: [{ stop: "retries_exhausted", error }, { stop: "end_turn" }] }]);
		const r = await run(2, f.api, [met]);
		assert.equal(r.result.errors, 0, error);
		assert.equal(r.errorWaits(), 0, error);
		assert.equal(r.checks(), 1, `${error}: only the end_turn is checked`);
		assert.deepEqual(f.sent, [messages().continueMessage], error);
	}
});

test("a stream that drops in the middle of a turn costs nothing, however often", async () => {
	const drops: Turn[] = Array.from({ length: 8 }, () => ({ drops: "terminated: other side closed" }));
	const f = fakeApi([{ turns: [...drops, { stop: "end_turn" }] }]);
	const r = await run(2, f.api, [met]);
	assert.equal(r.result.stoppedBy, "goal");
	assert.equal(r.result.errors, 0);
	assert.equal(r.errorWaits(), 0);
});

test("an API error waits five minutes and follows the session again", async () => {
	const fails: Turn[] = Array.from({ length: 6 }, () => ({ fails: "Could not resolve host: api.anthropic.com" }));
	const f = fakeApi([{ turns: [...fails, { stop: "end_turn" }] }]);
	const r = await run(2, f.api, [met]);
	assert.equal(r.result.errors, 1);
	assert.equal(r.errorWaits(), 1);
	assert.deepEqual(f.sent, [], "the session was still running, so nothing is sent");
	assert.equal(r.result.stoppedBy, "goal");
});

test("API errors count as in a row only while no event comes between them", async () => {
	const outage = (): Turn[] => Array.from({ length: 6 }, () => ({ fails: "Could not resolve host: api.anthropic.com" }));
	const turns: Turn[] = [];
	for (let i = 0; i < 7; i++) turns.push(...outage(), { drops: "terminated" });
	const f = fakeApi([{ turns: [...turns, { stop: "end_turn" }] }]);
	const r = await run(2, f.api, [met]);
	assert.equal(r.result.errors, 7);
	assert.equal(r.result.stoppedBy, "goal");
});

test("every time-limit timer is stopped when its turn ends, an API error included", async () => {
	const fails: Turn[] = Array.from({ length: 6 }, () => ({ fails: "socket hang up" }));
	const f = fakeApi([{ turns: [...fails, { stop: "end_turn" }] }]);
	const r = await run(2, f.api, [met]);
	assert.ok(r.timers.length >= 2);
	assert.ok(r.timers.every((signal) => signal.aborted), "no timer is left waiting");
	assert.ok(f.streams.every((signal) => signal.aborted), "no stream is left open");
});

test("six API errors in a row stop the stage with the error", async () => {
	const turns: Turn[] = Array.from({ length: 36 }, () => ({ fails: "401 invalid x-api-key" }));
	const f = fakeApi([{ turns }]);
	await assert.rejects(run(2, f.api, []), /401 invalid x-api-key/);
});

test("a usage read that fails keeps the last figures, and the stage goes on", async () => {
	const f = fakeApi([{ turns: [{ stop: "end_turn" }] }], { usageFails: true });
	const { result } = await run(2, f.api, [met]);
	assert.equal(result.stoppedBy, "goal");
	assert.equal(result.costUsd, 0);
});

test("a refused turn counts an error and is said in the log, then the bars are checked", async () => {
	const f = fakeApi([{ turns: [{ stop: "refusal" }, { stop: "end_turn" }] }]);
	const r = await run(2, f.api, [missed(), met]);
	assert.equal(r.result.errors, 1);
	assert.ok(r.says.some((s) => /refused/.test(s)), r.says.join("\n"));
	assert.equal(r.checks(), 2);
	assert.equal(r.result.stoppedBy, "goal");
});

test("a new session with one cent left gets a budget of one cent, not zero", async () => {
	const f = fakeApi([{ turns: ["terminated"], cents: 19_999 }, { turns: [{ stop: "end_turn" }] }]);
	await run(2, f.api, [missed(), met]);
	assert.equal(f.created[1].budgetCents, 1);
});

test("a session that a timed-out create call made is followed, not made again", async () => {
	const f = fakeApi([{ turns: [{ stop: "end_turn" }] }], { createFails: "after" });
	const r = await run(2, f.api, [met]);
	assert.equal(f.created.length, 1, "one session made");
	assert.deepEqual(f.sent, [], "its instruction went with the create call, and isn't sent again");
	assert.deepEqual(r.result.sessionIds, ["sesn_1"]);
	assert.equal(r.result.stoppedBy, "goal");
});

test("a create call that failed before making a session is tried again after the wait", async () => {
	const f = fakeApi([{ turns: [{ stop: "end_turn" }] }], { createFails: "before" });
	const r = await run(2, f.api, [met]);
	assert.equal(r.errorWaits(), 1);
	assert.deepEqual(r.result.sessionIds, ["sesn_1"]);
	assert.equal(r.result.stoppedBy, "goal");
});

test("an earlier session of the stage isn't taken for one a failed create call made", async () => {
	const f = fakeApi([{ turns: ["terminated"] }, { turns: [{ stop: "end_turn" }] }], { createFails: "before", createFailsAt: 2 });
	const r = await run(2, f.api, [missed(), met]);
	assert.deepEqual(r.result.sessionIds, ["sesn_1", "sesn_2"]);
	assert.equal(f.created[1].instruction, messages().instruction);
	assert.equal(r.result.stoppedBy, "goal");
});

test("bars the kit couldn't check are checked again after five minutes, with no restart and no message", async () => {
	const f = fakeApi([{ turns: [{ stop: "end_turn" }] }]);
	const r = await run(2, f.api, [unchecked(), met]);
	assert.equal(r.checks(), 2);
	assert.equal(r.errorWaits(), 1);
	assert.equal(r.result.errors, 1);
	assert.equal(r.result.restarts, 0);
	assert.deepEqual(f.sent, []);
	assert.equal(r.result.stoppedBy, "goal");
});

test("bars still unchecked after five waits count as missed", async () => {
	const f = fakeApi([{ turns: [{ stop: "end_turn" }, { stop: "end_turn" }] }]);
	const r = await run(2, f.api, [unchecked(), unchecked(), unchecked(), unchecked(), unchecked(), unchecked(), met]);
	assert.equal(r.checks(), 7);
	assert.equal(r.errorWaits(), 5);
	assert.equal(r.result.restarts, 1);
	assert.equal(r.result.stoppedBy, "goal");
});

test("cost and time come from the sessions' usage", async () => {
	const f = fakeApi([
		{ turns: ["terminated"], cents: 150, seconds: 600 },
		{ turns: [{ stop: "end_turn" }], cents: 250, seconds: 900 },
	]);
	const { result } = await run(2, f.api, [missed(), met]);
	assert.equal(result.costUsd, 4);
	assert.equal(result.reportedCostUsd, 4);
	assert.equal(result.activeMs, 1_500_000);
});

test("every event goes to the log as one JSON line", async () => {
	const f = fakeApi([{ turns: [{ stop: "end_turn" }] }]);
	const { result, folder } = await run(2, f.api, [met]);
	assert.equal(result.log, join(folder.logs, "run-group-2.jsonl"));
	const lines = readFileSync(result.log, "utf8").trim().split("\n");
	assert.deepEqual(
		lines.map((line) => (JSON.parse(line) as MaEvent).type),
		["agent.message", "session.status_idle"],
	);
});
