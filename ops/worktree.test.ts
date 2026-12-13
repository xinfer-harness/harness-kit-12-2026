// Tests for ops/worktree.ts, the kit's pnpm wt:new and pnpm wt:remove (task #179): a real origin and main clone in a
// temporary folder, the install as a stand-in. Run: pnpm test
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdtempSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { newWorktree, removeWorktree } from "./worktree.ts";

const dirs: string[] = [];
after(() => {
	for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.com", "-c", "core.hooksPath=/dev/null", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

function world() {
	const root = mkdtempSync(join(tmpdir(), "kit-wt-"));
	dirs.push(root);
	const origin = join(root, "origin.git");
	git(root, "init", "-q", "--bare", "-b", "main", origin);
	const clone = join(root, "harness-kit");
	git(root, "clone", "-q", origin, clone);
	writeFileSync(join(clone, "a.txt"), "a\n");
	writeFileSync(join(clone, ".gitignore"), ".env\n");
	git(clone, "add", "-A");
	git(clone, "commit", "-q", "-m", "a");
	git(clone, "push", "-q", "origin", "HEAD:main");
	writeFileSync(join(clone, ".env"), "HARNESS_X=not-a-real-value\n");
	return { root, clone, base: join(root, "harness-kit-wt") };
}

test("wt:new makes <name> on wt/<name> from origin/main, links the main clone's .env, installs, and turns the hook on", () => {
	const w = world();
	const installed: string[] = [];
	const path = newWorktree(w.clone, "7-new-provider", w.base, (dir) => installed.push(dir));
	assert.equal(path, join(w.base, "7-new-provider"));
	assert.equal(git(path, "branch", "--show-current"), "wt/7-new-provider");
	assert.equal(git(path, "rev-parse", "HEAD"), git(w.clone, "rev-parse", "origin/main"));
	assert.ok(lstatSync(join(path, ".env")).isSymbolicLink());
	assert.equal(readlinkSync(join(path, ".env")), join(w.clone, ".env"));
	assert.deepEqual(installed, [path]);
	assert.equal(execFileSync("git", ["-C", w.clone, "config", "core.hooksPath"], { encoding: "utf8" }).trim(), ".githooks", "read without the helper's own -c core.hooksPath");
	assert.throws(() => newWorktree(w.clone, "7-new-provider", w.base, () => {}), /already exists/);
	assert.throws(() => newWorktree(w.clone, "Bad Name", w.base, () => {}), /lower-case letters/);
});

test("a failed install removes the new worktree and its branch, so a retry starts clean", () => {
	const w = world();
	assert.throws(() => newWorktree(w.clone, "8-x", w.base, () => {
		throw new Error("ERR_PNPM_NO_LOCKFILE");
	}), /pnpm install failed in the new worktree, so it was removed: ERR_PNPM_NO_LOCKFILE/);
	assert.equal(existsSync(join(w.base, "8-x")), false);
	assert.equal(git(w.clone, "branch", "--list", "wt/8-x"), "");
});

test("wt:remove refuses a branch with commits not on origin/main, and removes a shipped one", () => {
	const w = world();
	const path = newWorktree(w.clone, "9-y", w.base, () => {});
	writeFileSync(join(path, "b.txt"), "b\n");
	git(path, "add", "b.txt");
	git(path, "commit", "-q", "-m", "b");
	assert.throws(() => removeWorktree(w.clone, "9-y", w.base), /1 commits not on origin\/main: ship them with pnpm ship first/);
	git(path, "push", "-q", "origin", "HEAD:main");
	git(w.clone, "fetch", "-q", "origin");
	removeWorktree(w.clone, "9-y", w.base);
	assert.equal(existsSync(path), false);
	assert.equal(git(w.clone, "branch", "--list", "wt/9-y"), "");
});
