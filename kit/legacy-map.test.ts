// Tests for legacy-map.ts and held-sets.ts, the two checks of the kit's move to its own repository (task #179). Run:
// node --test kit/legacy-map.test.ts
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { exec } from "../lib/exec.ts";
import { heldSets } from "./held-sets.ts";
import { legacyMap } from "./legacy-map.ts";

const dirs: string[] = [];
after(() => {
	for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.com", "-c", "core.hooksPath=/dev/null", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

/** A repository on main where three of five commits touch the folder kit/; returns it and the three commits. */
function oldRepo() {
	const repo = mkdtempSync(join(tmpdir(), "legacy-old-"));
	dirs.push(repo);
	git(repo, "init", "-q", "-b", "main");
	const commit = (path: string, text: string) => {
		mkdirSync(dirname(join(repo, path)), { recursive: true });
		writeFileSync(join(repo, path), text);
		git(repo, "add", "-A");
		git(repo, "commit", "-q", "-m", `change ${path}`);
		return git(repo, "rev-parse", "HEAD");
	};
	const touched = [commit("kit/a.ts", "a\n")];
	commit("other.md", "o\n");
	touched.push(commit("kit/b.ts", "b\n"));
	commit("more.md", "m\n");
	touched.push(commit("kit/a.ts", "a2\n"));
	return { repo, touched };
}

/** A repository whose main has one commit per tree, each with the given files at its root. */
function newRepo(trees: Record<string, string>[]) {
	const repo = mkdtempSync(join(tmpdir(), "legacy-new-"));
	dirs.push(repo);
	git(repo, "init", "-q", "-b", "main");
	for (const files of trees) {
		for (const [path, text] of Object.entries(files)) writeFileSync(join(repo, path), text);
		git(repo, "add", "-A");
		git(repo, "commit", "-q", "-m", "split");
	}
	return repo;
}

test("each old commit that touched the folder maps to the split commit with the same tree, oldest first", async () => {
	const old = oldRepo();
	git(old.repo, "subtree", "split", "-q", "--prefix", "kit", "-b", "split");
	const map = await legacyMap({ oldRepo: old.repo, oldRef: "main", newRepo: old.repo, newRef: "split", prefix: "kit" }, exec);
	assert.deepEqual(Object.keys(map), old.touched);
	for (const [from, to] of Object.entries(map)) assert.equal(git(old.repo, "rev-parse", `${to}^{tree}`), git(old.repo, "rev-parse", `${from}:kit`));
});

test("a split commit whose tree differs, or a different number of commits, is refused", async () => {
	const old = oldRepo();
	const changed = newRepo([{ "a.ts": "a\n" }, { "b.ts": "b\n" }, { "a.ts": "not a2\n" }]);
	await assert.rejects(legacyMap({ oldRepo: old.repo, oldRef: "main", newRepo: changed, newRef: "main", prefix: "kit" }, exec), /tree/);
	const short = newRepo([{ "a.ts": "a\n" }, { "b.ts": "b\n" }]);
	await assert.rejects(legacyMap({ oldRepo: old.repo, oldRef: "main", newRepo: short, newRef: "main", prefix: "kit" }, exec), /3 commits .* 2/);
});

test("held-sets lists each kept run once, with its documents' commit and the hidden files held back from it", async () => {
	const rows = [
		{ agent: "plain-claude-code", runId: "cc-11" },
		{ agent: "plain-claude-code", runId: "cc-11" },
		{ agent: "managed-agents", runId: "ma-1" },
	];
	const docs: Record<string, string | null> = { "plain-claude-code/cc-11": "aaaa", "managed-agents/ma-1": null };
	const held = async (commit: string | null) => new Set(commit === null ? ["label.hidden.ts", "b.hidden.ts"] : []);
	assert.deepEqual(await heldSets(rows, (agent, runId) => docs[`${agent}/${runId}`] ?? null, held), {
		"managed-agents/ma-1": { docs: null, held: ["b.hidden.ts", "label.hidden.ts"] },
		"plain-claude-code/cc-11": { docs: "aaaa", held: [] },
	});
});
