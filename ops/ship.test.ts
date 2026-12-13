// Tests for ops/ship.ts, the kit's pnpm ship (task #179), and ops/pre-push.ts: real temporary repositories (an origin,
// the main clone and a task worktree), git run for real, pnpm check as a stand-in, the done log in a temporary folder.
// Run: pnpm test
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { exec as realExec } from "../lib/exec.ts";
import type { Exec } from "../lib/types.ts";
import { pushAllowed } from "./pre-push.ts";
import { lastDone, SHIP_ENV, ship } from "./ship.ts";

const dirs: string[] = [];
after(() => {
	for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.com", "-c", "core.hooksPath=/dev/null", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

/** An origin with one commit on main, the main clone on main, and task 5's worktree with one commit. */
function world(opts: { checkFails?: boolean } = {}) {
	const root = mkdtempSync(join(tmpdir(), "kit-ship-"));
	dirs.push(root);
	const origin = join(root, "origin.git");
	git(root, "init", "-q", "--bare", "-b", "main", origin);
	const clone = join(root, "harness-kit");
	git(root, "clone", "-q", origin, clone);
	writeFileSync(join(clone, "a.txt"), "a\n");
	git(clone, "add", "-A");
	git(clone, "commit", "-q", "-m", "a");
	git(clone, "push", "-q", "origin", "HEAD:main");
	const wt = join(root, "harness-kit-wt", "5-move");
	git(clone, "worktree", "add", "-q", "-b", "wt/5-move", wt, "origin/main");
	const commit = (dir: string, path: string, text: string) => {
		writeFileSync(join(dir, path), text);
		git(dir, "add", "-A");
		git(dir, "commit", "-q", "-m", `add ${path}`);
		return git(dir, "rev-parse", "HEAD");
	};
	commit(wt, "b.txt", "the change\n");
	const doneDir = join(root, "done");
	const pass = (n: number, commitId: string, result = "pass") => {
		mkdirSync(doneDir, { recursive: true });
		writeFileSync(join(doneDir, `${n}.jsonl`), `${JSON.stringify({ at: "2026-12-13T05:00:00Z", commit: commitId, result, by: "judge", reasons: [] })}\n`, { flag: "a" });
	};
	const checks: string[] = [];
	const pushes: NodeJS.ProcessEnv[] = [];
	const exec: Exec = async (cmd, args, options) => {
		if (cmd === "pnpm") {
			checks.push(args.join(" "));
			return opts.checkFails ? { code: 1, stdout: "1 failed", stderr: "" } : { code: 0, stdout: "", stderr: "" };
		}
		if (cmd === "git" && args.includes("push")) pushes.push(options?.env ?? {});
		return realExec(cmd, args, options);
	};
	const printed: string[] = [];
	const deps = { exec, cwd: wt, clone, doneDir, log: (line: string) => printed.push(line) };
	return { root, origin, clone, wt, deps, pass, commit, checks, pushes, out: () => printed.join("\n"), head: () => git(wt, "rev-parse", "HEAD"), main: () => git(origin, "rev-parse", "main") };
}

test("with a pass for HEAD it runs pnpm check, pushes HEAD to main without force, and fast-forwards the main clone", async () => {
	const w = world();
	w.pass(5, w.head());
	assert.equal(await ship(w.deps), 0);
	assert.deepEqual(w.checks, ["-s check"]);
	assert.equal(w.main(), w.head());
	assert.equal(w.pushes.length, 1);
	assert.equal(w.pushes[0]?.[SHIP_ENV], "1", "the hook lets ship's own push through");
	assert.equal(git(w.clone, "rev-parse", "HEAD"), w.head(), "the main clone is on the shipped commit");
	assert.match(w.out(), /Shipped task #5: .* is on main/);
});

test("it refuses without a pass, with a pass for another commit or a failed run, and pushes nothing", async () => {
	const w = world();
	const before = w.main();
	assert.equal(await ship(w.deps), 1);
	assert.match(w.out(), /Task #5's last commit, [0-9a-f]{7}, has no passing done check\. Run pnpm done\./);
	w.pass(5, w.head());
	w.commit(w.wt, "c.txt", "more\n");
	assert.equal(await ship(w.deps), 1, "the pass is for the commit before");
	w.pass(5, w.head(), "fail");
	assert.equal(await ship(w.deps), 1, "the last run failed");
	assert.equal(w.main(), before);
	assert.deepEqual(w.checks, []);
});

test("on a branch that isn't a task's, with uncommitted changes, or behind origin/main, it refuses and says what to do", async () => {
	const w = world();
	w.pass(5, w.head());
	assert.equal(await ship({ ...w.deps, cwd: w.clone }), 1, "the main clone, on main");
	assert.match(w.out(), /isn't a task's branch/);
	writeFileSync(join(w.wt, "b.txt"), "changed\n");
	assert.equal(await ship(w.deps), 1);
	assert.match(w.out(), /Commit or remove your changes first/);
	git(w.wt, "checkout", "--", "b.txt");
	w.commit(w.clone, "other.txt", "another task's work\n");
	git(w.clone, "push", "-q", "origin", "HEAD:main");
	assert.equal(await ship(w.deps), 1);
	assert.match(w.out(), /main has moved since this branch left it: run git merge origin\/main, then pnpm done again\. pnpm ship never rebases/);
	assert.deepEqual(w.checks, []);
});

test("a failed pnpm check stops the ship before the push", async () => {
	const w = world({ checkFails: true });
	const before = w.main();
	w.pass(5, w.head());
	assert.equal(await ship(w.deps), 1);
	assert.match(w.out(), /pnpm check failed:[\s\S]*1 failed/);
	assert.equal(w.main(), before);
	assert.equal(w.pushes.length, 0);
});

test("a main clone that isn't on main, or has changes, is left as it is, and ship says so", async () => {
	const w = world();
	w.pass(5, w.head());
	writeFileSync(join(w.clone, "a.txt"), "edited in the main clone\n");
	assert.equal(await ship(w.deps), 0);
	assert.equal(w.main(), w.head(), "the push still happened");
	assert.notEqual(git(w.clone, "rev-parse", "HEAD"), w.head());
	assert.match(w.out(), /The main clone .* was left as it is: it has uncommitted changes\./);
});

test("the done log's last line decides, and a missing or broken log has no pass", () => {
	const root = mkdtempSync(join(tmpdir(), "kit-done-"));
	dirs.push(root);
	assert.equal(lastDone(root, 9), null);
	writeFileSync(join(root, "9.jsonl"), `${JSON.stringify({ commit: "a", result: "pass" })}\n${JSON.stringify({ commit: "b", result: "fail" })}\n`);
	assert.deepEqual(lastDone(root, 9), { commit: "b", result: "fail" });
	writeFileSync(join(root, "9.jsonl"), "not json\n");
	assert.equal(lastDone(root, 9), null);
});

test("the hook refuses a push to main that ship didn't make, and lets other pushes through", () => {
	const line = (ref: string) => `refs/heads/wt/5-move 1111111111111111111111111111111111111111 ${ref} 0000000000000000000000000000000000000000`;
	assert.equal(pushAllowed([line("refs/heads/main")], {}).ok, false);
	assert.match(pushAllowed([line("refs/heads/main")], {}).reason, /Push to main with pnpm ship/);
	assert.equal(pushAllowed([line("refs/heads/main")], { [SHIP_ENV]: "1" }).ok, true);
	assert.equal(pushAllowed([line("refs/heads/wt/5-move")], {}).ok, true);
	assert.equal(pushAllowed([line("refs/harness-runs/plain-claude-code/cc-12")], {}).ok, true);
});

// Task #180: follow() checked neither its fetch nor where the main clone ended up.
test("a main clone whose fetch fails is left as it is, and ship says so", async () => {
	const w = world();
	w.pass(5, w.head());
	const exec: Exec = async (cmd, args, options) =>
		cmd === "git" && args.includes("fetch") && args.includes(w.clone) ? { code: 128, stdout: "", stderr: "fatal: unable to access origin" } : w.deps.exec(cmd, args, options);
	assert.equal(await ship({ ...w.deps, exec }), 0);
	assert.equal(w.main(), w.head(), "the push still happened");
	assert.match(w.out(), /The main clone .* was left as it is: its fetch failed: fatal: unable to access origin\./);
});

test("when main moves on during the ship, the main clone says the commit it is on, which has the shipped one", async () => {
	const w = world();
	w.pass(5, w.head());
	const shipped = w.head();
	const other = join(w.root, "other");
	let moved = "";
	const exec: Exec = async (cmd, args, options) => {
		if (cmd === "git" && args.includes("fetch") && args.includes(w.clone) && !moved) {
			git(w.root, "clone", "-q", w.origin, other);
			moved = w.commit(other, "c.txt", "someone else's ship\n");
			git(other, "push", "-q", "origin", "HEAD:main");
		}
		return w.deps.exec(cmd, args, options);
	};
	assert.equal(await ship({ ...w.deps, exec }), 0);
	assert.equal(git(w.clone, "rev-parse", "HEAD"), moved);
	assert.match(w.out(), new RegExp(`The main clone is on ${moved.slice(0, 7)}, which has ${shipped.slice(0, 7)}\\.`));
});
