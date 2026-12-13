// Live test for run.ts's bars check (Docker on rag-dev): it clones what the agent pushed in the git box, checks the
// bars in a scoring container, keeps the result where the agent can't read it, and removes its clone.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { prepareRun } from "./run-folder.ts";
import { barsCopy, barsOnRemote, remoteHead } from "./run.ts";

test("a pushed tree with no package.json misses the bars, and the clone goes", async () => {
	const root = join(mkdtempSync(join(tmpdir(), "trial-")), "harness-runs");
	mkdirSync(root);
	const folder = await prepareRun("plain-claude-code", "t-8", 1, { root });
	const bars = await barsOnRemote(folder, 1);
	assert.equal(bars.met, false);
	assert.match(bars.misses[0], /^the build failed: .*no package\.json/);
	assert.ok(!existsSync(barsCopy(folder)));
	const saved = JSON.parse(readFileSync(join(folder.config, "kit", "bars-group-1-1.json"), "utf8"));
	assert.deepEqual(saved, bars);
	assert.equal(bars.head, await remoteHead(folder), "the check records the commit it ran on (task #182)");
});
