// The kit's way of carrying git into and out of the AgentCore sandbox (plan task 4), against a stand-in sandbox: each
// command runs in `bash -c` on this machine, with the sandbox's root in a temporary folder. It needs Docker, for the
// git box. The repositories here are the test's own, so the test's git runs on the host.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { exec } from "../lib/exec.ts";
import { loadRepo, pullCommits, type RunCommand, writeCiResults } from "./ac-git.ts";
import { ciDir } from "./ci.ts";

let base = "";
let mirror = "";
let root = "";
const calls: string[] = [];
const sandbox: RunCommand = async (command) => {
	calls.push(command);
	const r = await exec("bash", ["-c", command], { timeoutMs: 120_000 });
	return { stdout: r.stdout, stderr: r.stderr, exitCode: r.code };
};
const git = async (cwd: string, ...args: string[]) => {
	const r = await exec("git", ["-c", "user.name=test", "-c", "user.email=test@localhost", "-c", "core.hooksPath=/dev/null", ...args], { cwd, timeoutMs: 120_000 });
	assert.equal(r.code, 0, r.stderr);
	return r.stdout.trim();
};

before(async () => {
	base = realpathSync(mkdtempSync(join(tmpdir(), "ac-git-")));
	mirror = join(base, "remote.git");
	root = join(base, "sandbox");
	mkdirSync(root);
	await git(base, "init", "-q", "--bare", "-b", "main", mirror);
	const work = join(base, "start");
	await git(base, "clone", "-q", mirror, work);
	writeFileSync(join(work, "README.md"), "start\n");
	await git(work, "add", "-A");
	await git(work, "commit", "-q", "-m", "start");
	await git(work, "push", "-q", "origin", "main");
});
after(() => rmSync(base, { recursive: true, force: true }));

test("a loaded repository is the mirror's main, with origin at the bare one", { timeout: 120_000 }, async () => {
	const head = await loadRepo(mirror, sandbox, { root });
	assert.equal(head, await git(mirror, "rev-parse", "refs/heads/main"));
	assert.equal(await git(join(root, "repo"), "rev-parse", "HEAD"), head);
	assert.equal(await git(join(root, "repo"), "remote", "get-url", "origin"), join(root, "remote.git"));
	// The same identity a plain run's repository has (run-folder.ts).
	assert.equal(await git(join(root, "repo"), "config", "--local", "user.name"), "agent");
	assert.equal(await git(join(root, "repo"), "config", "--local", "user.email"), "agent@localhost");
});

test("commits pushed in the sandbox reach the mirror", { timeout: 120_000 }, async () => {
	const repo = join(root, "repo");
	writeFileSync(join(repo, "a.txt"), "a\n");
	await git(repo, "add", "-A");
	await git(repo, "commit", "-q", "-m", "a");
	await git(repo, "push", "-q", "origin", "main");
	const head = await git(repo, "rev-parse", "HEAD");
	assert.equal(await pullCommits(mirror, sandbox, { root }), head);
	assert.equal(await git(mirror, "rev-parse", "refs/heads/main"), head);
	assert.equal(await git(mirror, "rev-parse", `refs/kit/seen/${head}`), head);
});

test("no new commits pull nothing", { timeout: 120_000 }, async () => {
	const before = calls.length;
	const head = await git(mirror, "rev-parse", "refs/heads/main");
	assert.equal(await pullCommits(mirror, sandbox, { root }), head);
	assert.equal(
		calls.slice(before).some((c) => c.includes("bundle create")),
		false,
	);
});

test("pulls an 8 MB bundle in pieces", { timeout: 300_000 }, async () => {
	const repo = join(root, "repo");
	writeFileSync(join(repo, "big.bin"), randomBytes(8 * 1024 * 1024));
	await git(repo, "add", "-A");
	await git(repo, "commit", "-q", "-m", "big");
	await git(repo, "push", "-q", "origin", "main");
	const head = await git(repo, "rev-parse", "HEAD");
	const before = calls.length;
	assert.equal(await pullCommits(mirror, sandbox, { root, pieceBytes: 256 * 1024 }), head);
	assert.ok(calls.slice(before).filter((c) => c.includes("dd if=")).length >= 32);
	assert.equal(await git(mirror, "rev-parse", "refs/heads/main"), head);
});

