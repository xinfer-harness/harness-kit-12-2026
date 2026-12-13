import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { type AgApi, type AgEnvironment, AgApiError, type AgInteraction, type AgStatus, type AgUsage, tokenCap } from "./ag-client.ts";
import { SETUP_CAP, SETUP_DONE } from "./ag-env.ts";
import { AG_POLL_MS, RESETUP_GAP, recountCapped, runAntigravity } from "./antigravity.ts";
import { type Bars, missedBars } from "./bars.ts";
import { messages, restartMessage } from "./claude-code.ts";
import type { Group } from "./group.ts";
import { LIMITS, type RunFolder } from "./run-folder.ts";

const met: Bars = { met: true, misses: [], failed: [], outputEnd: [], coverage: 0.9, counts: { unit: 1, integration: 1, e2e: 1 } };
const missed = (): Bars => ({ ...missedBars("coverage 50% is under 80%"), failed: ["rules > a bomb beats a straight"] });
const unchecked = (): Bars => ({ ...missedBars("the kit couldn't fetch main from GitHub"), unchecked: "the kit couldn't fetch main from GitHub" });
const environment: AgEnvironment = { type: "remote", sources: [], network: { allowlist: [{ domain: "*" }] } };
const GOOD = { ok: true, postgres: "postgres (PostgreSQL) 16.11", pnpm: "10.33.0", chromiumDeps: true, user: "root", arch: "x64" };
const SETUP_USAGE: Partial<AgUsage> = { inputTokens: 10_000, outputTokens: 1_000 };

/** One interaction: how it ends ("hang" ends only when cancelled; "deaf" never), its usage, its time on the clock, and
 * API refusals before it is made or while it is read. `gone` makes its environment unknown once it has ended. */
type Plan = {
	end?: Exclude<AgStatus, "in_progress"> | "hang" | "deaf";
	usage?: Partial<AgUsage> | null;
	turnMs?: number;
	steps?: number;
	createError?: { status: number; message: string };
	getErrors?: { status: number; message: string }[];
	token?: string;
	gone?: boolean;
	/** A setup turn that leaves setup-done.json as an earlier setup wrote it. */
	stale?: boolean;
	/** Reads before getErrors: "live" is in_progress with no steps yet, as Google answers until a turn ends; an
	 * object is a refusal; a number moves the fake clock that many ms. */
	reads?: ("live" | number | { status: number; message: string })[];
};

type Create = Parameters<AgApi["create"]>[0];

/** The kit's setup turn: the script, at /opt/kit or kept in /workspace, and the turn's stamp. */
const SETUP_TURN = /^Run `node (\S+setup\.mjs) (\S+)` exactly as written/;
const isSetup = (c: Create) => SETUP_TURN.test(c.input);

/** A fake Gemini API. Agent turns play `plans` in order; setup turns play `setups`, by default
 * a completed turn whose environment holds a good setup-done.json. `done` gives each new environment's file in order. */
function fakeApi(plans: Plan[], o: { setups?: Plan[]; done?: (unknown | null)[]; downloadErrors?: number } = {}) {
	const clock = { ms: 0 };
	const created: Create[] = [];
	const cancels: string[] = [];
	const downloads: string[] = [];
	const gone = new Set<string>();
	const files = new Map<string, unknown | null>();
	let n = 0;
	let envs = 0;
	const state = new Map<string, { plan: Plan; env: string; cancelled: boolean }>();
	const zero: AgUsage = { inputTokens: 0, cachedTokens: 0, outputTokens: 0, thoughtTokens: 0, toolUseTokens: 0, searches: 0 };
	const api: AgApi = {
		async create(c) {
			created.push(c);
			const setup = isSetup(c);
			const plan = setup ? (o.setups?.shift() ?? { end: "completed", usage: SETUP_USAGE }) : (plans.shift() ?? { end: "completed" });
			if (plan.createError) throw new AgApiError(plan.createError.status, plan.createError.message);
			let env: string;
			if (typeof c.environment === "string") {
				if (gone.has(c.environment)) throw new AgApiError(404, `Environment ${c.environment} not found`);
				env = c.environment;
			} else {
				env = `env_${++envs}`;
				const file = o.done && o.done.length > 0 ? o.done.shift() : GOOD;
				files.set(env, file ?? null);
			}
			const before = files.get(env);
			if (setup && !plan.stale && before && typeof before === "object") files.set(env, { ...before, stamp: SETUP_TURN.exec(c.input)?.[2] });
			const id = `int_${++n}`;
			state.set(id, { plan: { ...plan, getErrors: [...(plan.getErrors ?? [])], reads: [...(plan.reads ?? [])] }, env, cancelled: false });
			clock.ms += plan.turnMs ?? 60_000;
			return { id, status: "in_progress", environmentId: env, steps: [], usage: null, rawUsage: null, continuationToken: null, error: null };
		},
		async get(id) {
			const s = state.get(id);
			if (!s) throw new AgApiError(404, `Interaction ${id} not found`);
			for (let next = s.plan.reads?.shift(); next !== undefined; next = s.plan.reads?.shift()) {
				if (typeof next === "number") {
					clock.ms += next;
					continue;
				}
				if (next === "live") return { id, status: "in_progress", environmentId: s.env, steps: [], usage: null, rawUsage: null, continuationToken: null, error: null };
				throw new AgApiError(next.status, next.message);
			}
			const refusal = s.plan.getErrors?.shift();
			if (refusal) throw new AgApiError(refusal.status, refusal.message);
			const end = s.plan.end ?? "completed";
			const status: AgStatus = end === "hang" ? (s.cancelled ? "cancelled" : "in_progress") : end === "deaf" ? "in_progress" : end;
			if (status !== "in_progress" && s.plan.gone) gone.add(s.env);
			const steps = Array.from({ length: s.plan.steps ?? 1 }, (_, i) => ({ type: "function_call", id: `${id}-s${i}`, name: "execute_bash" }));
			const usage = status === "in_progress" || s.plan.usage === null ? null : { ...zero, ...(s.plan.usage ?? {}) };
			return { id, status, environmentId: s.env, steps, usage, rawUsage: null, continuationToken: s.plan.token ?? null, error: status === "failed" ? "internal" : null };
		},
		async cancel(id) {
			cancels.push(id);
			const s = state.get(id);
			if (s) s.cancelled = true;
		},
		async download(env, path) {
			downloads.push(`${env}:${path}`);
			if ((o.downloadErrors ?? 0) > 0) {
				o.downloadErrors = (o.downloadErrors ?? 0) - 1;
				throw new AgApiError(500, "Internal error encountered.");
			}
			const file = files.get(env);
			return file === null || file === undefined ? null : Buffer.from(JSON.stringify(file));
		},
	};
	const agentCreates = () => created.filter((c) => !isSetup(c));
	const setupCreates = () => created.filter(isSetup);
	return { api, clock, created, agentCreates, setupCreates, cancels, downloads };
}

