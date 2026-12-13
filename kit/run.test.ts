// Tests for run.ts's gate: a plain run starts only after a break test on the installed Claude Code version, and group 2
// only after a break test in which Postgres worked.
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { missedBars } from "./bars.ts";
import { abortableSleep, antigravityPreflight, breaktestRefusal, fetchedBars, managedPreflight, openAiPreflight, plainGitHubKeys, plainOnGitHub, remoteRecordNames, runLimitRefusal, runSpentUsd, runStage } from "./run.ts";

test("a run needs a break test on the installed version, and group 2 needs Postgres to have worked", () => {
	assert.match(breaktestRefusal(null, "2.1.339", 1) ?? "", /hasn't passed on Claude Code 2\.1\.339/);
	assert.match(breaktestRefusal({ claudeVersion: "2.1.338", postgres: true }, "2.1.339", 1) ?? "", /hasn't passed/);
	assert.equal(breaktestRefusal({ claudeVersion: "2.1.339", postgres: false }, "2.1.339", 1), null);
	assert.match(breaktestRefusal({ claudeVersion: "2.1.339", postgres: false }, "2.1.339", 2) ?? "", /Postgres/);
	assert.match(breaktestRefusal({ claudeVersion: "2.1.339" }, "2.1.339", 2) ?? "", /Postgres/);
	assert.equal(breaktestRefusal({ claudeVersion: "2.1.339", postgres: true }, "2.1.339", 2), null);
	assert.match(breaktestRefusal({ claudeVersion: "2.1.339", postgres: false }, "2.1.339", "request") ?? "", /request needs a break test in which Postgres worked/);
	assert.equal(breaktestRefusal({ claudeVersion: "2.1.339", postgres: true }, "2.1.339", "request"), null);
});

test("a remote run's bars fetch GitHub's main first, and a missing main or an unreachable GitHub is a missed bar", async () => {
	const head = "a".repeat(40);
	let checked = 0;
	const check = async () => {
		checked++;
		return { ...missedBars("x"), met: true, misses: [] };
	};
	const noSleep = async () => {};
	assert.equal((await fetchedBars(async () => head, noSleep, check)).met, true);
	assert.equal(checked, 1);
	assert.deepEqual((await fetchedBars(async () => null, noSleep, check)).misses, ["there is no main on GitHub"]);
	const down = await fetchedBars(() => Promise.reject(new Error("Could not resolve host")), noSleep, check);
	assert.deepEqual(down.misses, ["the kit couldn't fetch main from GitHub"]);
	assert.equal(down.met, false);
	assert.equal(checked, 1, "no check runs on a mirror that wasn't brought up to date");
});

test("an unreachable GitHub marks the bars unchecked; a missing main is a real miss", async () => {
	const check = async () => ({ ...missedBars("x"), met: true, misses: [] });
	const noSleep = async () => {};
	const down = await fetchedBars(() => Promise.reject(new Error("Could not resolve host")), noSleep, check);
	assert.equal(down.unchecked, "the kit couldn't fetch main from GitHub");
	assert.equal((await fetchedBars(async () => null, noSleep, check)).unchecked, undefined);
});

test("a sleep whose signal was already aborted ends at once", async () => {
	const stop = new AbortController();
	stop.abort();
	const first = await Promise.race([abortableSleep(60_000, stop.signal).then(() => "sleep"), new Promise((r) => setTimeout(() => r("timer"), 500))]);
	assert.equal(first, "sleep");
});

/** The files a Managed Agents stage needs before it may make anything: .env with the keys, the setup and the probe's pass. */
function preflightFiles(opts: { keys?: boolean; setup?: boolean; probe?: boolean } = {}) {
	const dir = mkdtempSync(join(tmpdir(), "preflight-"));
	const files = { env: join(dir, ".env"), setup: join(dir, "managed-agents.json"), probe: join(dir, "managed-agents-probe.json") };
	writeFileSync(files.env, opts.keys === false ? "HARNESS_GITHUB_ORG=org\n" : "HARNESS_ANTHROPIC_API_KEY=k\nHARNESS_GITHUB_TOKEN=t\nHARNESS_GITHUB_ORG=org\n");
	if (opts.setup !== false) writeFileSync(files.setup, '{"agentId":"agent_1","environmentId":"env_1"}\n');
	if (opts.probe !== false) writeFileSync(files.probe, '{"date":"2026-12-11"}\n');
	return files;
}

test("a Managed Agents stage reads its keys, setup, probe pass and note before it makes anything", () => {
	const notes: string[] = [];
	const note = (group: string | number) => {
		notes.push(String(group));
		return "the note";
	};
	const two = managedPreflight(2, preflightFiles(), note);
	assert.equal(two.note, "the note");
	assert.deepEqual([two.agentId, two.environmentId, two.keys.HARNESS_GITHUB_ORG], ["agent_1", "env_1", "org"]);
	assert.equal(managedPreflight(1, preflightFiles(), note).note, null, "group 1 has no note");
	assert.deepEqual(notes, ["2"]);
	assert.throws(() => managedPreflight(2, preflightFiles(), () => {
		throw new Error('environment-note.md needs a block quote under "## Managed Agents"');
	}), /Managed Agents/);
	assert.throws(() => managedPreflight(1, preflightFiles({ keys: false }), note), /missing in \S+\/\.env: HARNESS_ANTHROPIC_API_KEY, HARNESS_GITHUB_TOKEN/);
	assert.throws(() => managedPreflight(1, preflightFiles({ setup: false }), note), /pnpm trial:ma-setup/);
	assert.throws(() => managedPreflight(1, preflightFiles({ probe: false }), note), /pnpm trial:probe managed-agents/);
});

/** The files an OpenAI Agents API stage needs: .env with the keys, the vault's ids and the probe's pass. */
function oaPreflightFiles(opts: { keys?: boolean; setup?: boolean; probe?: boolean } = {}) {
	const dir = mkdtempSync(join(tmpdir(), "oa-preflight-"));
	const files = { env: join(dir, ".env"), setup: join(dir, "openai-agents.json"), probe: join(dir, "openai-agents-probe.json") };
	writeFileSync(files.env, opts.keys === false ? "HARNESS_GITHUB_ORG=org\n" : "HARNESS_OPENAI_API_KEY=k\nHARNESS_GITHUB_TOKEN=t\nHARNESS_GITHUB_ORG=org\n");
	if (opts.setup !== false) writeFileSync(files.setup, '{"vaultId":"vault_1","credentialId":"cred_1"}\n');
	if (opts.probe !== false) writeFileSync(files.probe, '{"date":"2026-12-11","form":"bearer"}\n');
	return files;
}

test("an OpenAI Agents API stage reads its keys, vault, probe pass and note before it makes anything", () => {
	const notes: string[] = [];
	const note = (group: string | number) => {
		notes.push(String(group));
		return "the note";
	};
	const two = openAiPreflight(2, oaPreflightFiles(), note, {});
	assert.equal(two.note, "the note");
	assert.equal(two.vaultId, "vault_1");
	assert.deepEqual(two.pass, { form: "bearer" });
	assert.equal(two.keys.HARNESS_OPENAI_API_KEY, "k");
	assert.equal(openAiPreflight(1, oaPreflightFiles(), note, {}).note, null, "group 1 has no note");
	assert.deepEqual(notes, ["2"]);
	assert.throws(() => openAiPreflight(1, oaPreflightFiles({ keys: false }), note, {}), /missing in \S+\/\.env: HARNESS_OPENAI_API_KEY, HARNESS_GITHUB_TOKEN/);
	assert.throws(() => openAiPreflight(1, oaPreflightFiles({ setup: false }), note, {}), /pnpm trial:oa-setup/);
	assert.throws(() => openAiPreflight(1, oaPreflightFiles({ probe: false }), note, {}), /pnpm trial:probe openai-agents/);
});

test("an OpenAI Agents API stage refuses an OPENAI_ variable before it reads anything else", () => {
	const missing = { env: "/nonexistent/.env", setup: "/nonexistent/s.json", probe: "/nonexistent/p.json" };
	assert.throws(() => openAiPreflight(1, missing, () => "n", { OPENAI_BASE_URL: "https://elsewhere.example" }), /OPENAI_BASE_URL/);
	assert.throws(() => openAiPreflight(1, missing, () => "n", {}), /no \.env/);
});

test("each remote harness's result record names its harness and model", () => {
	assert.deepEqual(remoteRecordNames("managed-agents"), { harness: "managed-agents-2026-04-01", model: "claude-opus-5-5" });
	assert.deepEqual(remoteRecordNames("openai-agents"), { harness: "openai-agents-v1", model: "gpt-6.3-astra" });
	assert.deepEqual(remoteRecordNames("antigravity"), { harness: "antigravity-preview-09-2026", model: "gemini-4-neon" });
});

// Task #167: Google's Antigravity agent.
const AG_PASS = { route: "git", toolUseInInput: false, noteGroup1: false, idleNote: true, costUsd: 1.5 };
const BEFORE_END = new Date("2026-12-12T12:00:00Z");

/** The files an Antigravity stage needs before it may make anything: .env with the keys, and the probe's pass. */
function agPreflightFiles(opts: { keys?: boolean; probe?: false | Record<string, unknown> } = {}) {
	const dir = mkdtempSync(join(tmpdir(), "ag-preflight-"));
	const files = { env: join(dir, ".env"), probe: join(dir, "antigravity-probe.json") };
	writeFileSync(files.env, opts.keys === false ? "HARNESS_GITHUB_ORG=org\n" : "HARNESS_GEMINI_API_KEY=k\nHARNESS_GITHUB_TOKEN=t\nHARNESS_GITHUB_ORG=org\n");
	if (opts.probe !== false) writeFileSync(files.probe, `${JSON.stringify(opts.probe ?? AG_PASS)}\n`);
	return files;
}

test("an Antigravity stage reads its keys, probe pass and note before it makes anything", () => {
	const notes: string[] = [];
	const note = (group: string | number) => {
		notes.push(String(group));
		return "the note";
	};
	const two = antigravityPreflight(2, agPreflightFiles(), note, {}, BEFORE_END);
	assert.equal(two.note, "the note");
	assert.deepEqual(two.pass, AG_PASS);
	assert.equal(two.keys.HARNESS_GEMINI_API_KEY, "k");
	assert.equal(antigravityPreflight(1, agPreflightFiles(), note, {}, BEFORE_END).note, null, "group 1 has no note");
	assert.deepEqual(notes, ["2"]);
	assert.throws(() => antigravityPreflight(1, agPreflightFiles({ keys: false }), note, {}, BEFORE_END), /missing in \S+\/\.env: HARNESS_GEMINI_API_KEY, HARNESS_GITHUB_TOKEN/);
	assert.throws(() => antigravityPreflight(1, agPreflightFiles({ probe: false }), note, {}, BEFORE_END), /pnpm trial:probe antigravity/);
});

test("an Antigravity stage gets group 1's note when the probe found the shell outside the repository", () => {
	const files = agPreflightFiles({ probe: { ...AG_PASS, noteGroup1: true } });
	assert.equal(antigravityPreflight(1, files, (g) => `note ${g}`, {}, BEFORE_END).note, "note 1");
});

test("an Antigravity stage refuses a probe that ruled the download route until it is built", () => {
	assert.throws(() => antigravityPreflight(1, agPreflightFiles({ probe: { ...AG_PASS, route: "download" } }), () => "n", {}, BEFORE_END), /download route.*task F1/);
	assert.throws(() => antigravityPreflight(1, agPreflightFiles({ probe: { ...AG_PASS, route: "self-hosted" } }), () => "n", {}, BEFORE_END), /self-hosted/);
});

test("antigravityPreflight refuses on GOOGLE_API_KEY before reading .env", () => {
	const missing = { env: "/nonexistent/.env", probe: "/nonexistent/p.json" };
	assert.throws(() => antigravityPreflight(1, missing, () => "n", { GOOGLE_API_KEY: "x" }, BEFORE_END), /GOOGLE_API_KEY/);
	assert.throws(() => antigravityPreflight(1, missing, () => "n", { GEMINI_API_KEY: "x" }, BEFORE_END), /GEMINI_API_KEY/);
	assert.throws(() => antigravityPreflight(1, missing, () => "n", {}, BEFORE_END), /no \.env/);
});

test("antigravityPreflight refuses on 2027-03-12, before reading .env", () => {
	const missing = { env: "/nonexistent/.env", probe: "/nonexistent/p.json" };
	assert.throws(() => antigravityPreflight(1, missing, () => "n", {}, new Date("2027-03-12T00:00:00Z")), /2027-03-12/);
	assert.throws(() => antigravityPreflight(1, agPreflightFiles(), () => "n", {}, new Date("2027-04-01T00:00:00Z")), /delete it/);
});

test("runSpentUsd adds the probe and every stage attempt's spend", () => {
	const kit = mkdtempSync(join(tmpdir(), "ag-spent-"));
	writeFileSync(join(kit, "spend-group-1-2026-12-12T13-00-00-000Z.json"), '{"costUsd":10,"setupCostUsd":0.5}\n');
	writeFileSync(join(kit, "spend-group-2-2026-12-12T14-00-00-000Z.json"), '{"costUsd":20.25,"setupCostUsd":0.25}\n');
	writeFileSync(join(kit, "spend-group-2-2026-12-12T15-00-00-000Z.json"), '{"costUsd":1}\n');
	writeFileSync(join(kit, "result-group-1.json"), '{"costUsd":10,"setupCostUsd":0.5}\n');
	writeFileSync(join(kit, "spend-broken.json"), "{not json");
	assert.equal(runSpentUsd(kit, 1.5), 33.5);
	assert.equal(runSpentUsd(join(kit, "none"), 1.5), 1.5);
});

test("a stage is refused when the run has spent $100", () => {
	assert.equal(runLimitRefusal(98.99), null);
	assert.match(runLimitRefusal(99.01) ?? "", /\$99\.01 of its \$100/);
	assert.match(runLimitRefusal(100) ?? "", /\$100\.00 of its \$100/);
	assert.match(runLimitRefusal(140) ?? "", /refused/);
});

// Task #169: a plain run's repository in the organization.
test("a plain run needs the organization and its token in .env", () => {
	const dir = mkdtempSync(join(tmpdir(), "plain-keys-"));
	const env = join(dir, ".env");
	writeFileSync(env, "HARNESS_GITHUB_TOKEN=t\nHARNESS_GITHUB_ORG=org\n");
	assert.deepEqual(plainGitHubKeys(env), { token: "t", org: "org" });
	writeFileSync(env, "HARNESS_GITHUB_ORG=org\n");
	assert.throws(() => plainGitHubKeys(env), /missing in \S+\/\.env: HARNESS_GITHUB_TOKEN/);
});

/** Stand-ins for GitHub that keep what was asked of them. */
function plainDeps(o: { pushFails?: (n: number) => boolean; ciFails?: boolean; ensureFails?: boolean } = {}) {
	const calls: string[] = [];
	const said: string[] = [];
	let pushes = 0;
	let head = "h1";
	const deps = {
		ensure: async (org: string, name: string) => {
			calls.push(`ensure ${org}/${name}`);
			if (o.ensureFails) throw new Error("gh said no");
			return "made" as const;
		},
		push: async (remote: string, url: string, token: string) => {
			pushes++;
			calls.push(`push ${remote} ${url} ${token}`);
			if (o.pushFails?.(pushes)) throw new Error("push failed");
			return head;
		},
		pushCi: async (folder: { dir: string }, url: string) => {
			calls.push(`ci ${folder.dir} ${url}`);
			if (o.ciFails) throw new Error("ci push failed");
		},
		head: async () => head,
		sleep: (ms: number, signal?: AbortSignal) => abortableSleep(Math.min(ms, 5), signal),
		say: (t: string) => void said.push(t),
	};
	return { deps, calls, said, setHead: (h: string) => void (head = h) };
}

const FOLDER = { runId: "cc-12", group: 3 as const, dir: "/runs/cc-12", repo: "/runs/cc-12/repo", remote: "/runs/cc-12/remote.git", config: "/runs/cc-12/config", logs: "/runs/cc-12/config/kit/logs" };

test("a plain stage makes its repository and pushes main before the agent starts, then pushes once more at the end", async () => {
	const t = plainDeps();
	const gh = await plainOnGitHub(FOLDER, "plain-claude-code", { token: "tok", org: "org" }, t.deps);
	after(() => gh.stop());
	assert.equal(gh.repoUrl, "https://github.com/org/plain-claude-code-cc-12");
	assert.deepEqual(t.calls.slice(0, 2), ["ensure org/plain-claude-code-cc-12", "push /runs/cc-12/remote.git https://github.com/org/plain-claude-code-cc-12 tok"]);
	t.setHead("h2");
	assert.equal(await gh.stop(), "h2", "the last push gives the head");
	assert.equal(t.calls.at(-1), "push /runs/cc-12/remote.git https://github.com/org/plain-claude-code-cc-12 tok");
});

test("a plain stage whose repository or first push fails stops before the agent starts", async () => {
	const start = async (deps: ReturnType<typeof plainDeps>["deps"]) => {
		const started = await plainOnGitHub(FOLDER, "plain-claude-code", { token: "t", org: "org" }, deps).catch((error: Error) => error);
		if (started instanceof Error) return started.message;
		await started.stop();
		return "the stage started";
	};
	assert.match(await start(plainDeps({ ensureFails: true }).deps), /gh said no/);
	assert.match(await start(plainDeps({ pushFails: (n) => n === 1 }).deps), /push failed/);
});

test("during a plain stage main follows the remote, and a failed push later doesn't stop the run", async () => {
	const t = plainDeps({ pushFails: (n) => n === 2 });
	const gh = await plainOnGitHub(FOLDER, "plain-claude-code", { token: "t", org: "org" }, t.deps);
	after(() => gh.stop());
	t.setHead("h2");
	await new Promise((r) => setTimeout(r, 60));
	const pushesBefore = t.calls.filter((c) => c.startsWith("push")).length;
	assert.ok(pushesBefore >= 3, `h2 was tried, failed once and pushed again (${pushesBefore} pushes)`);
	assert.ok(t.said.some((s) => /not pushed to GitHub: Error: push failed/.test(s)));
	assert.equal(await gh.stop(), "h2");
	const pushesAfterStop = t.calls.length;
	await new Promise((r) => setTimeout(r, 30));
	assert.equal(t.calls.length, pushesAfterStop, "nothing is pushed after stop");
});

test("a plain stage's last push that fails gives null and says why", async () => {
	let n = 0;
	const t = plainDeps({ pushFails: () => ++n > 1 });
	const gh = await plainOnGitHub(FOLDER, "plain-claude-code", { token: "t", org: "org" }, t.deps);
	after(() => gh.stop());
	assert.equal(await gh.stop(), null);
	assert.ok(t.said.some((s) => /main not pushed to GitHub at the end/.test(s)));
});

test("a plain stage's CI pushes its results after each job, and a failed results push is said, not thrown", async () => {
	const t = plainDeps({ ciFails: true });
	const gh = await plainOnGitHub(FOLDER, "plain-claude-code", { token: "t", org: "org" }, t.deps);
	after(() => gh.stop());
	assert.equal(gh.ci(undefined), undefined, "no CI in groups 1 and 2");
	const result = { head: "h1", ok: true } as never;
	const ci = gh.ci({ run: async () => result });
	assert.ok(ci);
	assert.equal(await ci.run("h1"), result);
	assert.ok(t.calls.includes("ci /runs/cc-12 https://github.com/org/plain-claude-code-cc-12"));
	assert.ok(t.said.some((s) => /ci results not pushed/.test(s)));
	assert.equal(ci.resultsAt, undefined, "the agent still reads the results folder beside its run");
	await gh.stop();
});

test("runStage sends agentcore to the AgentCore stage, whose preflight refuses a change before it makes anything", async () => {
	await assert.rejects(runStage("agentcore", "change", "x"), /a change on the AgentCore harness isn't built/);
});
