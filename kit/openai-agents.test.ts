import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import OpenAI from "openai";
import { type Bars, missedBars } from "./bars.ts";
import { messages, restartMessage } from "./claude-code.ts";
import type { Group } from "./group.ts";
import type { OaApi, OaEnvironment, OaEvent, OaUsage } from "./oa-client.ts";
import { runOpenAiAgents } from "./openai-agents.ts";
import { LIMITS, type RunFolder } from "./run-folder.ts";

const met: Bars = { met: true, misses: [], failed: [], outputEnd: [], coverage: 0.9, counts: { unit: 1, integration: 1, e2e: 1 } };
const missed = (): Bars => ({ ...missedBars("coverage 50% is under 80%"), failed: ["rules > a bomb beats a straight"] });
const unchecked = (): Bars => ({ ...missedBars("the kit couldn't fetch main from GitHub"), unchecked: "the kit couldn't fetch main from GitHub" });
const environment: OaEnvironment = { network: { access: "restricted", allowed_domains: ["github.com"] }, setup_commands: [{ command: "git clone x" }] };

type End = "completed" | "failed" | "cancelled" | "budget_reached" | "requires_action" | "idle_timeout" | "session_failed";
type Turn = End | "hang" | "deaf" | { apiError: number; code?: string } | { apiErrorAfterItem: number } | "drops" | "billing";
type Plan = { turns: Turn[]; usage?: Partial<OaUsage>; turnMs?: number };

/**
 * A fake Agents API. Each open of a session's stream plays its next turn, which takes the session's turnMs on the
 * clock:
 * - an end gives turn.created, an item, then the event for that end;
 * - "hang" waits for a cancel, then gives turn.cancelled; "deaf" ignores cancels;
 * - "drops" gives an item, then the connection breaks, and the session is idle;
 * - `apiError` refuses to open the stream with that status and code; `apiErrorAfterItem` gives an item, then that error;
 * - "billing" gives an item, then the error event oa-1 met on 2026-12-11: a usage or billing limit.
 */
function fakeApi(plans: Plan[], opts: { usageFails?: boolean; usageAfterFirst?: OaUsage; tokensLagReads?: number; lagUsage?: Partial<OaUsage> } = {}) {
	const clock = { ms: 0 };
	const created: Parameters<OaApi["createSession"]>[0][] = [];
	const sent: string[] = [];
	const cancels: string[] = [];
	const streams: AbortSignal[] = [];
	const usageReads = new Map<string, number>();
	let n = 0;
	let opened = 0;
	let wake: (() => void) | null = null;
	const plan = new Map<string, Plan & { turns: Turn[] }>();
	const ended = (signal: AbortSignal) => new Promise<void>((r) => (signal.aborted ? r() : signal.addEventListener("abort", () => r(), { once: true })));
	const api: OaApi = {
		async createSession(o) {
			created.push(o);
			const id = `sess_${++n}`;
			const p = plans.shift() ?? { turns: ["completed"] };
			plan.set(id, { ...p, turns: [...p.turns] });
			return id;
		},
		async stream(id, signal) {
			streams.push(signal);
			const p = plan.get(id);
			const turn = p?.turns.shift() ?? "completed";
			const k = `t${++opened}`;
			if (typeof turn === "object" && "apiError" in turn) throw new OpenAI.APIError(turn.apiError, turn.code ? { code: turn.code } : undefined, "overloaded", new Headers());
			clock.ms += p?.turnMs ?? 0;
			return (async function* (): AsyncIterable<OaEvent> {
				yield { type: "agent.session.turn.created", turn_id: k };
				yield { type: "agent.session.turn.item.done", turn_id: k, item: { id: `${k}-item`, type: "agent_message", turn_id: k, status: "completed" } };
				if (turn === "drops") throw new Error("socket hang up");
				if (turn === "billing") {
					yield { type: "error", error: { code: "usage_limit_exceeded", message: "Your organization has reached a usage or billing limit." } };
					return;
				}
				if (typeof turn === "object") throw new OpenAI.APIError(turn.apiErrorAfterItem, undefined, "overloaded", new Headers());
				if (turn === "deaf") return void (await ended(signal));
				if (turn === "hang") {
					await Promise.race([new Promise<void>((r) => (wake = r)), ended(signal)]);
					if (signal.aborted) return;
					yield { type: "agent.session.turn.cancelled", turn_id: k };
					return;
				}
				if (turn === "completed" || turn === "failed" || turn === "cancelled") yield { type: `agent.session.turn.${turn}`, turn_id: k };
				else if (turn === "idle_timeout" || turn === "session_failed") yield { type: "agent.session.failed", session: { error: turn === "idle_timeout" ? "idle_timeout" : "sandbox_error" } };
				else yield { type: `agent.session.${turn}` };
			})();
		},
		async status() {
			return { status: "idle", error: null };
		},
		async *items() {},
		async send(_id, text) {
			sent.push(text);
		},
		async cancel(id) {
			cancels.push(id);
			wake?.();
		},
		async usage(id) {
			if (opts.usageFails) throw new OpenAI.APIError(529, undefined, "overloaded", new Headers());
			const reads = (usageReads.get(id) ?? 0) + 1;
			usageReads.set(id, reads);
			if (reads > 1 && opts.usageAfterFirst) return opts.usageAfterFirst;
			// OpenAI's spend figure is there before its token counts, as oa-1's group 2 read on 2026-12-11.
			if (reads <= (opts.tokensLagReads ?? 0)) return { inputTokens: 0, cachedTokens: 0, outputTokens: 0, ...opts.lagUsage, consumedCents: plan.get(id)?.usage?.consumedCents ?? null };
			return { inputTokens: 0, cachedTokens: 0, outputTokens: 0, consumedCents: null, ...plan.get(id)?.usage };
		},
	};
	return { api, clock, created, sent, cancels, streams };
}