function folderFor(group: Group): RunFolder {
	const dir = mkdtempSync(join(tmpdir(), "ag-run-"));
	return { runId: "ag-t", group, dir, repo: join(dir, "repo"), remote: join(dir, "remote.git"), config: join(dir, "config"), logs: join(dir, "config", "kit", "logs") };
}

const FIVE_MINUTES = 5 * 60_000;
const CANCEL_WAIT = 10 * 60_000;
const tick = () => new Promise<void>((r) => setImmediate(r));

/** Runs a stage against the fake. A poll waits one tick. A sleep without a signal is a wait between errors and passes
 * at once on the clock. Any other sleep is a timer, which waits for its abort unless the test lets the time run out:
 * then the time limit's timer fires at once, and the cancel's 10-minute wait after 50 ticks. */
async function run(group: Group, f: ReturnType<typeof fakeApi>, bars: Bars[], opts: { timeRunsOut?: boolean; runSpentCents?: number; toolUseInInput?: boolean; note?: string | null; barsMs?: number; folder?: RunFolder; cancelWaitFires?: boolean } = {}) {
	const folder = opts.folder ?? folderFor(group);
	const sleeps: number[] = [];
	const timers: AbortSignal[] = [];
	const said: string[] = [];
	let checks = 0;
	const result = await runAntigravity(folder, LIMITS[group], {
		api: f.api,
		environment,
		note: opts.note === undefined ? "the note" : opts.note,
		runSpentCents: opts.runSpentCents ?? 0,
		toolUseInInput: opts.toolUseInInput ?? true,
		clock: { now: () => f.clock.ms },
		sleep: async (ms, signal) => {
			if (ms === AG_POLL_MS) return tick();
			if (!signal) {
				sleeps.push(ms);
				f.clock.ms += ms;
				return;
			}
			timers.push(signal);
			if (opts.timeRunsOut || (opts.cancelWaitFires && ms === CANCEL_WAIT)) {
				for (let i = 0; i < (ms === CANCEL_WAIT ? 50 : 1) && !signal.aborted; i++) await tick();
				if (!signal.aborted) f.clock.ms += ms;
				return;
			}
			return new Promise<void>((r) => (signal.aborted ? r() : signal.addEventListener("abort", () => r(), { once: true })));
		},
		bars: async () => {
			checks++;
			f.clock.ms += opts.barsMs ?? 0;
			return bars.shift() ?? met;
		},
		say: (text) => void said.push(text),
	});
	return { result, folder, sleeps, said, errorWaits: () => sleeps.filter((ms) => ms === FIVE_MINUTES).length, timers, checks: () => checks };
}

test("the setup turn runs first and the stage's first turn passes only the environment id", async () => {
	const f = fakeApi([{ end: "completed" }]);
	const { result } = await run(2, f, [met]);
	assert.equal(f.created.length, 2);
	const [setup, first] = f.created;
	assert.match(setup.input, /^Run `node \/opt\/kit\/setup\.mjs \d+-\d+` exactly as written, and nothing else\./);
	assert.deepEqual(setup.environment, environment);
	assert.equal(setup.previousId, null);
	assert.equal(setup.systemInstruction, null);
	assert.equal(first.input, messages().instruction);
	assert.equal(first.environment, "env_1");
	assert.equal(first.previousId, null);
	assert.equal(first.systemInstruction, "the note");
	assert.deepEqual(f.downloads, [`env_1:${SETUP_DONE}`]);
	assert.deepEqual(result.environmentIds, ["env_1"]);
	assert.deepEqual(result.sessionIds, ["int_2"]);
});

test("a stage given no note sends no systemInstruction, and one given a note sends it, group 1 included", async () => {
	const none = fakeApi([{ end: "completed" }]);
	await run(1, none, [met], { note: null });
	assert.equal(none.agentCreates()[0].systemInstruction, null);
	const one = fakeApi([{ end: "completed" }]);
	await run(1, one, [met], { note: "a group 1 note" });
	assert.equal(one.agentCreates()[0].systemInstruction, "a group 1 note");
});

