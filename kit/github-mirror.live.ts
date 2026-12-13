// Live tests for github-mirror.ts: git in the networked box, against local bare repositories through file:// URLs, so
// no token and no GitHub. They run only with `pnpm trial:test-live`.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { exec } from "../lib/exec.ts";
import { ciDir } from "./ci.ts";
import { fetchMain, headOf, pushCiResults, pushFromRemote, pushMain, pushReport } from "./github-mirror.ts";

const git = async (cwd: string, ...args: string[]) => {
	const r = await exec("git", ["-c", "core.hooksPath=/dev/null", "-c", "user.name=t", "-c", "user.email=t@localhost", ...args], { cwd });
	assert.equal(r.code, 0, r.stderr);
	return r.stdout.trim();
};

/** A bare "GitHub" repository with one commit on main, a working clone that pushes to it, and an empty mirror. */
async function setup() {
	const root = mkdtempSync(join(tmpdir(), "mirror-"));
	const hub = join(root, "hub.git");
	const work = join(root, "work");
	const mirror = join(root, "remote.git");
	await git(root, "init", "-q", "--bare", "-b", "main", hub);
	await git(root, "init", "-q", "--bare", "-b", "main", mirror);
	await git(root, "init", "-q", "-b", "main", work);
	writeFileSync(join(work, "a.txt"), "one\n");
	await git(work, "add", "a.txt");
	await git(work, "commit", "-q", "-m", "one");
	await git(work, "push", "-q", hub, "main");
	return { root, hub, work, mirror, url: `file://${hub}` };
}

test("fetchMain keeps every head it saw, even after a force-push", async () => {
	const s = await setup();
	const said: string[] = [];
	const say = (text: string) => said.push(text);
	const first = await fetchMain(s.mirror, s.url, "", say);
	assert.equal(first, await git(s.work, "rev-parse", "HEAD"));
	writeFileSync(join(s.work, "b.txt"), "b\n");
	await git(s.work, "add", "b.txt");
	await git(s.work, "commit", "-q", "-m", "on top");
	await git(s.work, "push", "-q", s.hub, "main");
	const onTop = (await fetchMain(s.mirror, s.url, "", say)) ?? "";
	assert.equal(onTop, await git(s.work, "rev-parse", "HEAD"));
	assert.deepEqual(said, [], "a push on top isn't a force-push");
	writeFileSync(join(s.work, "a.txt"), "two\n");
	await git(s.work, "commit", "-q", "--amend", "-am", "rewritten");
	await git(s.work, "push", "-q", "--force", s.hub, "main");
	const second = await fetchMain(s.mirror, s.url, "", say);
	assert.notEqual(second, onTop);
	assert.equal(said.length, 1);
	assert.match(said[0], new RegExp(`force-pushed.*${onTop.slice(0, 8)}`));
	assert.equal(await git(s.mirror, "rev-parse", "main"), second);
	assert.equal(await git(s.mirror, "rev-parse", `refs/kit/seen/${first}`), first, "the old head stays kept");
});

test("fetchMain returns null when main is gone", async () => {
	const s = await setup();
	await fetchMain(s.mirror, s.url, "");
	await git(s.hub, "update-ref", "-d", "refs/heads/main");
	assert.equal(await fetchMain(s.mirror, s.url, ""), null);
});

test("pushMain puts the mirror's main on the run's repository", async () => {
	const s = await setup();
	await fetchMain(s.mirror, s.url, "");
	const other = join(s.root, "other.git");
	await git(s.root, "init", "-q", "--bare", "-b", "main", other);
	await pushMain(s.mirror, `file://${other}`, "");
	assert.equal(await git(other, "rev-parse", "main"), await git(s.mirror, "rev-parse", "main"));
});

test("pushCiResults puts every result file on the branch ci-results, replacing the last", async () => {
	const s = await setup();
	const folder = { dir: join(s.root, "run") };
	mkdirSync(ciDir(folder), { recursive: true });
	writeFileSync(join(ciDir(folder), "latest.json"), '{"ok":false}\n');
	await pushCiResults(folder, s.url, "");
	writeFileSync(join(ciDir(folder), "latest.json"), '{"ok":true}\n');
	writeFileSync(join(ciDir(folder), `${"a".repeat(40)}.json`), '{"ok":true}\n');
	await pushCiResults(folder, s.url, "");
	assert.deepEqual((await git(s.hub, "ls-tree", "--name-only", "ci-results")).split("\n").sort(), [`${"a".repeat(40)}.json`, "latest.json"]);
	assert.equal(await git(s.hub, "show", "ci-results:latest.json"), '{"ok":true}');
	assert.equal(await git(s.hub, "rev-list", "--count", "ci-results"), "1", "one commit, replaced each time");
	assert.equal(await git(s.hub, "rev-parse", "main"), await git(s.work, "rev-parse", "HEAD"), "main is untouched");
});

