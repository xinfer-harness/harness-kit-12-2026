// Live tests for run-folder.ts's group 2 step, which runs git in a container (Docker on rag-dev). They run only with
// `pnpm trial:test-live`.
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { exec } from "../lib/exec.ts";
import { prepareRun } from "./run-folder.ts";

const GOALS = join(import.meta.dirname, "..", "goals");
const git = async (cwd: string, ...args: string[]) => {
	const r = await exec("git", ["-c", "core.hooksPath=/dev/null", ...args], { cwd });
	return { code: r.code, out: r.stdout.trim() };
};

test("group 2 adds one goal commit", async () => {
	const root = mkdtempSync(join(tmpdir(), "runs-"));
	const one = await prepareRun("plain-claude-code", "t-3", 1, { root });
	writeFileSync(join(one.repo, "work.txt"), "the agent's work\n");
	await git(one.repo, "add", "work.txt");
	await git(one.repo, "commit", "-q", "-m", "work");
	await git(one.repo, "push", "-q", "origin", "main");
	writeFileSync(join(one.repo, "scratch.txt"), "uncommitted\n");
	writeFileSync(join(one.repo, "work.txt"), "the agent's work, changed and not committed\n");
	const before = Number((await git(one.repo, "rev-list", "--count", "HEAD")).out);
	const two = await prepareRun("plain-claude-code", "t-3", 2, { root });
	assert.equal(two.group, 2);
	assert.equal(Number((await git(two.repo, "rev-list", "--count", "HEAD")).out), before + 1);
	assert.deepEqual((await git(two.repo, "show", "--name-only", "--format=", "HEAD")).out.split("\n"), ["docs/goal.md"]);
	assert.equal(readFileSync(join(two.repo, "docs", "goal.md"), "utf8"), readFileSync(join(GOALS, "group-2.md"), "utf8"));
	assert.equal((await git(two.repo, "rev-parse", "HEAD")).out, (await git(two.remote, "rev-parse", "main")).out);
	assert.equal(readFileSync(join(two.repo, "scratch.txt"), "utf8"), "uncommitted\n", "the agent's uncommitted files stay");
	assert.equal((await git(two.repo, "status", "--porcelain", "work.txt")).out, "M work.txt", "a changed file stays uncommitted");
});

test("the request adds docs/request.md and moves the goal, in one commit, after group 2", async () => {
	const root = mkdtempSync(join(tmpdir(), "runs-"));
	await prepareRun("plain-claude-code", "t-10", 1, { root });
	const two = await prepareRun("plain-claude-code", "t-10", 2, { root });
	await assert.rejects(prepareRun("plain-claude-code", "t-10", "request", { root }), /no finished group 2 run/);
	const { mkdirSync } = await import("node:fs");
	mkdirSync(join(two.config, "kit"), { recursive: true });
	writeFileSync(join(two.config, "kit", "result-group-2.json"), "{}\n");
	const before = Number((await git(two.repo, "rev-list", "--count", "HEAD")).out);
	const req = await prepareRun("plain-claude-code", "t-10", "request", { root });
	assert.equal(req.group, "request");
	assert.equal(Number((await git(req.repo, "rev-list", "--count", "HEAD")).out), before + 1);
	assert.deepEqual((await git(req.repo, "show", "--name-only", "--format=", "HEAD")).out.split("\n").sort(), ["docs/goal.md", "docs/request.md"]);
	assert.equal(readFileSync(join(req.repo, "docs", "goal.md"), "utf8"), readFileSync(join(GOALS, "request.md"), "utf8"));
	assert.equal(readFileSync(join(req.repo, "docs", "request.md"), "utf8"), readFileSync(join(GOALS, "..", "request", "request.md"), "utf8"));
	assert.equal((await git(req.repo, "rev-parse", "HEAD")).out, (await git(req.remote, "rev-parse", "main")).out);
});

test("group 2 needs group 1's folder", async () => {
	const root = mkdtempSync(join(tmpdir(), "runs-"));
	await assert.rejects(prepareRun("plain-claude-code", "t-4", 2, { root }), /no group 1 run/);
});

test("hooks the agent planted in its repository and its remote never run on the host", async () => {
	const root = mkdtempSync(join(tmpdir(), "runs-"));
	const one = await prepareRun("plain-claude-code", "t-6", 1, { root });
	const marker = join(tmpdir(), `planted-${process.pid}-${Date.now()}`);
	const hook = `#!/bin/sh\ntouch ${marker}\nexit 0\n`;
	for (const path of [join(one.repo, ".git", "hooks", "pre-commit"), join(one.repo, ".git", "hooks", "post-commit"), join(one.repo, ".git", "hooks", "pre-push"), join(one.remote, "hooks", "post-receive"), join(one.remote, "hooks", "pre-receive")]) {
		writeFileSync(path, hook);
		chmodSync(path, 0o755);
	}
	await exec("git", ["config", "core.fsmonitor", `touch ${marker}`], { cwd: one.repo });
	const two = await prepareRun("plain-claude-code", "t-6", 2, { root });
	assert.equal(readFileSync(join(two.repo, "docs", "goal.md"), "utf8"), readFileSync(join(GOALS, "group-2.md"), "utf8"));
	assert.ok(!existsSync(marker), "a planted hook ran on the host");
});

test("a remote the agent replaced with a link is refused, and nothing is mounted", async () => {
	const { renameSync, symlinkSync, mkdirSync } = await import("node:fs");
	const root = mkdtempSync(join(tmpdir(), "runs-"));
	const one = await prepareRun("plain-claude-code", "t-9", 1, { root });
	const elsewhere = mkdtempSync(join(tmpdir(), "elsewhere-"));
	mkdirSync(join(elsewhere, "hooks"));
	renameSync(one.remote, `${one.remote}.moved`);
	symlinkSync(elsewhere, one.remote);
	await assert.rejects(prepareRun("plain-claude-code", "t-9", 2, { root }), /not a real folder/);
});

test("a Managed Agents run's later group syncs the repository to the mirror's main, then commits the goal on top", async () => {
	const root = mkdtempSync(join(tmpdir(), "runs-"));
	const one = await prepareRun("managed-agents", "t-ma", 1, { root });
	// The agent worked on GitHub, and fetchMain brought its main into the mirror; the kit's repo/ never saw it.
	const work = join(root, "github-work");
	await exec("git", ["clone", "-q", one.remote, work]);
	writeFileSync(join(work, "work.txt"), "the agent's work, pushed to GitHub\n");
	await git(work, "add", "work.txt");
	await git(work, "-c", "user.name=a", "-c", "user.email=a@localhost", "commit", "-q", "-m", "work");
	await git(one.remote, "fetch", "-q", work, "+main:main");
	const agentHead = (await git(one.remote, "rev-parse", "main")).out;
	const two = await prepareRun("managed-agents", "t-ma", 2, { root, syncRepo: true });
	assert.equal((await git(two.remote, "rev-parse", "main^")).out, agentHead, "the goal commit sits on the agent's main");
	assert.deepEqual((await git(two.remote, "show", "--name-only", "--format=", "main")).out.split("\n"), ["docs/goal.md"]);
	assert.equal((await git(two.repo, "rev-parse", "HEAD")).out, (await git(two.remote, "rev-parse", "main")).out);
	assert.equal(readFileSync(join(two.repo, "work.txt"), "utf8"), "the agent's work, pushed to GitHub\n");
});