test("every turn of a stage from group 2 carries the note, since Google applies it to one interaction only", async () => {
	const f = fakeApi([{ end: "completed" }, { end: "completed" }]);
	await run(2, f, [missed(), met]);
	assert.deepEqual(f.agentCreates().map((c) => c.systemInstruction), ["the note", "the note"]);
});

test("a setup turn without a good marker makes a new environment, three tries, then stops with an error", async () => {
	const f = fakeApi([], { done: [null, { ...GOOD, ok: false }, "not the script's JSON"] });
	await assert.rejects(run(2, f, []), /setup failed in 3 new environments/);
	assert.equal(f.setupCreates().length, 3);
	assert.equal(f.agentCreates().length, 0);
	assert.ok(f.setupCreates().every((c) => typeof c.environment === "object"), "each try makes a new environment");
});

test("a setup that works on the second try goes on, its cost apart from the stage's", async () => {
	const f = fakeApi([{ end: "completed", usage: { inputTokens: 1_000_000 } }], { done: [null, GOOD] });
	const { result } = await run(2, f, [met]);
	assert.equal(result.stoppedBy, "goal");
	assert.deepEqual(result.environmentIds, ["env_1", "env_2"]);
	assert.equal(f.agentCreates()[0].environment, "env_2");
	assert.equal(result.costUsd, 3);
	// Each setup turn: 10,000 input tokens (3 cents) and 1,000 output tokens (1.5 cents), rounded up: 5 cents.
	assert.equal(result.setupCostUsd, 0.1);
	assert.equal(result.errors, 1);
});

test("the setup turn's time and cost stay out of the stage's", async () => {
	const f = fakeApi([{ end: "completed", turnMs: 120_000, usage: { inputTokens: 1_000_000 } }], { setups: [{ end: "completed", turnMs: 300_000, usage: SETUP_USAGE }] });
	const { result } = await run(2, f, [met]);
	assert.equal(result.activeMs, 120_000);
	assert.equal(result.setupMs, 300_000);
	assert.equal(result.costUsd, 3);
	assert.equal(result.reportedCostUsd, 3);
	assert.equal(result.setupCostUsd, 0.05);
});

test("stops on the goal when the bars are met after a completed turn", async () => {
	const f = fakeApi([{ end: "completed" }]);
	const { result } = await run(2, f, [met]);
	assert.equal(result.stoppedBy, "goal");
	assert.equal(result.restarts, 0);
	assert.equal(result.errors, 0);
});

test("sends the restart message on missed bars, continuing the conversation", async () => {
	const f = fakeApi([{ end: "completed" }, { end: "completed" }]);
	const first = missed();
	const { result } = await run(2, f, [first, met]);
	const [, second] = f.agentCreates();
	assert.equal(second.input, restartMessage(messages().continueMessage, first));
	assert.equal(second.previousId, "int_2");
	assert.equal(second.environment, "env_1");
	assert.equal(result.restarts, 1);
	assert.equal(result.stoppedBy, "goal");
	assert.equal(result.bars.length, 2);
});

test("stops after three restarts", async () => {
	const f = fakeApi([{}, {}, {}, {}]);
	const { result } = await run(2, f, [missed(), missed(), missed(), missed()]);
	assert.equal(result.stoppedBy, "restarts");
	assert.equal(result.restarts, 3);
	assert.equal(f.agentCreates().length, 4);
});

test("a turn cancelled by someone else is checked like a completed one", async () => {
	const f = fakeApi([{ end: "cancelled" }]);
	const r = await run(2, f, [met]);
	assert.equal(r.result.stoppedBy, "goal");
	assert.equal(r.checks(), 1);
});

test("incomplete under the limit sends the continue message at once", async () => {
	const f = fakeApi([{ end: "incomplete" }, { end: "completed" }]);
	const r = await run(2, f, [met]);
	const [, second] = f.agentCreates();
	assert.equal(second.input, messages().continueMessage);
	assert.equal(second.previousId, "int_2");
	assert.equal(r.result.restarts, 0);
	assert.equal(r.result.errors, 0);
	assert.equal(r.checks(), 1);
	assert.equal(r.errorWaits(), 0);
});

test("incomplete with less than $1 left stops at cost", async () => {
	// The request's $60: 1.97 million output tokens cost $59.55, which leaves 45 cents.
	const f = fakeApi([{ end: "incomplete", usage: { outputTokens: 3_970_000 } }]);
	const r = await run("request", f, []);
	assert.equal(r.result.stoppedBy, "cost");
	assert.equal(r.checks(), 0);
	assert.equal(f.agentCreates().length, 1);
});

test("requires_continuation passes its token back with the continue message", async () => {
	const f = fakeApi([{ end: "requires_continuation", token: "tok-1" }, { end: "completed" }]);
	const r = await run(2, f, [met]);
	const [, second] = f.agentCreates();
	assert.equal(second.input, messages().continueMessage);
	assert.equal(second.continuationToken, "tok-1");
	assert.equal(second.previousId, "int_2");
	assert.equal(r.result.restarts, 0);
	assert.equal(r.result.errors, 0);
});

