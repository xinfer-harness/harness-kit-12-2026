// Tests for change.ts (task #163): which stage of a kept run a change starts from, and what it refuses.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { changeArgs, findBase, runChain } from "./change.ts";
import { folderFor } from "./run-folder.ts";

const HEAD = "a".repeat(40);
const DOCS = "30f579d2af5908535ca159dc107b9d401d6adab1";

/** A run folder with the given finished stages, scored at `scoredHead`, and its documents' commit when given. */
function run(o: { stages: string[]; scoredHead?: string; docs?: string }) {
	const root = mkdtempSync(join(tmpdir(), "runs-"));
	const results = mkdtempSync(join(tmpdir(), "results-"));
	const folder = folderFor("managed-agents", "ma-1", 3, root);
	mkdirSync(join(folder.config, "kit"), { recursive: true });
	for (const stem of o.stages) {
		writeFileSync(join(folder.config, "kit", `result-${stem}.json`), JSON.stringify({ head: HEAD }));
		const resultStem = stem.replace("group-", "group");
		if (o.scoredHead) writeFileSync(join(results, `ma-1-${resultStem}.json`), JSON.stringify({ head: o.scoredHead }));
	}
	if (o.docs) writeFileSync(join(folder.config, "kit", "docs.json"), JSON.stringify({ docsCommit: o.docs }));
	return { root, results };
}

test("a change starts from its base's last stage, group 3 or a change, as scored, with the base's documents' commit", () => {
	const three = run({ stages: ["group-1", "group-2", "request", "group-3"], scoredHead: HEAD, docs: DOCS });
	const base = findBase("managed-agents", "ma-1", three);
	assert.equal(base.stage, 3);
	assert.equal(base.head, HEAD);
	assert.equal(base.docsCommit, DOCS);
	assert.equal(base.agent, "managed-agents");
	assert.equal(base.folder.runId, "ma-1");
	const change = run({ stages: ["change"], scoredHead: HEAD, docs: DOCS });
	assert.equal(findBase("managed-agents", "ma-1", change).stage, "change");
});

test("a base must have finished group 3, not be scored at another commit, and record its documents' commit", () => {
	assert.throws(() => findBase("managed-agents", "ma-1", run({ stages: ["group-1", "group-2", "request"], scoredHead: HEAD, docs: DOCS })), /starts from a group 3 build or a change/);
	// A chain starts the next change while the one before is scored (Sam, 2026-12-12 07:15 UTC).
	assert.equal(findBase("managed-agents", "ma-1", run({ stages: ["change"], docs: DOCS })).head, HEAD, "a base not scored yet");
	assert.throws(() => findBase("managed-agents", "ma-1", run({ stages: ["group-3"], scoredHead: "b".repeat(40), docs: DOCS })), /scored at another commit/);
	assert.throws(() => findBase("managed-agents", "ma-1", run({ stages: ["group-3"], scoredHead: HEAD })), /pnpm trial:docs managed-agents ma-1 <commit>/);
});

test("the commands take an agent, a base and one target, or several for a chain", () => {
	assert.deepEqual(changeArgs(["one", "managed-agents", "ma-1", "3fca7c58"]), { mode: "one", agent: "managed-agents", base: "ma-1", targets: ["3fca7c58"] });
	assert.deepEqual(changeArgs(["chain", "openai-agents", "oa-2", "3fca7c58", "695e5a80"]), { mode: "chain", agent: "openai-agents", base: "oa-2", targets: ["3fca7c58", "695e5a80"] });
	assert.throws(() => changeArgs(["one", "managed-agents", "ma-1", "3fca7c58", "695e5a80"]), /usage: pnpm trial:change/);
	assert.throws(() => changeArgs(["chain", "managed-agents", "ma-1"]), /usage: pnpm trial:changes/);
	assert.throws(() => changeArgs(["one", "codex", "cx-1", "3fca7c58"]), /plain-claude-code, managed-agents or openai-agents/);
});

/** A promise and the function that settles it. */
function gate() {
	let open = () => {};
	let fail = (_: Error) => {};
	const done = new Promise<void>((resolve, reject) => {
		open = resolve;
		fail = reject;
	});
	return { done, open, fail };
}
const tick = () => new Promise((resolve) => setImmediate(resolve));

test("a chain starts the next change when a run meets its goal, and scores the changes one at a time behind the runs", async () => {
	const events: string[] = [];
	const gates: Record<string, ReturnType<typeof gate>> = { "ma-1a": gate(), "ma-1b": gate() };
	const chain = runChain("ma-1", ["t1", "t2"], {
		run: async (base, target) => {
			events.push(`run ${base} ${target}`);
			return { runId: base === "ma-1" ? "ma-1a" : "ma-1b", stoppedBy: "goal" };
		},
		score: async (runId) => {
			events.push(`score ${runId}`);
			await gates[runId].done;
			events.push(`scored ${runId}`);
		},
		say: () => {},
	});
	await tick();
	assert.deepEqual([...events].sort(), ["run ma-1 t1", "run ma-1a t2", "score ma-1a"], "ma-1b runs while ma-1a is scored, and waits its turn to be scored");
	gates["ma-1a"].open();
	await tick();
	assert.deepEqual(events.slice(3), ["scored ma-1a", "score ma-1b"]);
	let finished = false;
	void chain.then(() => (finished = true));
	await tick();
	assert.equal(finished, false, "the chain waits for the last scoring");
	gates["ma-1b"].open();
	assert.deepEqual(await chain, { last: "ma-1b", failures: [], stopped: false });
});

test("a chain scores a change that missed its goal and stops there", async () => {
	const events: string[] = [];
	const result = await runChain("oa-2", ["t1", "t2"], {
		run: async (base) => {
			events.push(`run ${base}`);
			return { runId: "oa-2a", stoppedBy: "time" };
		},
		score: async (runId) => void events.push(`score ${runId}`),
		say: () => {},
	});
	assert.deepEqual(events, ["run oa-2", "score oa-2a"]);
	assert.deepEqual(result, { last: "oa-2", failures: [], stopped: true });
});

test("a failed scoring is reported without stopping the runs, and a failed run still waits for the scorings", async () => {
	const result = await runChain("ma-1", ["t1", "t2"], {
		run: async (base) => ({ runId: base === "ma-1" ? "ma-1a" : "ma-1b", stoppedBy: "goal" }),
		score: async (runId) => {
			if (runId === "ma-1a") throw new Error("score.ts failed: exit 1");
		},
		say: () => {},
	});
	assert.deepEqual(result, { last: "ma-1b", failures: ["ma-1a: score.ts failed: exit 1"], stopped: false });
	const scored: string[] = [];
	const slow = gate();
	const chain = runChain("ma-1", ["t1", "t2"], {
		run: async (base) => {
			if (base !== "ma-1") throw new Error("the run failed");
			return { runId: "ma-1a", stoppedBy: "goal" };
		},
		score: async (runId) => {
			await slow.done;
			scored.push(runId);
		},
		say: () => {},
	});
	let settled = false;
	void chain.catch(() => (settled = true));
	await tick();
	assert.equal(settled, false, "the error waits for the scoring");
	slow.open();
	await assert.rejects(chain, /the run failed/);
	assert.deepEqual(scored, ["ma-1a"]);
});