test("a force-push keeps the old head under refs/kit/seen", { timeout: 120_000 }, async () => {
	const repo = join(root, "repo");
	const old = await git(repo, "rev-parse", "HEAD");
	await git(repo, "reset", "-q", "--hard", "HEAD~1");
	await git(repo, "push", "-q", "-f", "origin", "main");
	const told: string[] = [];
	const head = await pullCommits(mirror, sandbox, { root, say: (t) => told.push(t) });
	assert.equal(head, await git(repo, "rev-parse", "HEAD"));
	assert.equal(await git(mirror, "rev-parse", "refs/heads/main"), head);
	assert.equal(await git(mirror, "rev-parse", `refs/kit/seen/${old}`), old);
	assert.match(told.join("\n"), new RegExp(`force-pushed: ${old.slice(0, 8)}`));
});

test("a sandbox that answers with something other than base64 is refused", { timeout: 120_000 }, async () => {
	const repo = join(root, "repo");
	writeFileSync(join(repo, "b.txt"), "b\n");
	await git(repo, "add", "-A");
	await git(repo, "commit", "-q", "-m", "b");
	await git(repo, "push", "-q", "origin", "main");
	const lying: RunCommand = async (command, t) => (command.includes("dd if=") ? { stdout: "$(touch /tmp/x)", stderr: "", exitCode: 0 } : sandbox(command, t));
	await assert.rejects(pullCommits(mirror, lying, { root }), /base64/);
	const notASha: RunCommand = async (command, t) => (command.includes("rev-parse") ? { stdout: "main; rm -rf /\n", stderr: "", exitCode: 0 } : sandbox(command, t));
	await assert.rejects(pullCommits(mirror, notASha, { root }), /commit id/);
});

test("no main gives null", { timeout: 120_000 }, async () => {
	await git(join(root, "remote.git"), "update-ref", "-d", "refs/heads/main");
	assert.equal(await pullCommits(mirror, sandbox, { root }), null);
});

test("CI results land in the sandbox", { timeout: 120_000 }, async () => {
	const folder = { dir: join(base, "run") };
	mkdirSync(ciDir(folder), { recursive: true });
	const latest = `${JSON.stringify({ commit: "abc1234", ok: true, steps: [], filler: "x".repeat(100_000) })}\n`;
	writeFileSync(join(ciDir(folder), "latest.json"), latest);
	writeFileSync(join(ciDir(folder), "abc1234.json"), latest);
	writeFileSync(join(ciDir(folder), ".half.tmp"), "half");
	await writeCiResults(folder, sandbox, { root });
	assert.equal(readFileSync(join(root, "ci-results", "latest.json"), "utf8"), latest);
	assert.equal(readFileSync(join(root, "ci-results", "abc1234.json"), "utf8"), latest);
	assert.throws(() => readFileSync(join(root, "ci-results", ".half.tmp")));
	// A later result replaces latest.json; a commit's own file isn't sent again.
	const next = `${JSON.stringify({ commit: "def5678", ok: false, steps: [] })}\n`;
	writeFileSync(join(ciDir(folder), "latest.json"), next);
	writeFileSync(join(ciDir(folder), "def5678.json"), next);
	const before = calls.length;
	await writeCiResults(folder, sandbox, { root });
	assert.equal(readFileSync(join(root, "ci-results", "latest.json"), "utf8"), next);
	assert.equal(readFileSync(join(root, "ci-results", "def5678.json"), "utf8"), next);
	assert.equal(
		calls.slice(before).some((c) => c.includes("abc1234.json.part")),
		false,
	);
});