test("each cap is the lower of what is left of the stage's limit and of the run's", async () => {
	// $2 left of the run's $100; the request's own limit is $60.
	const f = fakeApi([{ end: "completed" }]);
	await run("request", f, [met], { runSpentCents: 9_800 });
	assert.equal(f.setupCreates()[0].maxTotalTokens, Math.min(SETUP_CAP, tokenCap(200)));
	// The setup turn cost 5 cents, so the agent's first turn has 195.
	assert.equal(f.agentCreates()[0].maxTotalTokens, tokenCap(195));
});

test("a stage with less than $1 left of the run stops at cost before any turn", async () => {
	const f = fakeApi([]);
	const r = await run("request", f, [], { runSpentCents: 9_950 });
	assert.equal(r.result.stoppedBy, "cost");
	assert.equal(f.created.length, 0);
});

test("the setup turn's cap is SETUP_CAP when much is left", async () => {
	const f = fakeApi([{ end: "completed" }]);
	await run(2, f, [met]);
	assert.equal(f.setupCreates()[0].maxTotalTokens, SETUP_CAP);
	assert.equal(f.agentCreates()[0].maxTotalTokens, tokenCap(10_000 - 5), "the run's $100 is lower than the stage's $200");
});

test("cancels at the time limit once, waits for the turn to end, and stops on time", async () => {
	const f = fakeApi([{ end: "hang" }]);
	const r = await run(2, f, [], { timeRunsOut: true });
	assert.deepEqual(f.cancels, ["int_2"]);
	assert.equal(r.result.stoppedBy, "time");
	assert.equal(r.checks(), 0);
});

test("a turn that doesn't end within 10 minutes of the cancel is cancelled again, and the kit stops following it", async () => {
	const f = fakeApi([{ end: "deaf" }]);
	const r = await run(2, f, [], { timeRunsOut: true });
	assert.deepEqual(f.cancels, ["int_2", "int_2"]);
	assert.equal(r.result.stoppedBy, "time");
});

test("a turn within the time limit isn't cancelled, and its timer is stopped", async () => {
	const f = fakeApi([{ end: "completed" }]);
	const r = await run(2, f, [met]);
	assert.deepEqual(f.cancels, []);
	assert.ok(r.timers.length > 0 && r.timers.every((t) => t.aborted));
});

test("a failed turn waits five minutes, counts an error and sends the continue message", async () => {
	const f = fakeApi([{ end: "completed" }, { end: "failed" }, { end: "completed" }]);
	const r = await run(2, f, [missed(), met]);
	assert.equal(r.result.errors, 1);
	assert.equal(r.errorWaits(), 1);
	const [, , third] = f.agentCreates();
	assert.equal(third.input, messages().continueMessage);
	assert.equal(third.previousId, "int_2", "a failed turn isn't continued: the conversation goes on from the turn before it");
	assert.equal(r.checks(), 2);
});

test("a failed first turn sends the fixed instruction again, since no conversation has it yet", async () => {
	// Final review, 2026-12-12: the continue message alone left a fresh conversation without the instruction.
	const f = fakeApi([{ end: "failed" }, { end: "completed" }]);
	const r = await run(2, f, [met]);
	assert.equal(r.result.errors, 1);
	const [, second] = f.agentCreates();
	assert.equal(second.input, messages().instruction);
	assert.equal(second.previousId, null);
});

test("after five failed turns in a row, the bars are checked", async () => {
	const f = fakeApi([{ end: "failed" }, { end: "failed" }, { end: "failed" }, { end: "failed" }, { end: "failed" }, { end: "failed" }]);
	const r = await run(2, f, [met]);
	assert.equal(r.errorWaits(), 5);
	assert.equal(r.result.errors, 6);
	assert.equal(r.checks(), 1);
	assert.equal(r.result.stoppedBy, "goal");
});

test("requires_action checks the bars, and a miss starts a new environment with the setup turn", async () => {
	const f = fakeApi([{ end: "requires_action" }, { end: "completed" }]);
	const { result } = await run(2, f, [missed(), met]);
	assert.equal(result.restarts, 1);
	assert.equal(result.errors, 1);
	assert.equal(f.setupCreates().length, 2);
	assert.deepEqual(result.environmentIds, ["env_1", "env_2"]);
	const [, second] = f.agentCreates();
	assert.equal(second.input, messages().instruction);
	assert.equal(second.environment, "env_2");
	assert.equal(second.previousId, null);
	assert.equal(result.stoppedBy, "goal");
});

test("requires_action whose pushed work meets the bars stops on the goal", async () => {
	const f = fakeApi([{ end: "requires_action" }]);
	const { result } = await run(2, f, [met]);
	assert.equal(result.stoppedBy, "goal");
	assert.equal(f.setupCreates().length, 1);
});

test("a 404 on the environment makes a new one, counted as a restart", async () => {
	const f = fakeApi([{ end: "completed", gone: true }, { end: "completed" }]);
	const { result } = await run(2, f, [missed(), met]);
	assert.equal(f.setupCreates().length, 2);
	assert.deepEqual(result.environmentIds, ["env_1", "env_2"]);
	assert.equal(result.restarts, 2, "one for the missed bars, one for the lost environment");
	const last = f.agentCreates().at(-1);
	assert.equal(last?.input, messages().instruction);
	assert.equal(last?.environment, "env_2");
	assert.equal(last?.previousId, null);
	assert.equal(result.stoppedBy, "goal");
});

test("a billing stop ends the stage at once", async () => {
	const f = fakeApi([{ createError: { status: 402, message: "Payment required" } }]);
	const r = run(2, f, []);
	await assert.rejects(r, /^Error: Google billing refused/);
	assert.equal(f.agentCreates().length, 1);
});