function folderFor(group: Group): RunFolder {
	const dir = mkdtempSync(join(tmpdir(), "oa-run-"));
	return { runId: "oa-t", group, dir, repo: join(dir, "repo"), remote: join(dir, "remote.git"), config: join(dir, "config"), logs: join(dir, "config", "kit", "logs") };
}

const FIVE_MINUTES = 5 * 60_000;

/** Runs a stage against the fake, as managed-agents.test.ts does: a sleep with a signal is a timer, which waits for
 * its abort unless the test lets the time run out; a sleep without one is a wait between errors, and passes at once. */
async function run(group: Group, f: ReturnType<typeof fakeApi>, bars: Bars[], opts: { timeRunsOut?: boolean } = {}) {
	const folder = folderFor(group);
	const sleeps: number[] = [];
	const timers: AbortSignal[] = [];
	let checks = 0;
	const result = await runOpenAiAgents(folder, LIMITS[group], {
		api: f.api,
		environment,
		vaultId: "vault_1",
		note: "the note",
		clock: { now: () => f.clock.ms },
		sleep: (ms, signal) => {
			if (!signal) {
				sleeps.push(ms);
				f.clock.ms += ms;
				return Promise.resolve();
			}
			timers.push(signal);
			if (opts.timeRunsOut) {
				f.clock.ms += ms;
				return new Promise<void>((r) => setImmediate(r));
			}
			return new Promise<void>((r) => signal.addEventListener("abort", () => r(), { once: true }));
		},
		bars: async () => {
			checks++;
			return bars.shift() ?? met;
		},
	});
	return { result, folder, sleeps, errorWaits: () => sleeps.filter((ms) => ms === FIVE_MINUTES).length, timers, checks: () => checks };
}

test("creates the session with the budget in cents, the note, the environment, the vault and the instruction", async () => {
	const f = fakeApi([{ turns: ["completed"] }]);
	await run(2, f, [met]);
	assert.equal(f.created.length, 1);
	const o = f.created[0];
	assert.equal(o.budgetCents, 20000);
	assert.equal(o.instructions, "the note");
	assert.equal(o.instruction, messages().instruction);
	assert.deepEqual(o.environment, environment);
	assert.equal(o.vaultId, "vault_1");
});

