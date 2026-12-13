// Tests for pnpm trial:github (task #169): a kept plain run gets its repository in the organization, with main and its
// CI results, and it is safe to run again. An AgentCore run, which never had a repository, gets one the same way, and a
// failed run gets its report and the label failed (task #166).
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { toGitHub } from "./to-github.ts";

/** A runs folder with one plain run, and stand-ins for GitHub that keep what was asked of them. */
function setup(o: { ci?: boolean; repo?: "made" | "there" } = {}) {
	const root = mkdtempSync(join(tmpdir(), "to-github-"));
	mkdirSync(join(root, "plain-claude-code", "cc-11", "remote.git"), { recursive: true });
	mkdirSync(join(root, "agentcore", "ac-1", "remote.git"), { recursive: true });
	if (o.ci) mkdirSync(join(root, "plain-claude-code", "cc-11-ci-results"));
	const calls: string[] = [];
	const deps = {
		root,
		ensure: async (org: string, name: string) => {
			calls.push(`ensure ${org}/${name}`);
			return o.repo ?? "made";
		},
		push: async (remote: string, url: string, token: string) => {
			calls.push(`push ${remote} ${url} ${token}`);
			return "a".repeat(40);
		},
		pushCi: async (folder: { dir: string }, url: string, token: string) => void calls.push(`ci ${folder.dir} ${url} ${token}`),
		report: async (file: string, url: string, token: string) => void calls.push(`report ${file} ${url} ${token}`),
		markFailed: async (org: string, name: string, description: string) => void calls.push(`failed ${org}/${name} ${description}`),
		say: () => {},
	};
	return { root, calls, deps };
}

const KEYS = { token: "tok", org: "org" };

test("trial:github makes a kept plain run's repository, then pushes main and the CI results", async () => {
	const s = setup({ ci: true });
	const out = await toGitHub("plain-claude-code", "cc-11", KEYS, s.deps);
	const url = "https://github.com/org/plain-claude-code-cc-11";
	assert.deepEqual(out, { repoUrl: url, head: "a".repeat(40), made: "made", ci: true });
	const run = join(s.root, "plain-claude-code", "cc-11");
	assert.deepEqual(s.calls, ["ensure org/plain-claude-code-cc-11", `push ${run}/remote.git ${url} tok`, `ci ${run} ${url} tok`]);
});

test("trial:github skips the CI results of a run that has none, and finds a repository made before", async () => {
	const s = setup({ repo: "there" });
	const out = await toGitHub("plain-claude-code", "cc-11", KEYS, s.deps);
	assert.deepEqual([out.made, out.ci], ["there", false]);
	assert.equal(s.calls.filter((c) => c.startsWith("ci ")).length, 0);
});

test("trial:github refuses a hosted run, a run that isn't there, and a bad run id", async () => {
	const s = setup();
	await assert.rejects(toGitHub("managed-agents", "ma-1", KEYS, s.deps), /managed-agents runs already have their repository/);
	await assert.rejects(toGitHub("openai-agents", "oa-2", KEYS, s.deps), /already have their repository/);
	await assert.rejects(toGitHub("antigravity", "ag-1", KEYS, s.deps), /already have their repository/);
	await assert.rejects(toGitHub("plain-claude-code", "cc-99", KEYS, s.deps), /no run at .*cc-99/);
	await assert.rejects(toGitHub("plain-claude-code", "CC 11", KEYS, s.deps), /run id/);
	assert.deepEqual(s.calls, [], "nothing was asked of GitHub");
});

test("trial:github takes an AgentCore run, which never had a repository: its mirror's main goes to the organization (task #166)", async () => {
	const s = setup();
	const out = await toGitHub("agentcore", "ac-1", KEYS, s.deps);
	const url = "https://github.com/org/agentcore-ac-1";
	assert.equal(out.repoUrl, url);
	assert.deepEqual(s.calls, ["ensure org/agentcore-ac-1", `push ${join(s.root, "agentcore", "ac-1")}/remote.git ${url} tok`]);
});

test("trial:github --failed pushes the report to the branch failure-report and labels the repository failed, after main (task #166)", async () => {
	const s = setup();
	const report = join(s.root, "report.md");
	writeFileSync(report, "# ac-1 failed\n");
	await toGitHub("agentcore", "ac-1", KEYS, s.deps, { report, why: "stopped in group 2 for its cost." });
	const url = "https://github.com/org/agentcore-ac-1";
	assert.deepEqual(s.calls.slice(1), [
		`push ${join(s.root, "agentcore", "ac-1")}/remote.git ${url} tok`,
		`report ${report} ${url} tok`,
		"failed org/agentcore-ac-1 Failed: stopped in group 2 for its cost. The report is FAILURE-REPORT.md on the branch failure-report.",
	]);
});

test("trial:github refuses a failed run with no report, or a reason too long for GitHub's description, before asking GitHub anything (task #166)", async () => {
	const s = setup();
	await assert.rejects(toGitHub("agentcore", "ac-1", KEYS, s.deps, { report: join(s.root, "none.md"), why: "x." }), /no report at .*none\.md/);
	const report = join(s.root, "report.md");
	writeFileSync(report, "# r\n");
	await assert.rejects(toGitHub("agentcore", "ac-1", KEYS, s.deps, { report, why: "x".repeat(300) }), /longer than GitHub's 350 characters/);
	await assert.rejects(toGitHub("agentcore", "ac-1", KEYS, s.deps, { report, why: " " }), /give the reason/);
	assert.deepEqual(s.calls, [], "nothing was asked of GitHub");
});