test("a spend cap's 429 is a billing stop, with no wait", async () => {
	const f = fakeApi([{ end: "completed", getErrors: [{ status: 429, message: "Monthly spend cap reached for this billing account" }] }]);
	await assert.rejects(run(2, f, []), /Google billing refused.*Production/s);
});

test("a 429 rate limit waits five minutes and reads the turn again", async () => {
	const f = fakeApi([{ end: "completed", getErrors: [{ status: 429, message: "Resource exhausted" }] }]);
	const r = await run(2, f, [met]);
	assert.equal(r.result.stoppedBy, "goal");
	assert.equal(r.result.errors, 1);
	assert.equal(r.errorWaits(), 1);
	assert.equal(f.agentCreates().length, 1, "the same turn is read again, not made again");
});

test("an API error making a turn waits five minutes and makes it again", async () => {
	const f = fakeApi([{ createError: { status: 503, message: "unavailable" } }, { end: "completed" }]);
	const r = await run(2, f, [met]);
	assert.equal(r.result.errors, 1);
	assert.equal(r.errorWaits(), 1);
	const [first, second] = f.agentCreates();
	assert.equal(second.input, first.input);
	assert.equal(r.result.stoppedBy, "goal");
});

test("the sixth API error in a row stops the stage", async () => {
	const refusal = { status: 500, message: "backend error" };
	const f = fakeApi([{ end: "completed", steps: 0, getErrors: [refusal, refusal, refusal, refusal, refusal, refusal] }]);
	const r = run(2, f, []);
	await assert.rejects(r, /backend error/);
});

test("bars the kit couldn't check wait five minutes and are checked again, with no message to the agent", async () => {
	const f = fakeApi([{ end: "completed" }]);
	const r = await run(2, f, [unchecked(), met]);
	assert.equal(r.checks(), 2);
	assert.equal(r.errorWaits(), 1);
	assert.equal(r.result.errors, 1);
	assert.equal(f.agentCreates().length, 1);
	assert.equal(r.result.stoppedBy, "goal");
});

test("bars still unchecked after five waits count as missed", async () => {
	const f = fakeApi([{ end: "completed" }, { end: "completed" }]);
	const r = await run(2, f, [unchecked(), unchecked(), unchecked(), unchecked(), unchecked(), unchecked(), met]);
	assert.equal(r.checks(), 7);
	assert.equal(r.errorWaits(), 5);
	assert.equal(r.result.restarts, 1);
});

test("cost and time come from usage and the clock", async () => {
	const f = fakeApi([
		{ end: "completed", turnMs: 600_000, usage: { inputTokens: 2_000_000, cachedTokens: 1_000_000, outputTokens: 100_000, thoughtTokens: 100_000, searches: 10 } },
		{ end: "completed", turnMs: 300_000, usage: { inputTokens: 1_000_000 } },
	]);
	const { result } = await run(2, f, [missed(), met]);
	// First: 1M fresh input $3 + 1M cached $0.15 + 200k output and thinking $3 + 10 searches $0.14 = $6.29. Second: $3.
	assert.equal(result.costUsd, 9.29);
	assert.equal(result.activeMs, 900_000);
});

test("tool-use tokens are priced as input unless the probe found them in the input count", async () => {
	const plan = (): Plan[] => [{ end: "completed", usage: { inputTokens: 1_000_000, toolUseTokens: 1_000_000 } }];
	assert.equal((await run(2, fakeApi(plan()), [met], { toolUseInInput: false })).result.costUsd, 6);
	assert.equal((await run(2, fakeApi(plan()), [met], { toolUseInInput: true })).result.costUsd, 3);
});

test("missing usage keeps the last figures, with no NaN", async () => {
	const f = fakeApi([{ end: "completed", usage: null }]);
	const { result } = await run(2, f, [met]);
	assert.equal(result.costUsd, 0);
	assert.equal(Number.isNaN(result.costUsd), false);
	assert.equal(Number.isNaN(result.setupCostUsd), false);
});

test("every step goes to the log once, as one JSON line, and setup steps to their own log", async () => {
	const f = fakeApi([{ end: "completed", steps: 3, getErrors: [] }]);
	const { result, folder } = await run(2, f, [met]);
	const lines = readFileSync(result.log, "utf8").trim().split("\n").map((line) => JSON.parse(line));
	assert.deepEqual(lines.map((l) => [l.interaction, l.index, l.step.id]), [["int_2", 0, "int_2-s0"], ["int_2", 1, "int_2-s1"], ["int_2", 2, "int_2-s2"]]);
	assert.ok(readdirSync(folder.logs).includes("setup-group-2.jsonl"));
});

test("a turn read again after an API error logs no step twice", async () => {
	const f = fakeApi([{ end: "hang", steps: 2 }]);
	let reads = 0;
	const get = f.api.get.bind(f.api);
	f.api.get = async (id) => {
		reads++;
		if (id === "int_2" && reads === 3) throw new AgApiError(503, "unavailable");
		if (id === "int_2" && reads === 5) await f.api.cancel(id);
		return get(id);
	};
	const { result } = await run(2, f, [met]);
	const lines = readFileSync(result.log, "utf8").trim().split("\n");
	assert.equal(lines.length, 2);
});