test("group 1 has no instructions", async () => {
	const f = fakeApi([{ turns: ["completed"] }]);
	await run(1, f, [met]);
	assert.equal(f.created[0].instructions, null);
});

test("stops on the goal when the bars are met after the first completed turn", async () => {
	const f = fakeApi([{ turns: ["completed"] }]);
	const { result } = await run(2, f, [met]);
	assert.equal(result.stoppedBy, "goal");
	assert.equal(result.restarts, 0);
	assert.equal(result.errors, 0);
	assert.deepEqual(result.sessionIds, ["sess_1"]);
});

test("sends the restart message when the bars are missed", async () => {
	const f = fakeApi([{ turns: ["completed", "completed"] }]);
	const first = missed();
	const { result } = await run(2, f, [first, met]);
	assert.deepEqual(f.sent, [restartMessage(messages().continueMessage, first)]);
	assert.equal(result.restarts, 1);
	assert.equal(result.stoppedBy, "goal");
	assert.equal(result.bars.length, 2);
});

test("stops after three restarts", async () => {
	const f = fakeApi([{ turns: ["completed", "completed", "completed", "completed"] }]);
	const { result } = await run(2, f, [missed(), missed(), missed(), missed()]);
	assert.equal(result.stoppedBy, "restarts");
	assert.equal(result.restarts, 3);
	assert.equal(f.sent.length, 3);
});

test("a turn cancelled by someone else is checked like a completed one", async () => {
	const f = fakeApi([{ turns: ["cancelled"] }]);
	const r = await run(2, f, [met]);
	assert.equal(r.result.stoppedBy, "goal");
	assert.equal(r.checks(), 1);
});

test("stops at budget_reached, with no bars check", async () => {
	const f = fakeApi([{ turns: ["budget_reached"] }]);
	const r = await run(2, f, []);
	assert.equal(r.result.stoppedBy, "cost");
	assert.equal(r.checks(), 0);
});

test("cancels the turn at the time limit", async () => {
	const f = fakeApi([{ turns: ["hang"] }]);
	const r = await run(2, f, [], { timeRunsOut: true });
	assert.deepEqual(f.cancels, ["sess_1"]);
	assert.equal(r.result.stoppedBy, "time");
	assert.equal(r.checks(), 0);
});

test("a session that doesn't stop at the cancel is cancelled again, and the kit stops following it", async () => {
	const f = fakeApi([{ turns: ["deaf"] }]);
	const r = await run(2, f, [], { timeRunsOut: true });
	assert.deepEqual(f.cancels, ["sess_1", "sess_1"]);
	assert.equal(r.result.stoppedBy, "time");
	assert.ok(f.streams.every((s) => s.aborted), "every stream is closed");
});

test("a turn within the time limit isn't cancelled, and its timer is stopped", async () => {
	const f = fakeApi([{ turns: ["completed"] }]);
	const r = await run(2, f, [met]);
	assert.deepEqual(f.cancels, []);
	assert.ok(r.timers.length > 0 && r.timers.every((t) => t.aborted));
});

test("an idle_timeout starts a new session with the instruction, counted as a restart", async () => {
	const f = fakeApi([{ turns: ["idle_timeout"] }, { turns: ["completed"] }]);
	const { result } = await run(2, f, [missed(), met]);
	assert.deepEqual(result.sessionIds, ["sess_1", "sess_2"]);
	assert.equal(f.created[1].instruction, messages().instruction);
	assert.equal(f.created[1].instructions, "the note");
	assert.deepEqual(f.sent, []);
	assert.equal(result.restarts, 1);
	assert.equal(result.errors, 0);
	assert.equal(result.stoppedBy, "goal");
});

