// Tests for change-folder.ts (task #163): the run id of a change, the documents' commit a run records, and what
// changed in the product documents between two commits.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { exec } from "../lib/exec.ts";
import { changesNote, docChanges, nextRunId } from "./change-folder.ts";
import { commitOf, docsCommitNow, readDocs, recordDocs } from "./docs-commit.ts";
import { folderFor } from "./run-folder.ts";

const BEFORE = "30f579d2af5908535ca159dc107b9d401d6adab1";
const LOOK = "3fca7c58bf2340c0270a78deaa022b4642794d4f";
const LABEL = "695e5a80bdebed7642e5283396573e0b16a6f2ad";
// The three are ai-native commits from before the kit had a repository of its own; commitOf gives their kit commits
// through legacy-commits.json (task #179).

test("a change's run id is its base's with the next free letter", () => {
	const none = () => false;
	assert.equal(nextRunId("ma-1", none), "ma-1a");
	assert.equal(nextRunId("ma-1a", none), "ma-1b");
	assert.equal(nextRunId("cc-11", none), "cc-11a");
	assert.equal(nextRunId("ma-1", (id) => id === "ma-1a"), "ma-1b");
	assert.equal(nextRunId("oa-2a", (id) => id === "oa-2b" || id === "oa-2c"), "oa-2d");
	assert.throws(() => nextRunId("ma-1z", none), /no letter after z/);
	assert.throws(() => nextRunId("ma-1y", (id) => id === "ma-1z"), /no letter after z/);
	assert.throws(() => nextRunId("trial-x", none), /ends in a digit/);
});

test("docChanges gives the changed product documents and their diff, with paths as the agent's repository has them", async () => {
	const look = await docChanges(BEFORE.slice(0, 8), LOOK.slice(0, 8));
	assert.equal(look.base, await commitOf(BEFORE));
	assert.equal(look.target, await commitOf(LOOK));
	assert.notEqual(look.base, BEFORE, "the kit commit, not the old id");
	assert.deepEqual(look.files, [{ path: "docs/spec.md", status: "M" }]);
	assert.ok(look.diff.startsWith("diff --git a/docs/spec.md b/docs/spec.md\n"), look.diff.slice(0, 80));
	assert.ok(look.diff.includes("+- **R76**"));
	const label = await docChanges(LOOK, LABEL);
	assert.ok(label.diff.includes("BUILD_LABEL"));
	assert.ok(!label.diff.includes("+- **R76**"), "only the second change");
});

test("docChanges refuses a target that isn't later, an unchanged pair and an unknown commit", async () => {
	await assert.rejects(docChanges(LOOK, BEFORE), /isn't later than/);
	await assert.rejects(docChanges(LOOK, LOOK), /no product document changed/);
	await assert.rejects(docChanges("0123456789abcdef0123456789abcdef01234567", LOOK), /not a commit/);
	await assert.rejects(docChanges("--all", LOOK), /not a commit/);
});

test("the change note holds the whole diff in a fence longer than any backtick run in it, and names replaced documents", () => {
	const diff = "diff --git a/docs/spec.md b/docs/spec.md\n-old\n+new with ```` four backticks\n";
	const note = changesNote(diff, []);
	assert.ok(note.includes(`\`\`\`\`\`diff\n${diff}\`\`\`\`\`\n`), note);
	assert.ok(!/replaced/.test(note));
	const replaced = changesNote(diff, ["docs/spec.md"]);
	assert.match(replaced, /replaced your own edits to these documents with the new versions: `docs\/spec\.md`/);
	for (const text of [note, replaced]) {
		assert.ok(!/hidden/i.test(text), "the note never mentions the kit's own tests");
		assert.ok(!/[0-9a-f]{8}/.test(text.replace(diff, "")), "the note names no commit of the kit's repository");
	}
});

test("docsCommitNow gives the last commit of the documents, and refuses documents with uncommitted changes", async () => {
	const dir = mkdtempSync(join(tmpdir(), "docs-"));
	const git = async (...args: string[]) => (await exec("git", ["-c", "core.hooksPath=/dev/null", ...args], { cwd: dir })).stdout.trim();
	await git("init", "-q", "-b", "main");
	writeFileSync(join(dir, "spec.md"), "one\n");
	await git("add", "spec.md");
	await git("-c", "user.name=t", "-c", "user.email=t@localhost", "commit", "-q", "-m", "one");
	const sha = await git("rev-parse", "HEAD");
	assert.equal(await docsCommitNow(dir), sha);
	writeFileSync(join(dir, "spec.md"), "two\n");
	await assert.rejects(docsCommitNow(dir), /uncommitted changes/);
	writeFileSync(join(dir, "spec.md"), "one\n");
	writeFileSync(join(dir, "new.md"), "new\n");
	await assert.rejects(docsCommitNow(dir), /uncommitted changes/);
});

test("recordDocs keeps a run's documents' commit once, and refuses to change it", async () => {
	const root = mkdtempSync(join(tmpdir(), "runs-"));
	const folder = folderFor("managed-agents", "ma-9", 3, root);
	assert.equal(readDocs(folder), null);
	const before = await commitOf(BEFORE);
	assert.equal(await recordDocs(folder, BEFORE.slice(0, 8)), before);
	assert.equal(readDocs(folder), before);
	assert.equal(await recordDocs(folder, BEFORE), before, "the same commit again is fine");
	await assert.rejects(recordDocs(folder, LOOK), /already records/);
	// A run from before the move records the old id; the same documents, named either way, are still the same commit.
	const old = folderFor("managed-agents", "ma-7", 3, root);
	mkdirSync(join(old.config, "kit"), { recursive: true });
	writeFileSync(join(old.config, "kit", "docs.json"), JSON.stringify({ docsCommit: BEFORE }));
	assert.equal(await recordDocs(old, BEFORE), before);
	assert.equal(await recordDocs(old, before), before);
	await assert.rejects(recordDocs(old, LOOK), /already records/);
	await assert.rejects(recordDocs(folderFor("managed-agents", "ma-8", 3, root), "nonsense"), /not a commit/);
});
