// Tests for chain.ts (task #182): when a run's stages and scorings start, with stand-ins that end when the test says.
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chainArgs, doneLine, HOSTED, kitScript, runStages, type StageDeps } from "./chain.ts";
import type { Group } from "./group.ts";

function gate() {
	let open: (code: number) => void = () => {};
	const done = new Promise<number>((resolve) => (open = resolve));
	return { done, open };
}
const tick = () => new Promise((resolve) => setImmediate(resolve));

/** Stand-ins for the stages and scorings: each records its start, waits for its gate when it has one, and records its
 * end with the gate's exit code, or 0. */
function standIns(gates: Partial<Record<string, ReturnType<typeof gate>>> = {}) {
	const events: string[] = [];
	const step = (kind: "run" | "score") => async (stage: Group) => {
		events.push(`${kind} ${stage}`);
		const code = (await gates[`${kind} ${stage}`]?.done) ?? 0;
		events.push(`${kind} ${stage} ended ${code}`);
		return code;
	};
	const deps: StageDeps = { run: step("run"), score: step("score"), say: () => {} };
	return { events, deps };
}

const ALL: Group[] = [1, 2, "request", 3];

test("the hosted harnesses are the four that work away from rag-dev", () => {
	assert.deepEqual([...HOSTED].sort(), ["agentcore", "antigravity", "managed-agents", "openai-agents"]);
});

test("a hosted chain scores each stage while the next one runs, one scoring at a time", async () => {
	const gates = { "run 2": gate(), "score 1": gate() };
	const { events, deps } = standIns(gates);
	const chain = runStages(true, ALL, deps);
	await tick();
	assert.deepEqual([...events].sort(), ["run 1", "run 1 ended 0", "run 2", "score 1"], "group 1 is scored while group 2 runs");
	gates["run 2"].open(0);
	await tick();
	assert.ok(events.includes("run request"), "the request starts as soon as group 2 ends");
	assert.ok(!events.includes("score 2"), "group 2's scoring waits for group 1's");
	gates["score 1"].open(0);
	const result = await chain;
	assert.deepEqual(events.filter((e) => e.startsWith("score") && !e.includes("ended")), ["score 1", "score 2", "score request", "score 3"]);
	assert.deepEqual([...result.runs], [[1, 0], [2, 0], ["request", 0], [3, 0]]);
	assert.deepEqual([...result.scores], [[1, 0], [2, 0], ["request", 0], [3, 0]]);
});

test("a plain chain scores its stages after the last one, in order", async () => {
	const { events, deps } = standIns();
	await runStages(false, ALL, deps);
	assert.deepEqual(
		events.filter((e) => !e.includes("ended")),
		["run 1", "run 2", "run request", "run 3", "score 1", "score 2", "score request", "score 3"],
	);
});

test("a failed stage stops the chain, isn't scored, and the scorings already queued still finish", async () => {
	const gates = { "run 2": gate(), "score 1": gate() };
	const { events, deps } = standIns(gates);
	const chain = runStages(true, ALL, deps);
	await tick();
	gates["run 2"].open(1);
	await tick();
	let finished = false;
	void chain.then(() => (finished = true));
	await tick();
	assert.equal(finished, false, "the chain waits for group 1's scoring");
	gates["score 1"].open(0);
	const result = await chain;
	assert.ok(!events.includes("run request") && !events.includes("run 3"), "no stage after the failed one");
	assert.ok(!events.includes("score 2"), "the failed stage isn't scored");
	assert.deepEqual([...result.runs], [[1, 0], [2, 1]]);
	assert.deepEqual([...result.scores], [[1, 0]]);
});

test("a failed or broken scoring doesn't stop the stages, and counts as exit 1", async () => {
	const gates = { "score 1": gate() };
	const { events, deps } = standIns(gates);
	const broken: StageDeps = { ...deps, score: (stage) => (stage === 2 ? Promise.reject(new Error("spawn failed")) : deps.score(stage)) };
	const chain = runStages(true, ALL, broken);
	await tick();
	gates["score 1"].open(1);
	const result = await chain;
	assert.deepEqual(events.filter((e) => e.startsWith("run") && !e.includes("ended")), ["run 1", "run 2", "run request", "run 3"]);
	assert.deepEqual([...result.scores], [[1, 1], [2, 1], ["request", 0], [3, 0]]);
});

test("the chain takes an agent, a run and its stages in order, all four by default", () => {
	assert.deepEqual(chainArgs(["openai-agents", "oa-4"]), { agent: "openai-agents", runId: "oa-4", stages: [1, 2, "request", 3] });
	assert.deepEqual(chainArgs(["openai-agents", "oa-4", "2", "request", "3"]), { agent: "openai-agents", runId: "oa-4", stages: [2, "request", 3] });
	for (const argv of [[], ["openai-agents"], ["openai-agents", "oa-4", "change"], ["openai-agents", "oa-4", "3", "2"], ["openai-agents", "oa-4", "1", "1"], ["openai-agents", "oa-4", "4"]]) {
		assert.throws(() => chainArgs(argv), /usage: pnpm trial:chain <agent> <runId> \[<1\|2\|request\|3> \.\.\.\]/, argv.join(" "));
	}
});

test("the done file says each stage's and scoring's exit code as the scripts did, and skipped for what didn't run", () => {
	const runs = new Map<Group, number>([[1, 0], [2, 1]]);
	const scores = new Map<Group, number>([[1, 0]]);
	assert.equal(doneLine(runs, scores), "group1 0 group2 1 request skipped group3 skipped score1 0 score2 skipped scoreRequest skipped score3 skipped");
});

test("a kit script's output and errors go to its log, and its exit code comes back", async () => {
	const dir = mkdtempSync(join(tmpdir(), "chain-"));
	try {
		writeFileSync(join(dir, "stage.ts"), 'console.log("ran", process.argv.slice(2).join(" ")); console.error("a warning"); process.exit(3);\n');
		const log = join(dir, "oa-9-group-1.log");
		assert.equal(await kitScript("stage.ts", ["openai-agents", "1", "oa-9"], log, dir), 3);
		assert.equal(readFileSync(log, "utf8"), "ran openai-agents 1 oa-9\na warning\n");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