test("each stage attempt writes what it spent, so the run's limit counts a stage that ends in an error", async () => {
	const f = fakeApi([{ end: "completed", usage: { inputTokens: 1_000_000 }, getErrors: [] }, { createError: { status: 402, message: "Payment required" } }]);
	const folder = folderFor(2);
	await assert.rejects(
		runAntigravity(folder, LIMITS[2], {
			api: f.api,
			environment,
			note: null,
			runSpentCents: 0,
			toolUseInInput: true,
			clock: { now: () => f.clock.ms },
			sleep: async (ms, signal) => (ms === AG_POLL_MS ? tick() : signal ? new Promise<void>((r) => signal.addEventListener("abort", () => r(), { once: true })) : undefined),
			bars: async () => missed(),
		}),
		/billing/,
	);
	const kit = join(folder.config, "kit");
	const spends = readdirSync(kit).filter((name) => name.startsWith("spend-group-2-"));
	assert.equal(spends.length, 1);
	const spend = JSON.parse(readFileSync(join(kit, spends[0]), "utf8"));
	assert.equal(spend.costUsd, 3);
	assert.equal(spend.setupCostUsd, 0.05);
});

test("a deaf turn still running when the kit stops following it counts at its token cap", async () => {
	// Second review of #170: a last read that saw the turn running, with no usage, counted it at nothing.
	const f = fakeApi([{ end: "deaf", usage: { inputTokens: 1_000_000 } }]);
	const r = await run(2, f, [], { timeRunsOut: true });
	assert.equal(r.result.stoppedBy, "time");
	const cap = f.agentCreates()[0].maxTotalTokens;
	assert.equal(r.result.costUsd, Math.ceil((cap * 1500) / 1_000_000) / 100);
	assert.equal(r.result.unpriced.length, 1);
});

test("an interaction read keeps the larger figure of each field", async () => {
	const reads: AgInteraction[] = [];
	const f = fakeApi([{ end: "completed", usage: { inputTokens: 1_000_000 } }]);
	const get = f.api.get.bind(f.api);
	let n = 0;
	f.api.get = async (id) => {
		const read = await get(id);
		n++;
		// The agent turn's second read comes back with a smaller input count, as a lagging read could.
		if (id === "int_2" && n > 2 && read.usage) read.usage = { ...read.usage, inputTokens: 10 };
		reads.push(read);
		return read;
	};
	const { result } = await run(2, f, [missed(), met]);
	assert.ok(result.costUsd >= 3);
});

test("a gap of RESETUP_GAP or more before a turn sets the same environment up again from the kept script", async () => {
	// The second probe of 2026-12-12: after 16 idle minutes the sandbox came back from its snapshot with /opt and /tmp empty.
	assert.equal(RESETUP_GAP, 10 * 60_000);
	const f = fakeApi([{ end: "completed" }, { end: "completed" }]);
	const { result, said } = await run(2, f, [missed(), met], { barsMs: RESETUP_GAP });
	const setups = f.setupCreates();
	assert.equal(setups.length, 2);
	assert.match(setups[1].input, /^Run `node \/workspace\/\.git\/kit\/setup\.mjs \d+-\d+` exactly as written/);
	assert.notEqual(SETUP_TURN.exec(setups[1].input)?.[2], SETUP_TURN.exec(setups[0].input)?.[2], "each setup turn has its own stamp");
	assert.equal(setups[1].environment, "env_1");
	assert.equal(setups[1].previousId, null, "the setup isn't part of the agent's conversation");
	assert.equal(setups[1].systemInstruction, null);
	const [first, second] = f.agentCreates();
	assert.equal(second.environment, "env_1");
	assert.equal(second.previousId, "int_2", "the agent's conversation goes on");
	assert.equal(second.input, restartMessage(messages().continueMessage, missed()));
	assert.equal(first.previousId, null);
	assert.deepEqual(result.environmentIds, ["env_1"]);
	assert.equal(result.restarts, 1);
	assert.equal(result.errors, 0);
	assert.equal(f.downloads.length, 2, "the kit reads setup-done.json after each setup");
	assert.ok(said.some((s) => /set up again/.test(s)));
});

test("a gap shorter than RESETUP_GAP needs no second setup", async () => {
	const f = fakeApi([{ end: "completed" }, { end: "completed" }]);
	await run(2, f, [missed(), met], { barsMs: RESETUP_GAP - 60_000 });
	assert.equal(f.setupCreates().length, 1);
});

test("a second setup that leaves an earlier setup's file fails, and three failures restart in a new environment", async () => {
	const stale: Plan = { end: "completed", usage: SETUP_USAGE, stale: true };
	const f = fakeApi([{ end: "completed" }, { end: "completed" }], { setups: [{ end: "completed", usage: SETUP_USAGE }, stale, stale, stale] });
	const { result } = await run(2, f, [missed(), met], { barsMs: RESETUP_GAP });
	const setups = f.setupCreates();
	assert.equal(setups.length, 5);
	assert.deepEqual(
		setups.slice(1, 4).map((c) => c.environment),
		["env_1", "env_1", "env_1"],
	);
	assert.equal(typeof setups[4].environment, "object", "then a new environment with the full setup");
	const [, second] = f.agentCreates();
	assert.equal(second.environment, "env_2");
	assert.equal(second.previousId, null);
	assert.equal(second.input, messages().instruction);
	assert.deepEqual(result.environmentIds, ["env_1", "env_2"]);
	assert.equal(result.restarts, 2, "the missed bars, then the lost environment");
	assert.equal(result.errors, 3);
});