test("a new session gets what is left of the budget, and the old one's container time ends", async () => {
	const usage = { inputTokens: 1_000_000, cachedTokens: 0, outputTokens: 100_000, consumedCents: null };
	const f = fakeApi([{ turns: ["idle_timeout"], usage, turnMs: 3_600_000 }, { turns: ["completed"], turnMs: 3_600_000 }]);
	const { result } = await run(2, f, [missed(), met]);
	assert.equal(f.created[1].budgetCents, 20000 - 1236);
	assert.equal(result.costUsd, 12.72, "$12.36, and $0.36 for an hour of the second container");
});

test("an idle_timeout whose pushed work meets the bars stops on the goal", async () => {
	const f = fakeApi([{ turns: ["idle_timeout"] }]);
	const { result } = await run(2, f, [met]);
	assert.equal(result.stoppedBy, "goal");
	assert.equal(result.restarts, 0);
});

test("a failed session counts an error, and the work goes on in a new session as a restart", async () => {
	const f = fakeApi([{ turns: ["session_failed"] }, { turns: ["completed"] }]);
	const { result } = await run(2, f, [missed(), met]);
	assert.equal(result.errors, 1);
	assert.equal(result.restarts, 1);
	assert.deepEqual(result.sessionIds, ["sess_1", "sess_2"]);
});

test("requires_action counts an error, and the work goes on in a new session as a restart", async () => {
	const f = fakeApi([{ turns: ["requires_action"] }, { turns: ["completed"] }]);
	const { result } = await run(2, f, [missed(), met]);
	assert.equal(result.errors, 1);
	assert.equal(result.restarts, 1);
	assert.deepEqual(result.sessionIds, ["sess_1", "sess_2"]);
	assert.equal(result.stoppedBy, "goal");
});

test("a failed turn waits five minutes, counts an error and sends the continue message", async () => {
	const f = fakeApi([{ turns: ["failed", "completed"] }]);
	const r = await run(2, f, [met]);
	assert.equal(r.errorWaits(), 1);
	assert.equal(r.result.errors, 1);
	assert.deepEqual(f.sent, [messages().continueMessage]);
	assert.equal(r.checks(), 1, "no bars check after a failed turn");
	assert.equal(r.result.stoppedBy, "goal");
});

test("after five failed turns in a row, the bars are checked anyway", async () => {
	const f = fakeApi([{ turns: ["failed", "failed", "failed", "failed", "failed", "failed", "completed"] }]);
	const r = await run(2, f, [missed(), met]);
	assert.equal(r.errorWaits(), 5);
	assert.equal(r.result.errors, 6);
	assert.equal(r.checks(), 2);
	assert.equal(r.result.restarts, 1);
	assert.equal(r.result.stoppedBy, "goal");
});

test("a stream that drops in the middle of a turn costs nothing", async () => {
	const f = fakeApi([{ turns: ["drops"] }]);
	const r = await run(2, f, [met]);
	assert.equal(r.result.errors, 0);
	assert.equal(r.errorWaits(), 0);
	assert.equal(r.result.stoppedBy, "goal");
});

test("a turn refused for a usage or billing limit stops the stage at once, with no wait, restart or bars check", async () => {
	const f = fakeApi([{ turns: ["billing", "completed"] }]);
	await assert.rejects(run(2, f, [met]), /usage or billing limit/);
	assert.equal(f.created.length, 1);
	assert.deepEqual(f.sent, [], "no continue message");
});

test("an API error for a billing limit stops the stage at once, with no wait", async () => {
	const f = fakeApi([{ turns: [{ apiError: 429, code: "insufficient_quota" }, "completed"] }]);
	await assert.rejects(run(2, f, [met]), /insufficient_quota/);
	assert.deepEqual(f.sent, []);
});

test("a rate limit isn't a billing limit: it waits five minutes and the stage goes on", async () => {
	const f = fakeApi([{ turns: [{ apiError: 429, code: "rate_limit_exceeded" }, "completed"] }]);
	const r = await run(2, f, [met]);
	assert.equal(r.errorWaits(), 1);
	assert.equal(r.result.stoppedBy, "goal");
});

