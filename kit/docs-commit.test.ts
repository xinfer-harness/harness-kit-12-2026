// Tests for docs-commit.ts's commitOf: a recorded commit id, from this repository or from before the kit's move to it
// (task #179). Run: node --test kit/docs-commit.test.ts
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { commitOf } from "./docs-commit.ts";

const repo = mkdtempSync(join(tmpdir(), "docs-commit-"));
after(() => rmSync(repo, { recursive: true, force: true }));
const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.com", ...args], { cwd: repo, encoding: "utf8" }).trim();
git("init", "-q", "-b", "main");
writeFileSync(join(repo, "a.md"), "a\n");
git("add", "-A");
git("commit", "-q", "-m", "a");
const kit = git("rev-parse", "HEAD");
const OLD = "30f579d2af5908535ca159dc107b9d401d6adab1";
const OTHER = "3fca7c58bf2340c0270a78deaa022b4642794d4f";
const map = { [OLD]: kit, [OTHER]: "0123456789abcdef0123456789abcdef01234567" };

test("a recorded id from before the move names its kit commit, in full or by its first 8 characters", async () => {
	assert.equal(await commitOf(OLD, repo, map), kit);
	assert.equal(await commitOf(OLD.slice(0, 8), repo, map), kit);
});

test("an id of this repository names itself, and the map doesn't change it", async () => {
	assert.equal(await commitOf(kit, repo, map), kit);
	assert.equal(await commitOf(kit.slice(0, 10), repo, map), kit);
});

test("an unknown id, or a mapped id whose kit commit is missing, is an error that names the id", async () => {
	await assert.rejects(commitOf("695e5a80bdebed7642e5283396573e0b16a6f2ad", repo, map), /695e5a80bdebed7642e5283396573e0b16a6f2ad: not a commit of this repository, nor one from before the move/);
	await assert.rejects(commitOf(OTHER, repo, map), new RegExp(`${OTHER}: not a commit`));
	await assert.rejects(commitOf("not-hex", repo, map), /not-hex: not a commit/);
});

test("a short id that starts both an old id and a different kit commit is refused as ambiguous", async () => {
	const prefix = kit.slice(0, 6);
	const oldLookalike = `${prefix}${"0".repeat(34)}` === kit ? `${prefix}${"1".repeat(34)}` : `${prefix}${"0".repeat(34)}`;
	git("commit", "-q", "--allow-empty", "-m", "b");
	const other = git("rev-parse", "HEAD");
	assert.equal(await commitOf(other, repo, {}), other, "a second kit commit");
	await assert.rejects(commitOf(prefix, repo, { [oldLookalike]: other }), new RegExp(`${prefix}: names a commit from before the move and a commit of this repository`));
	// The same prefix is fine when the old id maps to that very kit commit, and the full old id is never ambiguous.
	assert.equal(await commitOf(prefix, repo, { [oldLookalike]: kit }), kit);
	assert.equal(await commitOf(OLD, repo, map), kit);
});