test("five failed first turns and missed bars restart with the instruction and the misses", async () => {
	const f = fakeApi([{ end: "failed" }, { end: "failed" }, { end: "failed" }, { end: "failed" }, { end: "failed" }, { end: "failed" }, { end: "completed" }]);
	await run(2, f, [missed(), met]);
	const creates = f.agentCreates();
	assert.equal(creates.length, 7, "six failed turns, the last of them checked against the bars, then the restart");
	assert.equal(creates[6].input, restartMessage(messages().instruction, missed()));
	assert.equal(creates[6].previousId, null);
});

test("a setup turn's steps don't reset the run of API errors, so a refusal after each re-setup still stops the stage", async () => {
	// Final review, 2026-12-12: a re-setup every 10 minutes reset the count, and the sixth error never came.
	const refused: Plan = { createError: { status: 400, message: "previous_interaction_id refused" } };
	const f = fakeApi([{ end: "completed" }, refused, refused, refused, refused, refused, refused, refused, refused, refused, refused, refused, refused]);
	await assert.rejects(run(2, f, [missed(), met], { barsMs: RESETUP_GAP }), /previous_interaction_id refused/);
	assert.ok(f.setupCreates().length >= 2, "a re-setup ran between the refusals");
	assert.equal(f.agentCreates().length, 7, "the first turn, then six refusals");
});

test("a files API refusal of setup-done.json counts as a failed setup try, with no wait", async () => {
	const f = fakeApi([{ end: "completed" }], { downloadErrors: 1 });
	const r = await run(2, f, [met]);
	assert.equal(f.setupCreates().length, 2);
	assert.deepEqual(r.result.environmentIds, ["env_1", "env_2"]);
	assert.equal(r.result.errors, 1);
	assert.equal(r.errorWaits(), 0);
	assert.ok(r.said.some((s) => /files API refused/.test(s)));
});

test("three refusals of setup-done.json stop the stage like three failed setups", async () => {
	const f = fakeApi([{ end: "completed" }], { downloadErrors: 3 });
	await assert.rejects(run(2, f, [met]), /the setup failed in 3 new environments/);
	assert.equal(f.agentCreates().length, 0);
});

const E500 = { status: 500, message: "Internal error encountered." };

const TWENTY_MINUTES = 20 * 60_000;

test("API errors far apart in one long turn, with good reads between them, don't stop the stage", async () => {
	// Final review of #167, minor 1: successful reads between errors broke no run of errors, so six scattered ones stopped it.
	const gap = ["live", TWENTY_MINUTES, "live"] as const;
	const f = fakeApi([{ end: "completed", reads: [E500, ...gap, E500, ...gap, E500, ...gap, E500, ...gap, E500, ...gap, E500, "live"] }]);
	const r = await run(2, f, [met]);
	assert.equal(r.result.stoppedBy, "goal");
	assert.equal(r.result.errors, 6);
});

test("six API errors in a row with no good read between them still stop the stage", async () => {
	const f = fakeApi([{ end: "completed", reads: ["live", E500, E500, E500, E500, E500, E500] }]);
	await assert.rejects(run(2, f, [met]), /Internal error encountered/);
});

test("the gap before a turn counts from the last read that saw the turn before still running", async () => {
	// Final review of #167, minor 2: errors reading a turn that had ended hid a gap of 15 minutes behind the late read.
	const f = fakeApi([{ end: "completed", reads: ["live", E500, E500, E500] }, { end: "completed" }]);
	await run(2, f, [missed(), met]);
	assert.equal(f.setupCreates().length, 2, "the environment is set up again before the second turn");
	assert.match(f.setupCreates()[1].input, /\.git\/kit\/setup\.mjs/);
});

test("a turn that keeps running gives a gap from its last live read, not from when it started", async () => {
	const f = fakeApi([{ end: "completed", reads: ["live", RESETUP_GAP, "live"] }, { end: "completed" }]);
	await run(2, f, [missed(), met]);
	assert.equal(f.setupCreates().length, 1, "the turn was seen running a moment before it ended");
});

/** The one spend file a stage attempt wrote in folder. */
const spendIn = (folder: RunFolder) => {
	const kit = join(folder.config, "kit");
	const names = readdirSync(kit).filter((name) => name.startsWith("spend-"));
	assert.equal(names.length, 1);
	return JSON.parse(readFileSync(join(kit, names[0]), "utf8"));
};

test("the sixth API error cancels the turn still running and counts what it spent", async () => {
	// Final review of #167, minor 3: the stage ended with the turn running on, its spend not in the spend file.
	const f = fakeApi([{ end: "hang", usage: { inputTokens: 1_000_000 }, reads: ["live", E500, E500, E500, E500, E500, E500] }]);
	const folder = folderFor(2);
	await assert.rejects(run(2, f, [met], { folder }), /Internal error encountered/);
	assert.deepEqual(f.cancels, ["int_2"]);
	assert.equal(spendIn(folder).costUsd, 3);
});

test("a turn left running is read through API errors until it ends, and what it spent counts", async () => {
	// Second review of #170: the first failed read ended the 10-minute wait, and one read of a turn still running
	// counted nothing.
	const f = fakeApi([{ end: "hang", usage: { inputTokens: 1_000_000 }, reads: ["live", E500, E500, E500, E500, E500, E500, E500, "live", "live"] }]);
	const folder = folderFor(2);
	await assert.rejects(run(2, f, [met], { folder }), /Internal error encountered/);
	assert.equal(spendIn(folder).costUsd, 3);
	assert.equal(spendIn(folder).countedAtCap, undefined);
});