test("an API error waits five minutes and follows the session again", async () => {
	const f = fakeApi([{ turns: [{ apiError: 529 }, "completed"] }]);
	const r = await run(2, f, [met]);
	assert.equal(r.errorWaits(), 1);
	assert.equal(r.result.errors, 1);
	assert.deepEqual(r.result.sessionIds, ["sess_1"]);
	assert.deepEqual(f.sent, [], "the session is followed again, with no new message");
	assert.equal(r.result.stoppedBy, "goal");
});

test("an API error after an item doesn't count as in a row", async () => {
	const f = fakeApi([{ turns: [...Array.from({ length: 6 }, () => ({ apiErrorAfterItem: 529 })), "completed"] }]);
	const r = await run(2, f, [met]);
	assert.equal(r.result.stoppedBy, "goal");
	assert.equal(r.result.errors, 6);
});

test("six API errors in a row stop the stage with the error", async () => {
	const f = fakeApi([{ turns: Array.from({ length: 6 }, () => ({ apiError: 529 })) }]);
	await assert.rejects(run(2, f, []), /overloaded/);
});

test("API errors count as in a row only while no item comes between them", async () => {
	const turns: Turn[] = [];
	for (let i = 0; i < 4; i++) turns.push({ apiError: 529 }, { apiError: 529 }, { apiError: 529 }, "failed");
	turns.push("completed");
	const f = fakeApi([{ turns }]);
	const r = await run(2, f, [met]);
	assert.equal(r.result.stoppedBy, "goal");
	assert.equal(r.result.errors, 16);
});

test("a usage read that fails keeps the last figures, and the stage goes on", async () => {
	const f = fakeApi([{ turns: ["completed"] }], { usageFails: true });
	const { result } = await run(2, f, [met]);
	assert.equal(result.stoppedBy, "goal");
	assert.ok(Number.isFinite(result.costUsd));
});

test("cost comes from tokens at list price and the container's time; time from the turns on the kit's clock", async () => {
	const usage = { inputTokens: 1_000_000, cachedTokens: 0, outputTokens: 100_000, consumedCents: 1300 };
	const f = fakeApi([{ turns: ["completed"], usage, turnMs: 3_600_000 }]);
	const { result } = await run(2, f, [met]);
	assert.equal(result.costUsd, 12.36, "$8.00 + $4.00 for tokens, $0.36 for an hour of the container");
	assert.equal(result.reportedCostUsd, 13, "OpenAI's own spend figure");
	assert.equal(result.activeMs, 3_600_000);
});

test("usage that comes back empty keeps the last figures, with no NaN", async () => {
	const usage = { inputTokens: 1_000_000, cachedTokens: 0, outputTokens: 100_000, consumedCents: 1300 };
	const empty = { inputTokens: 0, cachedTokens: 0, outputTokens: 0, consumedCents: null };
	const f = fakeApi([{ turns: ["completed", "completed"], usage, turnMs: 3_600_000 }], { usageAfterFirst: empty });
	const { result } = await run(2, f, [missed(), met]);
	assert.equal(result.reportedCostUsd, 13);
	assert.equal(result.costUsd, 12.72, "the tokens stay; the container ran two hours");
});

test("token counts that lag OpenAI's spend figure at the end are read again before the stage ends", async () => {
	const usage = { inputTokens: 1_000_000, cachedTokens: 0, outputTokens: 100_000, consumedCents: 1300 };
	const f = fakeApi([{ turns: ["completed"], usage, turnMs: 3_600_000 }], { tokensLagReads: 2 });
	const r = await run(2, f, [met]);
	assert.equal(r.result.costUsd, 12.36, "the tokens read on the third try, and the container's hour, not more");
	assert.equal(r.result.reportedCostUsd, 13);
	assert.equal(r.sleeps.filter((ms) => ms === 60_000).length, 2, "two waits of a minute");
});

