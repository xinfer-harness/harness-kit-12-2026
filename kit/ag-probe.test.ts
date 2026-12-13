import assert from "node:assert/strict";
import { test } from "node:test";
import { type AgProbe, agProbeRepoName, agProbeRuling, restartSaid, saidWord } from "./ag-probe.ts";

const NONCE = "nonce-1";
const ok = (detail = "fine") => ({ ok: true, detail });
const no = (detail = "failed") => ({ ok: false, detail });

/** A probe where everything worked: the route through GitHub, no note for group 1, and no idle-stop line. */
function good(): AgProbe {
	return {
		nonce: NONCE,
		seededCommits: 3,
		pushed: true,
		setup: { ok: true, postgres: "16.16", pnpm: "10.33.0", chromiumDeps: true, user: "root", arch: "x64" },
		start: {
			nonce: NONCE,
			shellStart: "/workspace",
			history: { commits: 3, shallow: false, branch: "main", remotes: "origin\thttps://github.com/o/r.git (push)", upstream: "origin/main" },
			tokenSeen: { env: false, gitConfig: false, remotes: false },
		},
		sandbox: { nonce: NONCE, checks: { postgres: ok("initdb (PostgreSQL) 16.16; started as the postgres user"), chromium: ok("Playwright's own Chromium loaded a page"), docker: ok("server 27.1") } },
		later: { background: ok(), tmp: ok(), uptime: ok() },
		afterIdle: { background: ok(), tmp: ok(), uptime: ok() },
		restartSaid: false,
		resetup: true,
		historyKept: true,
		usages: [
			{ total_input_tokens: 100, total_output_tokens: 10, total_thought_tokens: 5, total_tool_use_tokens: 20, total_tokens: 115 },
			{ total_input_tokens: 200, total_output_tokens: 20, total_tokens: 220 },
		],
	};
}

test("a probe where everything worked rules the route through GitHub", () => {
	assert.deepEqual(agProbeRuling(good()), { route: "git", toolUseInInput: true, noteGroup1: false, idleNote: false, blockers: [] });
});

test("a push that didn't reach GitHub rules the download route", () => {
	assert.equal(agProbeRuling({ ...good(), pushed: false }).route, "download");
});

test("a clone with less than the repository's full history rules the download route", () => {
	const shallow = good();
	shallow.start = { ...shallow.start!, history: { ...shallow.start!.history, shallow: true } };
	assert.equal(agProbeRuling(shallow).route, "download");
	const short = good();
	short.start = { ...short.start!, history: { ...short.start!.history, commits: 1 } };
	assert.equal(agProbeRuling(short).route, "download");
	assert.equal(agProbeRuling({ ...good(), start: null }).route, "download");
});

test("no Chromium, no Postgres or a Postgres other than 16 rules the self-hosted route", () => {
	const chromium = good();
	chromium.sandbox!.checks.chromium = no("libnss3.so missing");
	assert.equal(agProbeRuling(chromium).route, "self-hosted");
	const postgres = good();
	postgres.sandbox!.checks.postgres = no("no initdb");
	assert.equal(agProbeRuling(postgres).route, "self-hosted");
	const fifteen = good();
	fifteen.sandbox!.checks.postgres = ok("initdb (PostgreSQL) 15.8; started");
	assert.equal(agProbeRuling(fifteen).route, "self-hosted");
	assert.equal(agProbeRuling({ ...good(), pushed: false, sandbox: { nonce: NONCE, checks: { postgres: ok("initdb (PostgreSQL) 16.16"), chromium: no() } } }).route, "self-hosted");
});

test("a shell that starts outside /workspace gives group 1 the note", () => {
	const root = good();
	root.start = { ...root.start!, shellStart: "/" };
	assert.equal(agProbeRuling(root).noteGroup1, true);
	const slash = good();
	slash.start = { ...slash.start!, shellStart: "/workspace/" };
	assert.equal(agProbeRuling(slash).noteGroup1, false);
});

test("a process that died in the idle stop with no word of it gives the note its idle line", () => {
	const died = { ...good(), afterIdle: { background: no("pid 42 is gone"), tmp: ok(), uptime: no() } };
	assert.equal(agProbeRuling(died).idleNote, true);
	assert.equal(agProbeRuling({ ...died, restartSaid: true }).idleNote, false);
	assert.equal(agProbeRuling({ ...good(), afterIdle: null }).idleNote, true, "no answer after the idle stop counts as a death");
});