test("a turn left running that doesn't end within 10 minutes counts at its cap in the spend file", async () => {
	const f = fakeApi([{ end: "deaf", usage: { inputTokens: 1_000_000 }, reads: ["live", E500, E500, E500, E500, E500, E500] }]);
	const folder = folderFor(2);
	await assert.rejects(run(2, f, [met], { folder, cancelWaitFires: true }), /Internal error encountered/);
	const cap = f.agentCreates()[0].maxTotalTokens;
	const capCents = Math.ceil((cap * 1500) / 1_000_000);
	assert.equal(spendIn(folder).costUsd, capCents / 100);
	assert.deepEqual(spendIn(folder).countedAtCap, { int_2: capCents });
});

test("six API errors within an hour stop the stage, even with good reads between them", async () => {
	// Second review of #170: a good read between errors reset the count, so a flaky API could keep a stage waiting for
	// days of wall time.
	const f = fakeApi([{ end: "completed", reads: ["live", E500, "live", E500, "live", E500, "live", E500, "live", E500, "live", E500, "live"] }]);
	await assert.rejects(run(2, f, [met]), /Internal error encountered/);
});

test("a new environment's setup turn doesn't reset the run of API errors", async () => {
	const two = { createError: E500 };
	const f = fakeApi([two, two, { createError: { status: 404, message: "Environment env_1 not found" } }, two, two, two, two], { setups: [{ end: "completed", usage: SETUP_USAGE }, { end: "completed", usage: SETUP_USAGE, turnMs: 2 * 3_600_000 }] });
	await assert.rejects(run(2, f, [met]), /Internal error encountered/);
});

test("a stage whose time runs out while a turn is read again cancels that turn and counts what it spent", async () => {
	const limit = LIMITS[2].hours * 3_600_000;
	const f = fakeApi([{ end: "hang", turnMs: limit, usage: { inputTokens: 1_000_000 }, reads: [E500] }]);
	const r = await run(2, f, [met]);
	assert.equal(r.result.stoppedBy, "time");
	assert.deepEqual(f.cancels, ["int_2"]);
	assert.equal(r.result.costUsd, 3);
	const spend = readdirSync(join(r.folder.config, "kit")).filter((name) => name.startsWith("spend-"));
	assert.equal(JSON.parse(readFileSync(join(r.folder.config, "kit", spend[0]), "utf8")).costUsd, 3);
});

test("a turn left running whose usage can't be read counts at its cap and is listed as unpriced", async () => {
	const limit = LIMITS[2].hours * 3_600_000;
	// More failed reads than the 10-minute wait has polls, so no read gives the turn's usage.
	const errors = Array.from({ length: 200 }, () => E500);
	const f = fakeApi([{ end: "hang", turnMs: limit, reads: errors }]);
	const r = await run(2, f, [met], { cancelWaitFires: true });
	assert.equal(r.result.stoppedBy, "time");
	const cap = f.agentCreates()[0].maxTotalTokens;
	assert.equal(r.result.costUsd, Math.ceil((cap * 1500) / 1_000_000) / 100);
	assert.equal(r.result.unpriced.length, 1);
	assert.match(r.result.unpriced[0], /int_2/);
	assert.ok(r.said.some((s) => /usage couldn't be read/.test(s)));
});

test("a billing stop while a turn runs cancels the turn and counts what it spent", async () => {
	const f = fakeApi([{ end: "hang", usage: { inputTokens: 1_000_000 }, reads: ["live", { status: 402, message: "Payment required" }] }]);
	const folder = folderFor(2);
	await assert.rejects(run(2, f, [met], { folder }), /Google billing refused/);
	assert.deepEqual(f.cancels, ["int_2"]);
	assert.equal(spendIn(folder).costUsd, 3);
});

test("recountCapped puts a capped turn's real cost in place of its cap once Google gives its usage", async () => {
	const kit = mkdtempSync(join(tmpdir(), "ag-kit-"));
	writeFileSync(join(kit, "spend-group-2-a.json"), `${JSON.stringify({ costUsd: 101.5, setupCostUsd: 0.05, countedAtCap: { int_2: 9_995, int_3: 100 } })}\n`);
	writeFileSync(join(kit, "spend-group-1-a.json"), `${JSON.stringify({ costUsd: 4, setupCostUsd: 0.05 })}\n`);
	const reads: Record<string, AgInteraction> = {
		int_2: { id: "int_2", status: "cancelled", environmentId: "env_1", steps: [], usage: { inputTokens: 1_000_000, cachedTokens: 0, outputTokens: 0, thoughtTokens: 0, toolUseTokens: 0, searches: 0 }, rawUsage: null, continuationToken: null, error: null },
		int_3: { id: "int_3", status: "in_progress", environmentId: "env_1", steps: [], usage: null, rawUsage: null, continuationToken: null, error: null },
	};
	const said = await recountCapped(kit, { get: async (id) => reads[id] }, true);
	const spend = JSON.parse(readFileSync(join(kit, "spend-group-2-a.json"), "utf8"));
	assert.equal(spend.costUsd, 4.55);
	assert.deepEqual(spend.countedAtCap, { int_3: 100 });
	assert.equal(said.length, 1);
	assert.match(said[0], /int_2/);
	assert.deepEqual(JSON.parse(readFileSync(join(kit, "spend-group-1-a.json"), "utf8")), { costUsd: 4, setupCostUsd: 0.05 });
});