test("token counts over half of OpenAI's figure but short of it are read again, as oa-3's group 3 needed", async () => {
	// oa-3's group 3 read $3.07 of OpenAI's $5.35 at the stage's end, more than half, and the kit stopped reading.
	const usage = { inputTokens: 1_000_000, cachedTokens: 0, outputTokens: 100_000, consumedCents: 1300 };
	const lagUsage = { inputTokens: 700_000, outputTokens: 50_000 };
	const f = fakeApi([{ turns: ["completed"], usage, turnMs: 3_600_000 }], { tokensLagReads: 2, lagUsage });
	const r = await run(2, f, [met]);
	assert.equal(r.result.costUsd, 12.36, "the full tokens, read on the third try, and the container's hour");
	assert.equal(r.sleeps.filter((ms) => ms === 60_000).length, 2, "two waits of a minute");
});

test("token counts within a tenth of OpenAI's figure, less the container, are not read again", async () => {
	// Every complete OpenAI stage so far read at 95.6% or more of OpenAI's figure: the rest is not a lag.
	const usage = { inputTokens: 1_000_000, cachedTokens: 0, outputTokens: 100_000, consumedCents: 1320 };
	const f = fakeApi([{ turns: ["completed"], usage, turnMs: 3_600_000 }]);
	const r = await run(2, f, [met]);
	assert.equal(r.result.costUsd, 12.36);
	assert.equal(r.result.reportedCostUsd, 13.2);
	assert.equal(r.sleeps.filter((ms) => ms === 60_000).length, 0, "no wait");
});

test("token counts that never catch up stop the reads after ten, and the stage ends", async () => {
	const usage = { inputTokens: 1_000_000, cachedTokens: 0, outputTokens: 100_000, consumedCents: 1300 };
	const f = fakeApi([{ turns: ["completed"], usage, turnMs: 3_600_000 }], { tokensLagReads: 99 });
	const r = await run(2, f, [met]);
	assert.equal(r.result.stoppedBy, "goal");
	assert.equal(r.sleeps.filter((ms) => ms === 60_000).length, 10);
	assert.equal(r.result.reportedCostUsd, 13);
});

test("a new session with one cent left gets a budget of one cent, not zero", async () => {
	const f = fakeApi([{ turns: ["idle_timeout"], usage: { consumedCents: 19_999 } }, { turns: ["completed"] }]);
	await run(2, f, [missed(), met]);
	assert.equal(f.created[1].budgetCents, 1);
});

test("bars the kit couldn't check are checked again after five minutes, with no restart and no message", async () => {
	const f = fakeApi([{ turns: ["completed"] }]);
	const r = await run(2, f, [unchecked(), met]);
	assert.equal(r.checks(), 2);
	assert.equal(r.errorWaits(), 1);
	assert.equal(r.result.errors, 1);
	assert.equal(r.result.restarts, 0);
	assert.deepEqual(f.sent, []);
	assert.equal(r.result.stoppedBy, "goal");
});

test("bars still unchecked after five waits count as missed", async () => {
	const f = fakeApi([{ turns: ["completed", "completed"] }]);
	const r = await run(2, f, [unchecked(), unchecked(), unchecked(), unchecked(), unchecked(), unchecked(), met]);
	assert.equal(r.checks(), 7);
	assert.equal(r.errorWaits(), 5);
	assert.equal(r.result.restarts, 1);
	assert.equal(r.result.stoppedBy, "goal");
});

test("the cost limit counts the larger of the two figures", async () => {
	const f = fakeApi([{ turns: ["completed", "completed"], usage: { consumedCents: 20_000 } }]);
	const r = await run(2, f, [missed(), met]);
	assert.equal(r.result.stoppedBy, "cost");
	assert.equal(r.checks(), 0);
});

test("every item goes to the log as one JSON line", async () => {
	const f = fakeApi([{ turns: ["completed"] }]);
	const { result } = await run(2, f, [met]);
	const lines = readFileSync(result.log, "utf8").trim().split("\n");
	assert.equal(lines.length, 1);
	assert.equal(JSON.parse(lines[0]).id, "t1-item");
	assert.match(result.log, /run-group-2\.jsonl$/);
});