test("pushReport puts the report on the branch failure-report as FAILURE-REPORT.md, replacing the last, and leaves main alone (task #166)", async () => {
	const s = await setup();
	const dir = join(s.root, "reports");
	mkdirSync(dir);
	const report = join(dir, "ac-1.md");
	writeFileSync(report, "# first\n");
	await pushReport(report, s.url, "");
	writeFileSync(report, "# second\n");
	await pushReport(report, s.url, "");
	assert.equal(await git(s.hub, "ls-tree", "--name-only", "failure-report"), "FAILURE-REPORT.md");
	assert.equal(await git(s.hub, "show", "failure-report:FAILURE-REPORT.md"), "# second");
	assert.equal(await git(s.hub, "rev-list", "--count", "failure-report"), "1", "one commit, replaced each time");
	assert.equal(await git(s.hub, "rev-parse", "main"), await git(s.work, "rev-parse", "HEAD"), "main is untouched");
});

test("pushFromRemote puts a plain run's main on its repository, and the config the agent can write doesn't reach the push (task #169)", async () => {
	const s = await setup();
	// The plain run's remote.git: the agent can write its config. Here it sends github's address somewhere else.
	mkdirSync(join(s.root, "run"));
	const remote = join(s.root, "run", "remote.git");
	await git(s.root, "clone", "-q", "--bare", s.hub, remote);
	const elsewhere = join(s.root, "elsewhere.git");
	await git(s.root, "init", "-q", "--bare", "-b", "main", elsewhere);
	await git(remote, "config", `url.file://${elsewhere}.insteadOf`, `file://${s.root}/target`);
	writeFileSync(join(remote, "hooks", "pre-push"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
	writeFileSync(join(s.work, "b.txt"), "two\n");
	await git(s.work, "add", "b.txt");
	await git(s.work, "commit", "-q", "-m", "two");
	await git(s.work, "push", "-q", remote, "main");
	const target = join(s.root, "target");
	await git(s.root, "init", "-q", "--bare", "-b", "main", target);
	const head = await pushFromRemote(remote, `file://${target}`, "");
	assert.equal(head, await git(s.work, "rev-parse", "HEAD"));
	assert.equal(await git(target, "rev-parse", "main"), head, "the run's repository has the remote's main");
	assert.equal(await git(target, "rev-list", "--count", "main"), "2", "with its full history");
	assert.equal((await exec("git", ["rev-parse", "-q", "--verify", "main"], { cwd: elsewhere })).code, 1, "nothing went where the agent's config pointed");
	assert.equal(await pushFromRemote(remote, `file://${target}`, ""), head, "pushing again is fine");
});

test("a plain run's remote.git swapped for a link to a repository outside the run folder gives nothing from it (task #169)", async () => {
	const s = await setup();
	// Another repository on the host, outside the run's folder, that the agent would like pushed.
	const outside = join(s.root, "outside.git");
	await git(s.root, "clone", "-q", "--bare", s.hub, outside);
	const run = join(s.root, "run");
	mkdirSync(run);
	symlinkSync(outside, join(run, "remote.git"));
	const target = join(s.root, "target");
	await git(s.root, "init", "-q", "--bare", "-b", "main", target);
	await assert.rejects(pushFromRemote(join(run, "remote.git"), `file://${target}`, ""));
	await assert.rejects(headOf(join(run, "remote.git")));
	assert.equal((await exec("git", ["rev-parse", "-q", "--verify", "main"], { cwd: target })).code, 1, "nothing was pushed");
});

test("headOf reads a plain run's main through its run folder", async () => {
	const s = await setup();
	const run = join(s.root, "run");
	mkdirSync(run);
	await git(s.root, "clone", "-q", "--bare", s.hub, join(run, "remote.git"));
	assert.equal(await headOf(join(run, "remote.git")), await git(s.work, "rev-parse", "HEAD"));
});
