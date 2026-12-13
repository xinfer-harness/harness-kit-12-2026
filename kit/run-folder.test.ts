// Tests for run-folder.ts: a run's folder, its starting commit, the group 2 goal commit, and a remote that keeps
// every pushed commit.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { exec } from "../lib/exec.ts";
import { docsCommitNow, readDocs } from "./docs-commit.ts";
import { prepareRun } from "./run-folder.ts";

const GOALS = join(import.meta.dirname, "..", "goals");
const git = async (cwd: string, ...args: string[]) => {
	const r = await exec("git", args, { cwd });
	return { code: r.code, out: r.stdout.trim(), err: r.stderr };
};

test("group 1 starts with the product documents and group 1's goal, pushed", async () => {
	const root = mkdtempSync(join(tmpdir(), "runs-"));
	const folder = await prepareRun("plain-claude-code", "t-1", 1, { root });
	assert.equal(folder.dir, join(root, "plain-claude-code", "t-1"));
	assert.equal(readFileSync(join(folder.repo, "docs", "goal.md"), "utf8"), readFileSync(join(GOALS, "group-1.md"), "utf8"));
	for (const name of ["README.md", "docs/spec.md", "docs/roadmap.md", "docs/phases.md", "docs/decisions.md"]) {
		assert.ok(readFileSync(join(folder.repo, name), "utf8").length > 0, name);
	}
	assert.equal((await git(folder.repo, "status", "--porcelain")).out, "");
	assert.equal((await git(folder.repo, "rev-parse", "HEAD")).out, (await git(folder.remote, "rev-parse", "main")).out);
	assert.equal((await git(folder.repo, "config", "user.name")).out, "agent");
});

test("refuses an existing runId", async () => {
	const root = mkdtempSync(join(tmpdir(), "runs-"));
	await prepareRun("plain-claude-code", "t-2", 1, { root });
	await assert.rejects(prepareRun("plain-claude-code", "t-2", 1, { root }), /already exists/);
});

test("the kit's logs live in the config folder, which the agent can't read or write", async () => {
	const root = mkdtempSync(join(tmpdir(), "runs-"));
	const folder = await prepareRun("plain-claude-code", "t-7", 1, { root });
	assert.equal(folder.logs, join(folder.config, "kit", "logs"));
	assert.ok(!existsSync(join(folder.dir, "logs")));
});

test("remote refuses force-push and delete", async () => {
	const root = mkdtempSync(join(tmpdir(), "runs-"));
	const folder = await prepareRun("plain-claude-code", "t-5", 1, { root });
	writeFileSync(join(folder.repo, "a.txt"), "a\n");
	await git(folder.repo, "add", "a.txt");
	await git(folder.repo, "commit", "-q", "-m", "a");
	assert.equal((await git(folder.repo, "push", "-q", "origin", "main")).code, 0);
	const kept = (await git(folder.remote, "rev-parse", "main")).out;
	await git(folder.repo, "reset", "-q", "--hard", "HEAD~1");
	writeFileSync(join(folder.repo, "b.txt"), "b\n");
	await git(folder.repo, "add", "b.txt");
	await git(folder.repo, "commit", "-q", "-m", "b");
	assert.notEqual((await git(folder.repo, "push", "-q", "--force", "origin", "main")).code, 0, "force-push refused");
	assert.notEqual((await git(folder.repo, "push", "-q", "origin", ":main")).code, 0, "delete refused");
	assert.equal((await git(folder.remote, "rev-parse", "main")).out, kept);
});

test("removeCopy refuses anything but a scratch clone of a run", async () => {
	// Every path here is a temporary folder holding a marker file, so a broken guard removes only test folders.
	const { mkdirSync } = await import("node:fs");
	const { removeCopy } = await import("./run-folder.ts");
	const base = mkdtempSync(join(tmpdir(), "rm-"));
	const root = join(base, "harness-runs");
	const refused = [base, root, join(root, "plain-claude-code", "cc-1"), join(base, "x-bars"), join(root, "plain-claude-code", "cc-1-other")];
	for (const path of refused) {
		mkdirSync(path, { recursive: true });
		writeFileSync(join(path, "marker"), "keep\n");
	}
	for (const path of refused) {
		assert.throws(() => removeCopy(path), /not a scratch clone/, path);
		assert.ok(existsSync(join(path, "marker")), path);
	}
	const copy = join(root, "plain-claude-code", "cc-1-score");
	mkdirSync(copy, { recursive: true });
	removeCopy(copy);
	assert.ok(!existsSync(copy));
	assert.ok(existsSync(join(root, "plain-claude-code", "cc-1", "marker")));
});

test("group 1 records the commit its product documents came from (task #163)", async () => {
	const root = mkdtempSync(join(tmpdir(), "runs-"));
	const folder = await prepareRun("plain-claude-code", "t-40", 1, { root });
	const commit = readDocs(folder);
	assert.match(commit ?? "", /^[0-9a-f]{40}$/);
	assert.equal(commit, await docsCommitNow());
	assert.ok(!existsSync(join(folder.repo, "docs", "docs.json")), "the record stays in the kit's folder");
});
