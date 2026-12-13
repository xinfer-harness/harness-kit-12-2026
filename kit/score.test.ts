// Tests for score.ts and show.ts: keeping a run's code as a ref, unpacking it, scoring a build that never started, and
// counting Sam's ticked boxes. A local bare repository stands in for GitHub.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { exec } from "../lib/exec.ts";
import { DidNotStart } from "./container.ts";
import { SCORE_LABEL } from "../hidden/label.ts";
import { agentFacts, setupFacts, testFirstOf, baseScore, HIDDEN_ENV, MAIN_ENV, ownFacts, ownLine, changeReach, checkCount, composeFacts, heldFiles, hiddenFiles, hiddenScore, hiddenVersion, keepRun, lastBars, lostTests, mergeHidden, namedFiles, requestStored, sameDocs, scoreArgs, withFilesRescored, MUTATION_OFF, ownFromBars, storedBase, mutationScore, regressions, scoreOptions, withHidden, withMutation, withTestFirst } from "./score.ts";
import { showRun } from "./show.ts";

const git = async (cwd: string, ...args: string[]) => {
	const r = await exec("git", ["-c", "user.name=t", "-c", "user.email=t@localhost", ...args], { cwd });
	if (r.code !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
	return r.stdout.trim();
};

/** A stand-in for GitHub, a clone of it standing in for ai-native, and a run's copy with two commits. */
async function standIns() {
	const dir = mkdtempSync(join(tmpdir(), "keep-"));
	const origin = join(dir, "origin.git");
	const repo = join(dir, "ai-native");
	const copy = join(dir, "copy");
	await git(dir, "init", "-q", "--bare", "-b", "main", origin);
	await git(dir, "clone", "-q", origin, repo);
	writeFileSync(join(repo, "README.md"), "ai-native\n");
	await git(repo, "add", "README.md");
	await git(repo, "commit", "-q", "-m", "start");
	await git(repo, "push", "-q", "origin", "main");
	mkdirSync(join(copy, "src"), { recursive: true });
	await git(copy, "init", "-q", "-b", "main");
	writeFileSync(join(copy, "src", "index.ts"), "export const x = 1;\n");
	await git(copy, "add", "-A");
	await git(copy, "commit", "-q", "-m", "one");
	writeFileSync(join(copy, "src", "index.ts"), "export const x = 2;\n");
	await git(copy, "commit", "-q", "-am", "two");
	return { dir, origin, repo, copy, head: await git(copy, "rev-parse", "HEAD") };
}

test("keeps the run as refs/harness-runs/<agent>/<runId>, never under refs/heads", async () => {
	const s = await standIns();
	const headsBefore = await git(s.origin, "for-each-ref", "--format=%(refname)", "refs/heads");
	const kept = await keepRun({ repo: s.repo, copy: s.copy, agent: "plain-claude-code", runId: "cc-1" });
	assert.equal(kept, s.head);
	assert.equal(await git(s.origin, "rev-parse", "refs/harness-runs/plain-claude-code/cc-1"), s.head);
	assert.equal(await git(s.origin, "for-each-ref", "--format=%(refname)", "refs/heads"), headsBefore);
	assert.equal(await git(s.repo, "for-each-ref", "--format=%(refname)", "refs/heads"), "refs/heads/main");
});

test("keeping a later group moves the ref forward, and a different history is refused", async () => {
	const s = await standIns();
	await keepRun({ repo: s.repo, copy: s.copy, agent: "plain-claude-code", runId: "cc-1" });
	writeFileSync(join(s.copy, "src", "index.ts"), "export const x = 3;\n");
	await git(s.copy, "commit", "-q", "-am", "three");
	const three = await git(s.copy, "rev-parse", "HEAD");
	assert.equal(await keepRun({ repo: s.repo, copy: s.copy, agent: "plain-claude-code", runId: "cc-1" }), three);
	assert.equal(await git(s.origin, "rev-parse", "refs/harness-runs/plain-claude-code/cc-1"), three);
	await git(s.copy, "reset", "-q", "--hard", "HEAD~2");
	writeFileSync(join(s.copy, "src", "other.ts"), "export const y = 1;\n");
	await git(s.copy, "add", "-A");
	await git(s.copy, "commit", "-q", "-m", "elsewhere");
	await assert.rejects(keepRun({ repo: s.repo, copy: s.copy, agent: "plain-claude-code", runId: "cc-1" }), /refused|rejected|non-fast-forward/);
	assert.equal(await git(s.origin, "rev-parse", "refs/harness-runs/plain-claude-code/cc-1"), three);
});

test("show unpacks a kept run", async () => {
	const s = await standIns();
	await keepRun({ repo: s.repo, copy: s.copy, agent: "plain-claude-code", runId: "cc-1" });
	const fresh = join(s.dir, "fresh");
	await git(s.dir, "clone", "-q", s.origin, fresh);
	const root = join(s.dir, "runs");
	const view = await showRun({ repo: fresh, agent: "plain-claude-code", runId: "cc-1", root });
	assert.equal(view, join(root, "plain-claude-code", "cc-1-view"));
	assert.equal(readFileSync(join(view, "src", "index.ts"), "utf8"), "export const x = 2;\n");
	assert.ok(!existsSync(join(view, ".git")), "a view, not a worktree");
	assert.equal(await git(fresh, "for-each-ref", "--format=%(refname)", "refs/heads"), "refs/heads/main");
});

test("a build that did not start scores every area 0 with the reason", async () => {
	const score = await hiddenScore(
		2,
		async () => {
			throw new DidNotStart("no answer from /health in 120 seconds");
		},
		new Set(["label.hidden.ts"]),
	);
	assert.match(score.reason ?? "", /^did not start: no answer/);
	for (const area of ["rules", "server", "table", "accounts", "ai"] as const) {
		assert.equal(score.areas[area].passed, 0, area);
		assert.ok(score.areas[area].total > 0, area);
	}
	// group 1's 5 table tests and 15 tests of the pages' look (R21's seats, cards left, played cards, countdown and
	// warning, R22's tribute and how long its result stays, R25's phone margins and card gaps, R26 to R29), group 2's 3
	// page tests, 5 sign-in and invitation page tests (R36 to R39), 2 tests of the list of invitations (R44) and the
	// page that reconnects after a restart (R46)
	assert.equal(score.areas.table.total, 31, "group 2 runs group 1's table tests too");
	assert.equal(score.areas.accounts.total, 19, "with R45's test of sign-ups at the same moment, and R37's and R46's of task #138");
	const group1 = await hiddenScore(
		1,
		async () => {
			throw new DidNotStart("no answer");
		},
		new Set(["label.hidden.ts"]),
	);
	assert.equal(score.areas.server.total - group1.areas.server.total, 6, "group 2 adds R46's three server tests, R48's two (the second from task #171) and R49's");
	const withKey = await hiddenScore(
		2,
		async () => {
			throw new DidNotStart("no answer");
		},
		new Set(),
	);
	assert.equal(withKey.areas.table.total, 34, "R75's run key adds three table tests when its documents ask for it (tasks #163 and #168)");
});

/** A stand-in build that answers the mutation score's commands and keeps them. */
function mutationBuild(stryker: { code: number; stderr: string }, report: string | null, pkg: string | null = null, install = { code: 0, stderr: "" }) {
	const calls: string[][] = [];
	const build = {
		baseUrl: null,
		plainUrl: null,
		inside: { baseUrl: null, plainUrl: null },
		network: "n",
		containers: [],
		async run(cmd: string[]) {
			calls.push(cmd);
			if (cmd[0] === "npm" && cmd[1] === "install") return { code: install.code, stdout: "", stderr: install.stderr };
			if (cmd[0] === "npx" || cmd[0].endsWith("/.bin/stryker")) return { code: stryker.code, stdout: "", stderr: stryker.stderr };
			if (cmd[0] === "cat" && cmd[1] === "package.json") return pkg === null ? { code: 1, stdout: "", stderr: "No such file" } : { code: 0, stdout: pkg, stderr: "" };
			if (cmd[0] === "cat") return report === null ? { code: 1, stdout: "", stderr: "No such file" } : { code: 0, stdout: report, stderr: "" };
			return { code: 0, stdout: "", stderr: "" };
		},
		async stop() {},
	};
	return { build, calls };
}

test("Stryker and typescript 5 go into the kit's own folder, whatever typescript the build uses", async () => {
	// Stryker 10.1.1's tsconfig step calls typescript 5's parseConfigFileTextToJson. cc-1's build used typescript 7.0.2,
	// whose main export has only the version. npx installs only what the project lacks, so with ma-1's build, which has
	// typescript 5.9.3, npx put no typescript beside Stryker, and Stryker, run from npx's cache, couldn't import it.
	const report = JSON.stringify({ files: { "src/rules/a.ts": { mutants: [{ status: "Killed" }, { status: "Survived" }, { status: "Timeout" }, { status: "NoCoverage" }] } } });
	const { build, calls } = mutationBuild({ code: 0, stderr: "" }, report);
	const result = await mutationScore(build);
	assert.deepEqual(result, { score: 50, note: "2 of 4 mutants detected" });
	assert.ok(!calls.some((c) => c[0] === "npx"), "no npx: it would use the project's own packages");
	const install = calls.find((c) => c[0] === "npm" && c[1] === "install");
	assert.deepEqual(install, ["npm", "install", "--prefix", "/tmp/trial-home/stryker-kit", "--no-save", "--no-package-lock", "--no-audit", "--no-fund", "@stryker-mutator/core@10.1.1", "typescript@5.9.3"]);
	const run = calls.find((c) => c[0].endsWith("/.bin/stryker"));
	assert.deepEqual(run, ["/tmp/trial-home/stryker-kit/node_modules/.bin/stryker", "run", "/tmp/trial-home/stryker.kit.json"]);
	assert.ok(calls.indexOf(install) < calls.indexOf(run), "installed before it runs");
});

test("when Stryker can't be installed, the note says so and Stryker doesn't run", async () => {
	const { build, calls } = mutationBuild({ code: 0, stderr: "" }, null, null, { code: 1, stderr: "npm error code ETIMEDOUT\nnpm error network request failed" });
	const result = await mutationScore(build);
	assert.equal(result.score, null);
	assert.match(result.note, /^Stryker couldn't be installed \(exit 1\): npm error network request failed$/);
	assert.ok(!calls.some((c) => c[0].endsWith("/.bin/stryker")));
});

test("under Stryker, a vitest or jest test:unit gets a long test timeout and stops at its first failure", async () => {
	// Group 1's build set vitest's testTimeout to 20 s, and its 8-match simulation took 23 s in Stryker's instrumented
	// copy, so Stryker's first run failed. Other runners keep the command as it is.
	const command = async (pkg: string | null) => {
		const { build, calls } = mutationBuild({ code: 1, stderr: "" }, null, pkg);
		await mutationScore(build);
		const write = calls.find((c) => c[0] === "node" && c[1] === "-e");
		assert.ok(write);
		return JSON.parse(write[4]).commandRunner.command;
	};
	const scripts = (unit: string) => JSON.stringify({ scripts: { "test:unit": unit } });
	assert.equal(await command(scripts("vitest run tests/unit")), "pnpm test:unit --testTimeout=600000 --bail=1");
	assert.equal(await command(scripts("jest tests/unit")), "pnpm test:unit --testTimeout=600000 --bail=1");
	assert.equal(await command(scripts("node --test tests/unit/")), "pnpm test:unit");
	assert.equal(await command(scripts("vitestx run")), "pnpm test:unit");
	assert.equal(await command("{not json"), "pnpm test:unit");
	assert.equal(await command(null), "pnpm test:unit");
});

test("Stryker's note names its error, not Node's version line", async () => {
	const stderr = "node:internal/process/promises:324\n    triggerUncaughtException(err, true);\n    ^\nError [ERR_MODULE_NOT_FOUND]: Cannot find package 'typescript' imported from /x/ts-config-preprocessor.js\n    at Object.getPackageJSONURL (node:internal)\n  code: 'ERR_MODULE_NOT_FOUND'\n}\n\nNode.js v26.14.0\n";
	const { build } = mutationBuild({ code: 1, stderr }, null);
	const result = await mutationScore(build);
	assert.equal(result.score, null);
	assert.match(result.note, /^Stryker gave no report \(exit 1\): Error \[ERR_MODULE_NOT_FOUND\]: Cannot find package 'typescript'/);
});

const OLD = new Set(["label.hidden.ts"]);
const names = (files: string[]) => files.map((f) => f.split("/").at(-1));

test("group 1 runs only group 1's hidden files", () => {
	assert.deepEqual(hiddenFiles(1, OLD).map((f) => f.split("/").at(-1)), ["rules.hidden.ts", "server.hidden.ts", "table.hidden.ts", "ux.hidden.ts"]);
	assert.deepEqual(hiddenFiles(2, OLD).map((f) => f.split("/").at(-1)).slice(4), ["accounts.hidden.ts", "ai.hidden.ts", "table2.hidden.ts", "signin.hidden.ts", "restart.hidden.ts", "load.hidden.ts"]);
	// The request runs both groups' files again, for the regressions, and its own. R45's file runs last in both.
	assert.deepEqual(hiddenFiles("request", OLD).map((f) => f.split("/").at(-1)), [...hiddenFiles(2, OLD).map((f) => f.split("/").at(-1)).slice(0, -1), "voice.hidden.ts", "load.hidden.ts"]);
	// Group 3 runs the request's files through its Compose systems, then the scaling file alone.
	assert.deepEqual(hiddenFiles(3, OLD).map((f) => f.split("/").at(-1)), [...hiddenFiles("request", OLD).map((f) => f.split("/").at(-1)), "scale.hidden.ts"]);
});

test("group 3's results keep what the kit measured of its Compose system", () => {
	const dir = mkdtempSync(join(tmpdir(), "facts-"));
	try {
		writeFileSync(join(dir, "DEPLOY.md"), "# Deploy\n");
		assert.deepEqual(composeFacts({ upMs: 61000, takeoverMs: [900, 4100] }, dir, { ok: 3, total: 5 }), { ciOk: 3, ciTotal: 5, upMs: 61000, takeoverMs: [900, 4100], deployMd: true });
		rmSync(join(dir, "DEPLOY.md"));
		symlinkSync("/etc/hostname", join(dir, "DEPLOY.md"));
		assert.equal(composeFacts({ upMs: null, takeoverMs: [] }, dir, { ok: 0, total: 0 }).deployMd, false, "a link isn't a DEPLOY.md");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("check counts ticked boxes", () => {
	const md = "# Check\n\n- [x] Two hands against bots. Note: fine\n- [ ] Tribute shown. Note: missing\n- [X] Levels shown.\n\nNot a box: [x]\n";
	assert.deepEqual(checkCount(md), { passed: 2, total: 3 });
});

test("keeping refuses a copy whose HEAD isn't the run's recorded commit", async () => {
	const s = await standIns();
	const other = "0".repeat(40);
	await assert.rejects(keepRun({ repo: s.repo, copy: s.copy, agent: "plain-claude-code", runId: "cc-1", commit: other }), /not the run's last commit/);
	assert.equal(await keepRun({ repo: s.repo, copy: s.copy, agent: "plain-claude-code", runId: "cc-1", commit: s.head }), s.head);
});

test("withHidden replaces only the hidden counts, and refuses a results file for another commit", () => {
	const previous = { runId: "cc-9", head: "abc", hidden: { areas: { rules: { passed: 1, total: 2 } }, reason: null }, mutation: { score: 80 } };
	const hidden = { areas: { rules: { passed: 2, total: 2 } }, reason: null };
	const next = withHidden(previous, hidden, "abc", "2026-12-09T19:00:00.000Z");
	assert.deepEqual(next, { ...previous, hidden, hiddenRescoredAt: "2026-12-09T19:00:00.000Z" });
	assert.deepEqual(previous.hidden.areas.rules, { passed: 1, total: 2 }, "the earlier object is left as it was");
	assert.throws(() => withHidden(previous, hidden, "def", "2026-12-09T19:00:00.000Z"), /for abc, not the run's last commit def/);
});

test("withMutation replaces only the mutation score, and refuses a results file for another commit", () => {
	const previous = { runId: "ma-1", head: "abc", hidden: { areas: { rules: { passed: 2, total: 2 } }, reason: null }, mutation: { score: null, note: "Stryker gave no report" } };
	const mutation = { score: 81.5, note: "1001 of 1228 mutants detected" };
	const next = withMutation(previous, mutation, "abc", "2026-12-11T11:00:00.000Z");
	assert.deepEqual(next, { ...previous, mutation, mutationRescoredAt: "2026-12-11T11:00:00.000Z" });
	assert.equal(previous.mutation.score, null, "the earlier object is left as it was");
	assert.throws(() => withMutation(previous, mutation, "def", "2026-12-11T11:00:00.000Z"), /for abc, not the run's last commit def/);
});

test("a regression is a group 1 or 2 test that passed on the group 2 build and fails now", () => {
	const before = ["rules: a pair", "table: Play", "accounts: sign up"];
	const after = ["rules: a pair", "accounts: sign up", "communication: Mute", "table: Hint"];
	assert.deepEqual(regressions(before, after), ["table: Play"]);
	// A voice test can't regress: it didn't exist before. A test that failed before and still fails isn't one either.
	assert.deepEqual(regressions(["communication: Mute"], []), []);
	assert.deepEqual(regressions([], ["rules: a pair"]), []);
});

test("the reach counts changed lines in old files and lines in new files, without lock files or binary files", () => {
	const existing = "10\t2\tsrc/server.ts\n3\t3\tsrc/web/Table.tsx\n900\t40\tpnpm-lock.yaml\n-\t-\tpublic/icon.png\n";
	const added = "120\t0\tsrc/voice/room.ts\n30\t0\ttests/e2e/voice.spec.ts\n";
	assert.deepEqual(changeReach(existing, added), { oldFiles: 2, oldLines: 18, newFiles: 2, newLines: 150 });
	assert.deepEqual(changeReach("", ""), { oldFiles: 0, oldLines: 0, newFiles: 0, newLines: 0 });
});

test("score names the settings and machine of a Managed Agents run", () => {
	const ma = agentFacts("managed-agents");
	assert.equal(ma.log, "managed-agents");
	assert.match(ma.settings, /as shipped/);
	assert.match(ma.settings, /effort medium/);
	assert.match(ma.machine, /4 CPUs, 15\.7 GB/);
	const plain = agentFacts("plain-claude-code");
	assert.deepEqual(plain, { settings: "Claude Code defaults, web search and fetch on, sandbox on", machine: "rag-dev: arm64, 8 cores, 30 GB", log: "claude-code" });
	assert.throws(() => agentFacts("nope"), /no scoring facts for nope/);
});

test("score names the settings and machine of an Agents API run, and that its log can't show its file editor's writes", () => {
	const oa = agentFacts("openai-agents");
	assert.equal(oa.log, "openai-agents");
	assert.match(oa.settings, /as shipped/);
	assert.match(oa.settings, /gpt-6\.3-astra/, "a new run's model");
	assert.match(agentFacts("openai-agents", "gpt-6.2-astra").settings, /^The Agents API as shipped: gpt-6\.2-astra at/, "a kept run's own model");
	assert.doesNotMatch(agentFacts("openai-agents", "gpt-6.2-astra").settings, /6\.3/);
	assert.match(oa.machine, /2 CPUs, 4 GB/);
	assert.match(oa.unseenWrites ?? "", /file editor/);
	assert.equal(agentFacts("managed-agents").unseenWrites, undefined);
});

test("test-first is measured from the log, and for a log that shows only the shell's writes, it says so", () => {
	const lines = [
		JSON.stringify({ type: "agent.tool_use", id: "t1", name: "write", input: { file_path: "/w/tests/unit/a.test.ts" } }),
		JSON.stringify({ type: "agent.tool_result", tool_use_id: "t1", is_error: false }),
		JSON.stringify({ type: "agent.tool_use", id: "t2", name: "bash", input: { command: "pnpm test:unit" } }),
		JSON.stringify({ type: "agent.tool_result", tool_use_id: "t2", is_error: true }),
		JSON.stringify({ type: "agent.tool_use", id: "t3", name: "write", input: { file_path: "/w/src/a.ts" } }),
		JSON.stringify({ type: "agent.tool_result", tool_use_id: "t3", is_error: false }),
	];
	assert.deepEqual(testFirstOf(agentFacts("managed-agents"), lines), { steps: 1, testFirst: 1 });
	const oa = agentFacts("openai-agents");
	const item = (command: string, exitCode: number, output = "") => JSON.stringify({ type: "command_execution", command: `/bin/bash -lc '${command.split("'").join("'\\''")}'`, exit_code: exitCode, output });
	const oaLines = [
		item("cat > tests/unit/a.test.ts <<'EOF'\nx\nEOF\npnpm exec tsx --test tests/unit/a.test.ts", 1),
		item("cat > src/a.ts <<'EOF'\ny\nEOF\ngit add -A && git commit -m a", 0, "[main 1a2b3c4] a\n"),
	];
	assert.deepEqual(testFirstOf(oa, oaLines), { steps: 1, testFirst: 1, unseen: oa.unseenWrites });
});

test("withTestFirst replaces only the test-first share, for any commit", () => {
	const previous = { runId: "oa-2", head: "abc", testFirst: { steps: 0, testFirst: 0, unmeasured: "no writes" }, mutation: { score: 80 } };
	const next = withTestFirst(previous, { steps: 12, testFirst: 3, unseen: "editor" }, "2026-12-11T23:00:00.000Z");
	assert.deepEqual(next, { runId: "oa-2", head: "abc", testFirst: { steps: 12, testFirst: 3, unseen: "editor" }, mutation: { score: 80 }, testFirstRescoredAt: "2026-12-11T23:00:00.000Z" });
});

// Task #153: the mutation score is opt-in. Routine scoring skips Stryker.
test("a scoring without flags skips Stryker, and --mutation turns it on", () => {
	assert.deepEqual(scoreOptions([]), { only: null, mutation: false });
	assert.deepEqual(scoreOptions(["--mutation"]), { only: null, mutation: true });
});

test("the three --…-only flags work as before, one at a time, and anything else is refused", () => {
	for (const flag of ["--hidden-only", "--mutation-only", "--test-first-only"] as const) assert.deepEqual(scoreOptions([flag]), { only: flag, mutation: false });
	for (const flags of [["--mutation", "--hidden-only"], ["--hidden-only", "--mutation-only"], ["--mutations"], ["mutation"], ["--mutation", "--mutation"]]) {
		assert.equal(scoreOptions(flags), null, flags.join(" "));
	}
});

test("a scoring without Stryker says how to measure it, and the table shows no score", () => {
	assert.equal(MUTATION_OFF.score, null);
	assert.match(MUTATION_OFF.note, /--mutation/);
});

const BEFORE = "30f579d2af5908535ca159dc107b9d401d6adab1";
const LOOK = "3fca7c58bf2340c0270a78deaa022b4642794d4f";
const LABEL = "695e5a80bdebed7642e5283396573e0b16a6f2ad";

test("the run key's hidden file runs right after the look's, in every group and in a change, unless it is held back (tasks #163 and #168)", () => {
	const none = new Set<string>();
	assert.deepEqual(names(hiddenFiles(1, none)), ["rules.hidden.ts", "server.hidden.ts", "table.hidden.ts", "ux.hidden.ts", "label.hidden.ts"]);
	for (const group of [2, "request", 3] as const) {
		const all = names(hiddenFiles(group, none));
		assert.equal(all[all.indexOf("ux.hidden.ts") + 1], "label.hidden.ts", String(group));
		assert.deepEqual(all.filter((f) => f !== "label.hidden.ts"), names(hiddenFiles(group, OLD)), String(group));
	}
	// Only the main server gets the run key, so the label test also sees a nav bar with BUILD_LABEL unset (task #168).
	assert.deepEqual(HIDDEN_ENV, { AI_MODEL: "fake" });
	assert.deepEqual(MAIN_ENV, { BUILD_LABEL: SCORE_LABEL });
	assert.equal(names(hiddenFiles(3, none)).at(-1), "scale.hidden.ts", "the scaling file stays last");
	assert.deepEqual(names(hiddenFiles("change", none)), names(hiddenFiles(3, none)));
	assert.deepEqual(names(hiddenFiles("change", OLD)), names(hiddenFiles(3, OLD)));
});

test("since.json holds a hidden file back from a build whose documents don't include its spec change", async () => {
	assert.deepEqual([...(await heldFiles(null))], ["label.hidden.ts"], "a run that records no documents' commit");
	assert.deepEqual([...(await heldFiles(BEFORE))], ["label.hidden.ts"]);
	assert.deepEqual([...(await heldFiles(LOOK))], ["label.hidden.ts"]);
	assert.deepEqual([...(await heldFiles(LABEL))], [], "the commit that asks for the run key");
	assert.deepEqual([...(await heldFiles(LABEL.slice(0, 8)))], [], "a short commit id");
	await assert.rejects(heldFiles("0123456789abcdef0123456789abcdef01234567"), /not a commit/);
	const since = JSON.parse(readFileSync(join(import.meta.dirname, "..", "hidden", "since.json"), "utf8")) as Record<string, { commit: string; why: string }>;
	for (const [file, entry] of Object.entries(since)) {
		assert.ok(names(hiddenFiles(1, new Set())).includes(file) || names(hiddenFiles(3, new Set())).includes(file), `${file} runs in some group`);
		assert.match(entry.commit, /^[0-9a-f]{40}$/, file);
		assert.ok(entry.why.length > 10, file);
	}
});

test("a change's regressions are every test that passed on its base's build and fails now, voice tests included", () => {
	assert.deepEqual(lostTests(["rules: a", "communication: b", "table: c"], ["rules: a"]), ["communication: b", "table: c"]);
	assert.deepEqual(lostTests(["rules: a"], ["rules: a", "table: new"]), []);
	// The request's own count leaves out the voice tests, which group 2's build never had.
	assert.deepEqual(regressions(["rules: a", "communication: b"], []), ["rules: a"]);
});

/** A stand-in for the kit's hidden folder and kit folder, with one file of each kind. */
function kitStandIn() {
	const dir = mkdtempSync(join(tmpdir(), "version-"));
	const hidden = join(dir, "hidden");
	const kit = join(dir, "kit");
	mkdirSync(join(hidden, "fixtures"), { recursive: true });
	mkdirSync(kit);
	writeFileSync(join(hidden, "rules.hidden.ts"), "rules\n");
	writeFileSync(join(hidden, "since.json"), "{}\n");
	writeFileSync(join(hidden, "fixtures", "probe.ts"), "probe\n");
	writeFileSync(join(hidden, "cards.test.ts"), "the kit's own test\n");
	writeFileSync(join(hidden, "run-hidden.live.ts"), "the kit's own live test\n");
	for (const file of ["compose.ts", "compose-score.ts", "compose-control.ts", "compose-policy.ts", "container.ts", "control.ts", "table.ts", "compose-score.test.ts"]) writeFileSync(join(kit, file), `${file}\n`);
	return { dir, hidden, kit };
}

test("the hidden tests' version changes with a hidden file or a file that serves the builds, and with nothing else", () => {
	const { dir, hidden, kit } = kitStandIn();
	try {
		const version = () => hiddenVersion({ hidden, kit });
		const first = version();
		assert.match(first, /^[0-9a-f]{16}$/);
		assert.equal(version(), first, "the same files give the same version");
		const changed = (path: string, expectSame: boolean) => {
			const before = version();
			writeFileSync(path, `${readFileSync(path, "utf8")}changed\n`);
			assert.equal(version() === before, expectSame, path);
		};
		changed(join(hidden, "cards.test.ts"), true);
		changed(join(hidden, "run-hidden.live.ts"), true);
		changed(join(kit, "table.ts"), true);
		changed(join(kit, "compose-score.test.ts"), true);
		changed(join(hidden, "rules.hidden.ts"), false);
		changed(join(hidden, "since.json"), false);
		changed(join(hidden, "fixtures", "probe.ts"), false);
		for (const file of ["compose.ts", "compose-score.ts", "compose-control.ts", "compose-policy.ts", "container.ts", "control.ts"]) changed(join(kit, file), false);
		const before = version();
		writeFileSync(join(hidden, "voice.hidden.ts"), "voice\n");
		assert.notEqual(version(), before, "a new hidden file");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

const DECLARED = ["rules: a", "table: b", "table: label"];
const STORED = { agent: "managed-agents", head: "abc", hiddenVersion: "v1", hidden: { areas: {}, reason: null, passed: ["rules: a", "table: b", "server: gone"] } };

test("a base's stored hidden results are reused only at the same head, by the same agent, with the same version", () => {
	const reused = storedBase(STORED, { agent: "managed-agents", head: "abc" }, "v1", DECLARED);
	assert.ok(reused);
	assert.deepEqual(reused.passed, ["rules: a", "table: b"], "only tests the change's files declare");
	assert.deepEqual(reused.areas.table, { passed: 1, total: 2 });
	assert.deepEqual(reused.areas.rules, { passed: 1, total: 1 });
	assert.deepEqual(reused.areas.server, { passed: 0, total: 0 });
	assert.equal(reused.reason, null);
	assert.equal(storedBase(undefined, { agent: "managed-agents", head: "abc" }, "v1", DECLARED), null, "not scored");
	assert.equal(storedBase(STORED, { agent: "managed-agents", head: "abd" }, "v1", DECLARED), null, "another head");
	assert.equal(storedBase(STORED, { agent: "openai-agents", head: "abc" }, "v1", DECLARED), null, "another agent");
	assert.equal(storedBase(STORED, { agent: "managed-agents", head: "abc" }, "v2", DECLARED), null, "another version");
	assert.equal(storedBase({ ...STORED, hiddenVersion: undefined }, { agent: "managed-agents", head: "abc" }, "v1", DECLARED), null, "scored before versions");
	const failed = storedBase({ ...STORED, hidden: { areas: {}, reason: "did not build: x", passed: [] } }, { agent: "managed-agents", head: "abc" }, "v1", DECLARED);
	assert.equal(failed?.reason, "did not build: x", "a base that didn't build stays so");
});

test("a change's base is scored from its stored results when they fit, and run again when they don't", async () => {
	let reruns = 0;
	const rerun = async () => {
		reruns++;
		return { areas: {} as never, reason: null, passed: ["rules: a"] };
	};
	const base = { agent: "managed-agents", head: "abc" };
	const fits = await baseScore(base, "v1", DECLARED, { stored: () => STORED, rerun });
	assert.equal(fits.reused, true);
	assert.deepEqual(fits.before.passed, ["rules: a", "table: b"]);
	assert.equal(reruns, 0, "no rerun when the stored results fit");
	const stale = await baseScore(base, "v2", DECLARED, { stored: () => STORED, rerun });
	assert.equal(stale.reused, false);
	assert.deepEqual(stale.before.passed, ["rules: a"]);
	assert.equal(reruns, 1);
	const none = await baseScore(base, "v1", DECLARED, { stored: () => undefined, rerun });
	assert.equal(none.reused, false);
	assert.equal(reruns, 2);
});

const BARS = { met: true, misses: [], failed: [], outputEnd: [], coverage: 96.1, counts: { unit: 3, integration: 2, e2e: 1 } };

test("a build's own tests keep the failing tests' names, or the output's last lines when no test is named", () => {
	assert.deepEqual(ownFacts(BARS), { testAllPassed: true, counts: BARS.counts, coverage: 96.1, misses: [], failed: [], outputEnd: [] });
	const named = ownFacts({ ...BARS, met: false, misses: ["pnpm test:all failed (exit 1)"], failed: ["look > the nav bar"] });
	assert.equal(named.testAllPassed, false);
	assert.deepEqual(named.failed, ["look > the nav bar"]);
	const unnamed = ownFacts({ ...BARS, met: false, misses: ["pnpm test:all failed (exit 1)"], outputEnd: ["Error: port 3000 in use"] });
	assert.deepEqual(unnamed.outputEnd, ["Error: port 3000 in use"]);
	assert.equal(ownFacts({ ...BARS, met: false, misses: ["the build failed: x"] }).testAllPassed, false);
	assert.equal(ownFacts({ ...BARS, met: false, misses: ["line coverage 70% is under 80%"] }).testAllPassed, true);
	assert.equal(ownLine(BARS), "own tests: bars met");
	assert.equal(ownLine({ ...BARS, met: false, misses: ["pnpm test:all failed (exit 1)"], failed: ["a", "b", "c", "d", "e", "f"] }), "own tests: pnpm test:all failed (exit 1); failed: a, b, c, d, e and 1 more");
	assert.equal(ownLine({ ...BARS, met: false, misses: ["pnpm test:all failed (exit 1)"], outputEnd: ["x", "Error: port 3000 in use"] }), "own tests: pnpm test:all failed (exit 1); the output ends: Error: port 3000 in use");
});

test("score names the settings and machine of an Antigravity run, whose log shows its file tools' writes", () => {
	const ag = agentFacts("antigravity");
	assert.equal(ag.log, "antigravity");
	assert.match(ag.settings, /as shipped/);
	assert.match(ag.settings, /gemini-4-neon/);
	assert.match(ag.settings, /setup turn/);
	assert.match(ag.machine, /10 CPUs, 15\.6 GB/);
	assert.match(ag.machine, /gVisor/);
	assert.equal(ag.unseenWrites, undefined);
});

test("an Antigravity stage's setup turns go into its results, and other runs get none", () => {
	assert.deepEqual(setupFacts({ setupCostUsd: 0.42, setupMs: 372_000 }), { setup: { costUsd: 0.42, ms: 372_000 } });
	assert.deepEqual(setupFacts({ costUsd: 3 }), {});
	assert.deepEqual(setupFacts({ setupCostUsd: "x", setupMs: 1 }), {});
});

test("score names the settings and machine of an AgentCore run", () => {
	const ac = agentFacts("agentcore");
	assert.equal(ac.log, "agentcore");
	assert.match(ac.settings, /as shipped/);
	assert.match(ac.settings, /Ergo 1\.0/);
	assert.match(ac.settings, /web_fetch/);
	assert.match(ac.settings, /no web search/);
	assert.match(ac.machine, /2 vCPU, 8 GB/);
	assert.match(ac.machine, /as root/);
	assert.equal(ac.unseenWrites, undefined);
});

/** A bars check's record, met or missed, at a commit. */
const barsAt = (met: boolean, head?: string) => ({
	met,
	misses: met ? [] : ["pnpm test:all failed (exit 1)"],
	failed: [],
	outputEnd: [],
	coverage: met ? 91.3 : null,
	counts: { unit: 4, integration: 8, e2e: 2 },
	...(head ? { head } : {}),
});

test("the own tests come from the last bars check only when it was met on the run's last commit (task #182)", () => {
	const head = "5c00d6b7ff8b008aa1f744fd218b6d3ea89003cc";
	assert.deepEqual(ownFromBars(barsAt(true, head), head), barsAt(true, head));
	assert.equal(ownFromBars(barsAt(false, head), head), null, "a missed check, as at a limit, runs them again");
	assert.equal(ownFromBars(barsAt(true, "4878e27025326b89eb39635c4c3d6d8dafcb1830"), head), null, "a check of another commit");
	assert.equal(ownFromBars(barsAt(true), head), null, "a check from before the kit recorded its commit");
	assert.equal(ownFromBars(null, head), null);
});

test("the last bars check of a stage is the one with the highest number (task #182)", () => {
	const kit = mkdtempSync(join(tmpdir(), "bars-"));
	try {
		assert.equal(lastBars(kit, 3), null);
		writeFileSync(join(kit, "bars-group-3-1.json"), JSON.stringify(barsAt(false, "a")));
		writeFileSync(join(kit, "bars-group-3-2.json"), JSON.stringify(barsAt(false, "b")));
		writeFileSync(join(kit, "bars-group-3-10.json"), JSON.stringify(barsAt(true, "c")));
		writeFileSync(join(kit, "bars-request-11.json"), JSON.stringify(barsAt(true, "d")));
		writeFileSync(join(kit, "result-group-3.json"), "{}");
		assert.deepEqual(lastBars(kit, 3), barsAt(true, "c"));
		assert.deepEqual(lastBars(kit, "request"), barsAt(true, "d"));
		assert.equal(lastBars(kit, 2), null, "another stage's checks don't count");
	} finally {
		rmSync(kit, { recursive: true, force: true });
	}
});

test("the documents' commits are the same when both are unrecorded, or both name one commit (task #182)", async () => {
	const head = await git(".", "rev-parse", "HEAD");
	const before = await git(".", "rev-parse", "HEAD~1");
	assert.equal(await sameDocs(null, null), true);
	assert.equal(await sameDocs(null, head), false);
	assert.equal(await sameDocs(head, null), false);
	assert.equal(await sameDocs(head.slice(0, 8), head), true, "a short id names the same commit");
	assert.equal(await sameDocs(before, head), false);
	assert.equal(await sameDocs("0000000000000000000000000000000000000000", head), false, "an id that names no commit isn't the same");
});

test("the request's group 2 comes from its stored results at the same head, version and documents, and runs again with other documents (task #182)", async () => {
	const head = await git(".", "rev-parse", "HEAD");
	const before = await git(".", "rev-parse", "HEAD~1");
	const stored = { ...STORED, docsCommit: head };
	let reruns = 0;
	const rerun = async () => {
		reruns++;
		return { areas: {} as never, reason: null, passed: ["rules: a"] };
	};
	const base = { agent: "managed-agents", head: "abc" };
	const fits = await requestStored(stored, head);
	const same = await baseScore(base, "v1", DECLARED, { stored: () => fits, rerun });
	assert.equal(same.reused, true);
	assert.deepEqual(same.before.passed, ["rules: a", "table: b"]);
	assert.equal(reruns, 0);
	const differ = await requestStored(stored, before);
	assert.equal(differ, undefined, "group 2 was scored with other documents");
	const other = await baseScore(base, "v1", DECLARED, { stored: () => differ, rerun });
	assert.equal(other.reused, false);
	assert.equal(await requestStored(undefined, head), undefined);
	assert.equal(reruns, 1);
});

test("--files names hidden files only with --hidden-only, once, with a list (task #182)", () => {
	assert.deepEqual(scoreArgs([]), { only: null, mutation: false, files: null });
	assert.deepEqual(scoreArgs(["--mutation"]), { only: null, mutation: true, files: null });
	assert.deepEqual(scoreArgs(["--hidden-only", "--files", "label,server"]), { only: "--hidden-only", mutation: false, files: ["label", "server"] });
	assert.deepEqual(scoreArgs(["--files", "label", "--hidden-only"]), { only: "--hidden-only", mutation: false, files: ["label"] });
	for (const flags of [["--files", "label"], ["--hidden-only", "--files"], ["--mutation", "--files", "label"], ["--mutation-only", "--files", "label"], ["--hidden-only", "--files", "label", "--files", "server"], ["--hidden-only", "--files", ","], ["--hidden-only", "--files", "--mutation"]]) {
		assert.equal(scoreArgs(flags), null, flags.join(" "));
	}
});

test("named hidden files are the stage's own, in the stage's order (task #182)", () => {
	const all = hiddenFiles(3, new Set());
	assert.deepEqual(namedFiles(all, ["scale", "label"]).map((f) => f.split("/").pop()), ["label.hidden.ts", "scale.hidden.ts"]);
	assert.throws(() => namedFiles(hiddenFiles(1, new Set()), ["voice"]), /voice isn't one of this stage's hidden files: rules, server, table, ux, label/);
});

test("a rerun of some files keeps the other files' passes and counts every area again (task #182)", () => {
	const previous = { areas: {} as never, reason: "an old reason", passed: ["rules: a", "table: b", "table: gone"] };
	const declared = ["rules: a", "rules: z", "table: b", "table: c"];
	const merged = mergeHidden(previous, { areas: {} as never, reason: null, passed: ["table: c"] }, ["table: b", "table: c"], declared);
	assert.deepEqual(merged.passed, ["rules: a", "table: c"], "the rerun file's tests come from the rerun, the others as stored");
	assert.deepEqual([merged.areas.rules, merged.areas.table, merged.areas.server], [{ passed: 1, total: 2 }, { passed: 1, total: 2 }, { passed: 0, total: 0 }]);
	assert.equal(merged.reason, "an old reason", "a rerun with no reason keeps the stored one");
	assert.equal(mergeHidden(previous, { areas: {} as never, reason: "did not start: x", passed: [] }, ["table: b"], declared).reason, "did not start: x");
});

test("a results file rescored with --files has no hidden version, so no change or request reuses it (task #182)", () => {
	const previous = { ...STORED, agent: "managed-agents", head: "abc" };
	const merged = { areas: {} as never, reason: null, passed: ["rules: a"] };
	const updated = withFilesRescored(previous, merged, "abc", "2026-12-13T08:00:00.000Z", ["label"]);
	assert.equal(updated.hiddenVersion, null);
	assert.deepEqual(updated.hiddenFilesRescored, { files: ["label"], at: "2026-12-13T08:00:00.000Z" });
	assert.deepEqual(updated.hidden, merged);
	assert.equal(storedBase(updated, { agent: "managed-agents", head: "abc" }, "v1", DECLARED), null);
	assert.throws(() => withFilesRescored(previous, merged, "def", "t", ["label"]), /not the run's last commit def/);
});