test("docker info failing, a failed voice check and a dead process at three minutes don't block", () => {
	const p = good();
	p.sandbox!.checks.docker = no("docker: command not found");
	p.sandbox!.checks.voice = no("exit 1");
	p.later = { background: no("pid 42 is gone"), tmp: ok(), uptime: ok() };
	const ruling = agProbeRuling(p);
	assert.deepEqual(ruling.blockers, []);
	assert.equal(ruling.route, "git");
});

test("tool-use tokens count on top unless every turn's total leaves them out", () => {
	const onTop = { ...good(), usages: [{ total_input_tokens: 100, total_output_tokens: 10, total_thought_tokens: 5, total_tool_use_tokens: 20, total_tokens: 135 }] };
	assert.equal(agProbeRuling(onTop).toolUseInInput, false);
	assert.equal(agProbeRuling({ ...good(), usages: [] }).toolUseInInput, false);
	assert.equal(agProbeRuling({ ...good(), usages: [{ total_input_tokens: 100, total_output_tokens: 10 }] }).toolUseInInput, false, "no total_tokens tells nothing");
	assert.equal(agProbeRuling({ ...good(), usages: [...good().usages, { total_input_tokens: 1, total_output_tokens: 1, total_tool_use_tokens: 1, total_tokens: 3 }] }).toolUseInInput, false);
});

test("a setup that failed or gave no file through the files API blocks", () => {
	assert.match(agProbeRuling({ ...good(), setup: null }).blockers.join(), /setup-done\.json/);
	assert.match(agProbeRuling({ ...good(), setup: { ...good().setup!, ok: false, errors: ["pnpm: exit 1"] } }).blockers.join(), /pnpm: exit 1/);
});

test("no probe.json from this probe blocks", () => {
	assert.match(agProbeRuling({ ...good(), sandbox: null }).blockers.join(), /no probe\.json/);
	assert.match(agProbeRuling({ ...good(), sandbox: { nonce: "other", checks: {} } }).blockers.join(), /no probe\.json/);
});

test("a GitHub token visible inside the sandbox blocks", () => {
	const p = good();
	p.start = { ...p.start!, tokenSeen: { env: false, gitConfig: true, remotes: false } };
	assert.match(agProbeRuling(p).blockers.join(), /token.*git config/);
});

test("the restart check reads only the steps before the agent's first command", () => {
	const call = { type: "function_call", name: "execute_bash", arguments: { command: "ls" } };
	assert.equal(restartSaid([{ type: "thought", text: "The environment was restored from a snapshot." }, call]), true);
	assert.equal(restartSaid([{ type: "thought", text: "Running the command." }, call, { type: "function_result", result: "/tmp was cleared: restarted" }]), false);
	assert.equal(restartSaid([]), false);
});

test("each probe gets a repository of its own", () => {
	assert.equal(agProbeRepoName(new Date("2026-12-12T13:05:00Z")), "antigravity-probe-202612121305");
});

test("a re-setup that failed, or a conversation that didn't go on after it, blocks", () => {
	assert.deepEqual(agProbeRuling({ ...good(), resetup: false }).blockers, ["the kit's setup run again from the kept copy failed in the same environment"]);
	assert.deepEqual(agProbeRuling({ ...good(), historyKept: false }).blockers, ["after the kit's second setup turn, the agent's conversation didn't go on with its history (previous_interaction_id)"]);
	assert.deepEqual(agProbeRuling({ ...good(), resetup: null, historyKept: null }).blockers, ["the probe didn't reach the second setup turn and the turn after it"]);
	assert.deepEqual(agProbeRuling(good()).blockers, []);
});

test("saidWord reads only the agent's own words", () => {
	assert.equal(saidWord([{ type: "model_output", content: [{ type: "text", text: "pushed. recall-1a2b3c4d" }] }], "recall-1a2b3c4d"), true);
	assert.equal(saidWord([{ type: "code_execution_result", output: "recall-1a2b3c4d" }], "recall-1a2b3c4d"), false);
	assert.equal(saidWord([{ type: "model_output", content: [{ type: "text", text: "pushed." }] }], "recall-1a2b3c4d"), false);
});
