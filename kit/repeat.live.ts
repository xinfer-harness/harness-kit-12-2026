// Live tests for repeat.ts, which runs git in a container (Docker on rag-dev). They run only with `pnpm test-live`.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { exec } from "../lib/exec.ts";
import { readDocs } from "./docs-commit.ts";
import { readRepeat, prepareRepeat } from "./repeat.ts";
import { prepareRun, type RunFolder } from "./run-folder.ts";

const GOALS = join(import.meta.dirname, "..", "goals");
const git = async (cwd: string, ...args: string[]) => (await exec("git", ["-c", "core.hooksPath=/dev/null", ...args], { cwd })).stdout.trim();

async function commit(folder: RunFolder, file: string, text: string): Promise<string> {
	writeFileSync(join(folder.repo, file), text);
	await git(folder.repo, "add", "-A");
	await git(folder.repo, "commit", "-q", "-m", `the agent's ${file}`);
	await git(folder.repo, "push", "-q", "origin", "main");
	return git(folder.repo, "rev-parse", "HEAD");
}

/** A base run whose request ended at one commit and whose group 3 went on past it. */
async function base(root: string, runId: string): Promise<{ folder: RunFolder; requestHead: string; groupThreeHead: string }> {
	const folder = await prepareRun("plain-claude-code", runId, 1, { root });
	const requestHead = await commit(folder, "voice.ts", "export const voice = true;\n");
	mkdirSync(join(folder.config, "kit"), { recursive: true });
	writeFileSync(join(folder.config, "kit", "result-request.json"), `${JSON.stringify({ head: requestHead })}\n`);
	const groupThreeHead = await commit(folder, "cluster.ts", "export const copies = 3;\n");
	writeFileSync(join(folder.config, "kit", "result-group-3.json"), `${JSON.stringify({ head: groupThreeHead })}\n`);
	return { folder, requestHead, groupThreeHead };
}

test("a repeat of group 3 starts from the base's request build, with group 3's goal in one kit commit", async () => {
	const root = mkdtempSync(join(tmpdir(), "runs-"));
	const b = await base(root, "t-60");
	const folder = await prepareRepeat({ agent: "plain-claude-code", base: "t-60", runId: "t-60r", stage: 3 }, { root });
	assert.equal(folder.group, 3);
	assert.equal(folder.dir, join(root, "plain-claude-code", "t-60r"));
	assert.equal(await git(folder.repo, "rev-parse", "HEAD~1"), b.requestHead, "the request's build, then the goal");
	assert.equal(await git(folder.repo, "rev-list", "--count", "HEAD"), String(Number(await git(b.folder.repo, "rev-list", "--count", b.requestHead)) + 1));
	assert.notEqual((await exec("git", ["cat-file", "-e", `${b.groupThreeHead}^{commit}`], { cwd: folder.repo })).code, 0, "nothing of the base's group 3");
	assert.ok(!existsSync(join(folder.repo, "cluster.ts")));
	assert.equal(readFileSync(join(folder.repo, "voice.ts"), "utf8"), "export const voice = true;\n");
	assert.deepEqual((await git(folder.repo, "show", "--name-only", "--format=", "HEAD")).split("\n"), ["docs/goal.md"]);
	assert.equal(await git(folder.repo, "log", "-1", "--format=%an"), "run kit");
	assert.equal(readFileSync(join(folder.repo, "docs", "goal.md"), "utf8"), readFileSync(join(GOALS, "group-3.md"), "utf8"));
	assert.equal(await git(folder.repo, "rev-parse", "HEAD"), await git(folder.remote, "rev-parse", "main"));
	assert.equal(await git(folder.repo, "config", "user.name"), "agent");
	assert.equal(await git(folder.repo, "status", "--porcelain"), "");
	assert.equal(await git(folder.remote, "config", "receive.denyNonFastForwards"), "true");
	assert.equal(readDocs(folder), readDocs(b.folder), "the base's documents");
	assert.ok(existsSync(join(folder.dir, "config", "settings.json")), "the run's own Claude Code config");
	assert.ok(!existsSync(join(folder.config, "kit", "result-request.json")), "no result of a stage this run didn't build");
	assert.deepEqual(readRepeat(folder), { base: { agent: "plain-claude-code", runId: "t-60", stage: "request", head: b.requestHead }, stage: 3, startCommit: await git(folder.repo, "rev-parse", "HEAD"), preparedAt: readRepeat(folder)?.preparedAt });
	await assert.rejects(prepareRepeat({ agent: "plain-claude-code", base: "t-60", runId: "t-60r", stage: 3 }, { root }), /already exists/);
});

test("a repeat of group 2 starts from group 1's build, with group 2's goal", async () => {
	const root = mkdtempSync(join(tmpdir(), "runs-"));
	const folder0 = await prepareRun("plain-claude-code", "t-61", 1, { root });
	const groupOneHead = await commit(folder0, "rules.ts", "export const rules = true;\n");
	mkdirSync(join(folder0.config, "kit"), { recursive: true });
	writeFileSync(join(folder0.config, "kit", "result-group-1.json"), `${JSON.stringify({ head: groupOneHead })}\n`);
	const folder = await prepareRepeat({ agent: "plain-claude-code", base: "t-61", runId: "t-61r", stage: 2 }, { root });
	assert.equal(await git(folder.repo, "rev-parse", "HEAD~1"), groupOneHead);
	assert.deepEqual((await git(folder.repo, "show", "--name-only", "--format=", "HEAD")).split("\n"), ["docs/goal.md"]);
	assert.equal(readFileSync(join(folder.repo, "docs", "goal.md"), "utf8"), readFileSync(join(GOALS, "group-2.md"), "utf8"));
});
