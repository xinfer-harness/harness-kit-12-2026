// Live tests for change-folder.ts's prepareChange (task #163), which runs git in the kit's git box (Docker on rag-dev).
// They run only with `pnpm trial:test-live`.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { exec } from "../lib/exec.ts";
import { docChanges, prepareChange, readChange } from "./change-folder.ts";
import { commitOf, readDocs } from "./docs-commit.ts";
import { prepareRun, type RunFolder } from "./run-folder.ts";

const TRIAL = join(import.meta.dirname, "..");
const REPO = TRIAL;
const BEFORE = "30f579d2af5908535ca159dc107b9d401d6adab1";
const LOOK = "3fca7c58bf2340c0270a78deaa022b4642794d4f";
// Both are ai-native commits from before the kit had a repository of its own; a base run from then records BEFORE, and
// commitOf gives their kit commits (task #179).
const git = async (cwd: string, ...args: string[]) => (await exec("git", ["-c", "core.hooksPath=/dev/null", ...args], { cwd })).stdout.trim();
const specAt = async (commit: string) => (await exec("git", ["show", `${await commitOf(commit)}:product/docs/spec.md`], { cwd: REPO })).stdout;

/** A finished base run in a temporary root: group 1's start, then the agent's own commit, pushed. With `specAt`, the
 * agent's spec is the one of that commit, as if it had been built from it. */
async function base(root: string, runId: string, spec?: string): Promise<{ folder: RunFolder; head: string; count: number }> {
	const folder = await prepareRun("plain-claude-code", runId, 1, { root });
	writeFileSync(join(folder.repo, "server.ts"), "export const built = true;\n");
	if (spec !== undefined) writeFileSync(join(folder.repo, "docs", "spec.md"), spec);
	await git(folder.repo, "add", "-A");
	await git(folder.repo, "commit", "-q", "-m", "the agent's work");
	await git(folder.repo, "push", "-q", "origin", "main");
	return { folder, head: await git(folder.repo, "rev-parse", "HEAD"), count: Number(await git(folder.repo, "rev-list", "--count", "HEAD")) };
}

test("a change starts from the base's code and history, with the new documents, the change note and the goal in one kit commit", async () => {
	const root = mkdtempSync(join(tmpdir(), "runs-"));
	const b = await base(root, "t-30", await specAt(BEFORE));
	const changes = await docChanges(BEFORE, LOOK);
	const folder = await prepareChange({ agent: "plain-claude-code", runId: "t-30a", base: { agent: "plain-claude-code", folder: b.folder, head: b.head, docsCommit: BEFORE, stage: 3 }, changes }, { root });
	assert.equal(folder.group, "change");
	assert.equal(folder.dir, join(root, "plain-claude-code", "t-30a"));
	assert.equal(Number(await git(folder.repo, "rev-list", "--count", "HEAD")), b.count + 1, "the base's history and one commit");
	assert.equal(await git(folder.repo, "rev-parse", "HEAD~1"), b.head);
	assert.deepEqual((await git(folder.repo, "show", "--name-only", "--format=", "HEAD")).split("\n").sort(), ["docs/changes.md", "docs/goal.md", "docs/spec.md"]);
	assert.equal(await git(folder.repo, "log", "-1", "--format=%an"), "run kit");
	assert.equal(readFileSync(join(folder.repo, "docs", "spec.md"), "utf8"), await specAt(LOOK));
	assert.equal(readFileSync(join(folder.repo, "docs", "goal.md"), "utf8"), readFileSync(join(TRIAL, "goals", "change.md"), "utf8"));
	const note = readFileSync(join(folder.repo, "docs", "changes.md"), "utf8");
	assert.ok(note.includes(changes.diff), "the whole diff");
	assert.ok(!/replaced/.test(note), "the agent hadn't edited the spec");
	assert.equal(readFileSync(join(folder.repo, "server.ts"), "utf8"), "export const built = true;\n", "the agent's code is there");
	assert.equal(await git(folder.repo, "rev-parse", "HEAD"), await git(folder.remote, "rev-parse", "main"));
	assert.equal(await git(folder.repo, "config", "user.name"), "agent");
	assert.equal(await git(folder.repo, "status", "--porcelain"), "");
	assert.equal(readDocs(folder), await commitOf(LOOK));
	const record = readChange(folder);
	assert.deepEqual(record.base, { agent: "plain-claude-code", runId: "t-30", stage: 3, head: b.head, docsCommit: BEFORE });
	assert.equal(record.target, await commitOf(LOOK));
	assert.equal(record.startCommit, await git(folder.repo, "rev-parse", "HEAD"));
	assert.deepEqual(record.files, [{ path: "docs/spec.md", status: "M" }]);
	assert.deepEqual(record.replaced, []);
	await assert.rejects(prepareChange({ agent: "plain-claude-code", runId: "t-30a", base: { agent: "plain-claude-code", folder: b.folder, head: b.head, docsCommit: BEFORE, stage: 3 }, changes }, { root }), /already exists/);
});

test("a changed document the agent had edited is replaced, and the change note says so", async () => {
	const root = mkdtempSync(join(tmpdir(), "runs-"));
	const b = await base(root, "t-31", `${await specAt(BEFORE)}\nThe agent's own note.\n`);
	const folder = await prepareChange({ agent: "plain-claude-code", runId: "t-31a", base: { agent: "plain-claude-code", folder: b.folder, head: b.head, docsCommit: BEFORE, stage: 3 }, changes: await docChanges(BEFORE, LOOK) }, { root });
	assert.equal(readFileSync(join(folder.repo, "docs", "spec.md"), "utf8"), await specAt(LOOK));
	assert.match(readFileSync(join(folder.repo, "docs", "changes.md"), "utf8"), /replaced your own edits to these documents with the new versions: `docs\/spec\.md`/);
	assert.deepEqual(readChange(folder).replaced, ["docs/spec.md"]);
});
