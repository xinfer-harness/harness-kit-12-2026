// pnpm trial:run <agent> <1|2|request|3> <runId>: one unattended run of one group. Start it detached (setsid nohup ...):
// it can take 16 hours. Group 1 makes the run's folder; group 2 continues the same folder with the group 2 goal, and the
// request for room voice continues it after group 2 with docs/request.md and its goal. A change (task #163) starts a new
// run from a kept run's code with pnpm trial:change (change.ts), which makes its folder and runs it through runStage.
// The kit's own files go in the run's config/kit/, which the agent can't read: the bars results and the run result.
// A managed-agents or openai-agents run works on a private GitHub repository, which the kit mirrors into the run's
// remote.git before each check (github-mirror.ts), so the bars, the CI and the scoring read the same remote as for a
// plain run. The two hosted harnesses share that stage and differ only in their preflight and adapter. A plain run's
// agent pushes to the local remote.git, and the kit pushes its main and CI results to a private repository in the same
// organization (task #169, plainOnGitHub), so the token never goes into the sandbox. An agentcore run keeps its code in
// the mirror and moves it in and out of AWS's sandbox through the command channel (ac-run.ts).
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { exec } from "../lib/exec.ts";
import { AG_AGENT, AG_MODEL, agEnvRefusal, keyEndRefusal, realAgApi } from "./ag-client.ts";
import { agEnvironment, agTokenForms, setupScript } from "./ag-env.ts";
import { RUN_LIMIT_USD, recountCapped, runAntigravity } from "./antigravity.ts";
import { type Bars, missedBars } from "./bars.ts";
import { type CiRunner, watchPushes } from "./ci.ts";
import { BREAKTEST_PASS } from "./breaktest.ts";
import { environmentNote, MODEL, realSpawn, runClaudeCode } from "./claude-code.ts";
import { readDocs } from "./docs-commit.ts";
import { createRunRepo, ensureRunRepo, fetchMain, fetchWithRetry, headOf, mirrorPushes, oneAtATime, pushCiResults, pushFromRemote, pushMain, runRepoUrl } from "./github-mirror.ts";
import { fileStem, type Group, hasAccounts, parseGroup, usesCompose } from "./group.ts";
import { AG_KEYS, AG_PROBE_PASS, ENV_FILE, GITHUB_KEYS, MA_KEYS, MA_PROBE_PASS, MA_SETUP_FILE, OA_KEYS, OA_PROBE_PASS, OA_SETUP_FILE, readHarnessEnv } from "./harness-env.ts";
import { realMaApi } from "./ma-client.ts";
import { runManagedAgents } from "./managed-agents.ts";
import { OA_MODEL, openAiEnvRefusal, realOaApi } from "./oa-client.ts";
import { oaEnvironment, type PushForm } from "./oa-probe.ts";
import { runOpenAiAgents } from "./openai-agents.ts";
import { folderFor, LIMITS, prepareRun, type RunFolder } from "./run-folder.ts";
import { abortableSleep, barsOnRemote, remoteHead, runCi, say } from "./run-helpers.ts";

const CLAUDE = join(homedir(), ".local", "bin", "claude");
const TOKEN = join(homedir(), ".config", "ai-native-harness", "claude-oauth-token");

export { abortableSleep, barsCopy, barsOnRemote, remoteHead, runCi, say } from "./run-helpers.ts";

/** Why a plain run may not start yet, or null. The break test must have passed on the installed Claude Code version,
 * and from group 2 on its Postgres probe must have worked too: group 1 uses no database. */
export function breaktestRefusal(pass: { claudeVersion?: string; postgres?: boolean } | null, version: string, group: Group): string | null {
	if (pass?.claudeVersion !== version) return `the break test hasn't passed on Claude Code ${version}: run pnpm trial:breaktest first`;
	if (hasAccounts(group) && pass.postgres !== true) return `${fileStem(group)} needs a break test in which Postgres worked from inside the sandbox`;
	return null;
}

/** The installed Claude Code version, such as 2.1.339. */
export async function claudeVersion(): Promise<string> {
	return (await exec(CLAUDE, ["--version"])).stdout.trim().split(" ")[0];
}

async function main() {
	const [agent, groupText, runId] = process.argv.slice(2);
	const group = parseGroup(groupText);
	if (!agent || group === null || !runId) throw new Error("usage: pnpm trial:run <plain-claude-code|managed-agents|openai-agents|antigravity|agentcore> <1|2|request|3> <runId>");
	if (group === "change") throw new Error("a change starts with pnpm trial:change <agent> <base> <target>, which names its run");
	await runStage(agent, group, runId);
}

/** One stage of one run, on any of the four harnesses. `prepare` makes a new run's folder, as a change's from its base
 * (change.ts); without it, group 1 makes its folder from the product documents and a later group continues it. */
export async function runStage(agent: string, group: Group, runId: string, prepare?: () => Promise<RunFolder>): Promise<void> {
	if (agent === "managed-agents" || agent === "openai-agents" || agent === "antigravity") return runRemote(agent, group, runId, prepare);
	// AgentCore (task #166) loads only when asked for, which keeps the AWS SDK out of the other runs. It must not import
	// values from this file: see run-helpers.ts.
	if (agent === "agentcore") {
		if (prepare) throw new Error("a change on the AgentCore harness isn't built: run its stages with pnpm trial:run agentcore");
		return (await import("./ac-run.ts")).runAgentCoreStage(group, runId);
	}
	if (agent !== "plain-claude-code") throw new Error(`${agent}: only plain-claude-code, managed-agents, openai-agents, antigravity and agentcore are built in this kit so far`);
	if (!existsSync(TOKEN)) throw new Error(`no login token at ${TOKEN}: run claude setup-token first (docs/SETUP.md)`);
	const version = await claudeVersion();
	const passed = existsSync(BREAKTEST_PASS) ? (JSON.parse(readFileSync(BREAKTEST_PASS, "utf8")) as { claudeVersion?: string; postgres?: boolean }) : null;
	const refusal = breaktestRefusal(passed, version, group);
	if (refusal) throw new Error(refusal);
	const keys = plainGitHubKeys();
	const folder = await (prepare ? prepare() : prepareRun(agent, runId, group));
	const github = await plainOnGitHub(folder, agent, keys);
	const kit = join(folder.config, "kit");
	mkdirSync(kit, { recursive: true });
	const startedAt = new Date().toISOString();
	say(`run ${agent}/${runId} group ${group} in ${folder.dir}, Claude Code ${version}`);
	let checks = 0;
	const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
	// Group 3: the kit is the agent's CI while the run goes on (ci.ts).
	const ci = github.ci(usesCompose(group) ? runCi(folder) : undefined);
	let running = true;
	const watcher = ci
		? watchPushes({ head: () => remoteHead(folder), runner: ci, sleep, stopped: () => !running, say }).catch((error) => say(`ci watcher stopped: ${String(error).slice(0, 200)}`))
		: Promise.resolve();
	const result = await runClaudeCode(folder, LIMITS[group], {
		spawn: realSpawn,
		clock: { now: () => Date.now() },
		sleep,
		bars: (f) => barsOnRemote(f, ++checks, ci),
		token: readFileSync(TOKEN, "utf8").trim(),
		claude: CLAUDE,
		say,
	});
	running = false;
	await watcher;
	const pushedHead = await github.stop();
	const head = await remoteHead(folder);
	const record = { agent, runId, group, claudeVersion: version, model: MODEL, head, repoUrl: github.repoUrl, pushedHead, docsCommit: readDocs(folder), startedAt, endedAt: new Date().toISOString(), ...result };
	writeFileSync(join(kit, `result-${fileStem(group)}.json`), `${JSON.stringify(record, null, 2)}\n`);
	say(`done: ${result.stoppedBy}, ${(result.activeMs / 3_600_000).toFixed(2)} h, $${result.costUsd.toFixed(2)}, ${result.restarts} restarts, head ${head.slice(0, 8)}`);
}

/** A plain run's token and organization, read from .env without loading it into the process's environment (task #169). */
export function plainGitHubKeys(file = ENV_FILE): { token: string; org: string } {
	const keys = readHarnessEnv(file, GITHUB_KEYS);
	return { token: keys.HARNESS_GITHUB_TOKEN, org: keys.HARNESS_GITHUB_ORG };
}

/** What plainOnGitHub uses of GitHub and the run, so tests can stand in for them. */
export interface PlainGitHubDeps {
	ensure: (org: string, name: string) => Promise<"made" | "there">;
	push: (remote: string, url: string, token: string) => Promise<string>;
	pushCi: (folder: Pick<RunFolder, "dir">, url: string, token: string) => Promise<void>;
	head: (folder: RunFolder) => Promise<string>;
	sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
	say: (text: string) => void;
}

const realPlainDeps = (): PlainGitHubDeps => ({ ensure: ensureRunRepo, push: pushFromRemote, pushCi: pushCiResults, head: (folder) => headOf(folder.remote), sleep: abortableSleep, say });

/**
 * A plain run's private repository in the organization (task #169, design 2026-12-12-harness-trial-plain-runs-on-github).
 * Before the agent starts, the repository is made if it isn't there and gets main; a failure there stops the stage.
 * While the run goes on, main follows the run's remote every minute, and in group 3 the CI results follow each job.
 * `stop` ends that and pushes main once more, giving the head pushed or null. Failures after the start are said, and
 * don't stop the run.
 */
export async function plainOnGitHub(folder: RunFolder, agent: string, keys: { token: string; org: string }, deps: PlainGitHubDeps = realPlainDeps()) {
	const repoUrl = runRepoUrl(keys.org, agent, folder.runId);
	const made = await deps.ensure(keys.org, `${agent}-${folder.runId}`);
	// The loop's pushes, the last one and a CI job's results never run at once.
	const push = oneAtATime(() => deps.push(folder.remote, repoUrl, keys.token));
	const pushCi = oneAtATime(() => deps.pushCi(folder, repoUrl, keys.token));
	const first = await push();
	deps.say(`main ${first.slice(0, 8)} pushed to ${repoUrl}${made === "made" ? ", made for this run" : ""}`);
	const stopping = new AbortController();
	let running = true;
	const loop = mirrorPushes({ head: () => deps.head(folder), push, sleep: (ms) => deps.sleep(ms, stopping.signal), stopped: () => !running, say: deps.say });
	let ended: Promise<string | null> | null = null;
	const end = async (): Promise<string | null> => {
		running = false;
		stopping.abort();
		await loop;
		try {
			return await push();
		} catch (error) {
			deps.say(`main not pushed to GitHub at the end: ${String(error).slice(0, 300)}; pnpm trial:github pushes it later`);
			return null;
		}
	};
	return {
		repoUrl,
		ci(base: CiRunner | undefined): CiRunner | undefined {
			if (!base) return undefined;
			return {
				...base,
				run: async (head) => {
					const result = await base.run(head);
					await pushCi().catch((error) => deps.say(`ci results not pushed to GitHub: ${String(error).slice(0, 200)}`));
					return result;
				},
			};
		},
		/** Ends the pushes during the run and pushes main once more; a second call gives the first call's answer. */
		stop(): Promise<string | null> {
			ended ??= end();
			return ended;
		},
	};
}
/** A remote run's bars: GitHub's main comes into the mirror first. A main that is gone is a missed bar. A GitHub that
 * three tries a minute apart can't reach gives bars marked unchecked, which the adapter checks again before it counts
 * them missed. The check doesn't run on a mirror that wasn't brought up to date. */
export async function fetchedBars(fetch: () => Promise<string | null>, sleep: (ms: number) => Promise<void>, check: () => Promise<Bars>): Promise<Bars> {
	const fetched = await fetchWithRetry(fetch, sleep, 3, say);
	const miss = fetched === "unreachable" ? "the kit couldn't fetch main from GitHub" : fetched === null ? "there is no main on GitHub" : null;
	if (!miss) return check();
	if (fetched === "unreachable") {
		say(`bars not checked: ${miss}`);
		return { ...missedBars(miss), unchecked: miss };
	}
	say(`bars missed: ${miss}`);
	return missedBars(miss);
}

/** What a Managed Agents stage needs before it may make anything: the keys, the agent's setup, the probe's pass and,
 * from group 2, the environment note. Each one missing refuses the stage here, with nothing made yet. */
export function managedPreflight(
	group: Group,
	files = { env: ENV_FILE, setup: MA_SETUP_FILE, probe: MA_PROBE_PASS },
	note: (group: Group) => string = (g) => environmentNote(g, "managed-agents"),
) {
	const keys = readHarnessEnv(files.env, MA_KEYS);
	if (!existsSync(files.setup)) throw new Error(`no Managed Agents setup at ${files.setup}: run pnpm trial:ma-setup first`);
	if (!existsSync(files.probe)) throw new Error("the Managed Agents probe hasn't passed: run pnpm trial:probe managed-agents first");
	const { agentId, environmentId } = JSON.parse(readFileSync(files.setup, "utf8")) as { agentId: string; environmentId: string };
	return { keys, agentId, environmentId, note: hasAccounts(group) ? note(group) : null };
}

/** What an OpenAI Agents API stage needs before it may make anything (task #144): no OPENAI_ variable in the kit's
 * environment, which the SDK would read by itself, checked first; then the keys, the vault, the probe's pass and, from
 * group 2, the environment note. */
export function openAiPreflight(
	group: Group,
	files = { env: ENV_FILE, setup: OA_SETUP_FILE, probe: OA_PROBE_PASS },
	note: (group: Group) => string = (g) => environmentNote(g, "openai-agents"),
	env: NodeJS.ProcessEnv = process.env,
) {
	const refusal = openAiEnvRefusal(env);
	if (refusal) throw new Error(refusal);
	const keys = readHarnessEnv(files.env, OA_KEYS);
	if (!existsSync(files.setup)) throw new Error(`no OpenAI Agents API vault at ${files.setup}: run pnpm trial:oa-setup first`);
	if (!existsSync(files.probe)) throw new Error("the OpenAI Agents API probe hasn't passed: run pnpm trial:probe openai-agents first");
	const { vaultId } = JSON.parse(readFileSync(files.setup, "utf8")) as { vaultId: string };
	const { form } = JSON.parse(readFileSync(files.probe, "utf8")) as { form: PushForm };
	return { keys, vaultId, pass: { form }, note: hasAccounts(group) ? note(group) : null };
}

/** What an Antigravity stage reads from the probe's pass (task #167): the route for the code, whether the usage's input
 * count already holds the tool-use tokens, whether group 1 needs a note and the note an idle-stop line, and the probe's
 * cost, which counts toward the run's $100. */
export type AgPass = { route: "git" | "download" | "self-hosted"; toolUseInInput: boolean; noteGroup1: boolean; idleNote: boolean; costUsd: number };

/** What an Antigravity stage needs before it may make anything (task #167; design 2026-12-12, section 6): no variable
 * Google's tools read by themselves and a key before its end date, both checked first; then the keys, the probe's pass
 * and, from group 2 or when the probe found the shell outside the repository, the environment note. Only the route
 * through GitHub is built: the download route waits for plan task F1, and the self-hosted one for a plan of its own. */
export function antigravityPreflight(
	group: Group,
	files = { env: ENV_FILE, probe: AG_PROBE_PASS },
	note: (group: Group) => string = (g) => environmentNote(g, "antigravity"),
	env: NodeJS.ProcessEnv = process.env,
	now: Date = new Date(),
) {
	const refusal = agEnvRefusal(env) ?? keyEndRefusal(now);
	if (refusal) throw new Error(refusal);
	const keys = readHarnessEnv(files.env, AG_KEYS);
	if (!existsSync(files.probe)) throw new Error("the Antigravity probe hasn't passed: run pnpm trial:probe antigravity first");
	const pass = JSON.parse(readFileSync(files.probe, "utf8")) as AgPass;
	if (pass.route === "download") throw new Error("the probe ruled the download route, which isn't built yet: build plan task F1 first");
	if (pass.route !== "git") throw new Error(`the probe ruled the ${pass.route} route: approach B needs a plan and a break test of its own`);
	return { keys, pass, note: hasAccounts(group) || (group === 1 && pass.noteGroup1) ? note(group) : null };
}

/** What an Antigravity run has spent: the probe's cost and what every stage attempt wrote to its spend file, including
 * attempts that ended in an error. A file that isn't JSON counts nothing. */
export function runSpentUsd(kitDir: string, probeCostUsd: number): number {
	const finite = (n: unknown) => (typeof n === "number" && Number.isFinite(n) ? n : 0);
	let cents = Math.round(finite(probeCostUsd) * 100);
	const names = existsSync(kitDir) ? readdirSync(kitDir).filter((name) => /^spend-.*\.json$/.test(name)) : [];
	for (const name of names) {
		try {
			const spend = JSON.parse(readFileSync(join(kitDir, name), "utf8")) as { costUsd?: unknown; setupCostUsd?: unknown };
			cents += Math.round(finite(spend.costUsd) * 100) + Math.round(finite(spend.setupCostUsd) * 100);
		} catch {}
	}
	return cents / 100;
}

/** Refuses a stage once less than $1 of the run's $100 is left, the least a turn may start with. */
export function runLimitRefusal(spentUsd: number): string | null {
	if (RUN_LIMIT_USD - spentUsd >= 1) return null;
	return `the run has spent $${spentUsd.toFixed(2)} of its $${RUN_LIMIT_USD} limit, with under $1 left: the stage is refused`;
}

type RemoteAgent = "managed-agents" | "openai-agents" | "antigravity";

/** The names a remote stage's result record carries. */
export function remoteRecordNames(agent: RemoteAgent): { harness: string; model: string } {
	if (agent === "managed-agents") return { harness: "managed-agents-2026-04-01", model: MODEL };
	return agent === "openai-agents" ? { harness: "openai-agents-v1", model: OA_MODEL } : { harness: AG_AGENT, model: AG_MODEL };
}

/** One stage on a hosted harness (design 2026-12-11, sections 3, 4, 6 and 7). It checks the keys, the setup and the
 * probe's pass before it makes anything. Group 1 and a change make the run's GitHub repository and push the start to it;
 * a later group fetches the agent's main into the mirror first, commits the goal on top, and pushes it. */
async function runRemote(agent: RemoteAgent, group: Group, runId: string, prepare?: () => Promise<RunFolder>) {
	const pre =
		agent === "managed-agents"
			? { kind: agent, ...managedPreflight(group) }
			: agent === "openai-agents"
				? { kind: agent, ...openAiPreflight(group) }
				: { kind: agent, ...antigravityPreflight(group) };
	// The run's $100 limit is checked before anything is made on GitHub or Google.
	let runSpentCents = 0;
	if (pre.kind === "antigravity") {
		const kitDir = join(folderFor(agent, runId, group).config, "kit");
		// A turn an earlier stage counted at its cap gets its real cost once Google gives it; the read makes nothing.
		const api = realAgApi(pre.keys.HARNESS_GEMINI_API_KEY, { hide: agTokenForms(pre.keys.HARNESS_GITHUB_TOKEN) });
		for (const line of await recountCapped(kitDir, api, pre.pass.toolUseInInput)) say(`recounted: ${line}`);
		const spent = runSpentUsd(kitDir, pre.pass.costUsd);
		const refusal = runLimitRefusal(spent);
		if (refusal) throw new Error(refusal);
		runSpentCents = Math.round(spent * 100);
	}
	const { keys, note } = pre;
	const token = keys.HARNESS_GITHUB_TOKEN;
	const repoUrl = runRepoUrl(keys.HARNESS_GITHUB_ORG, agent, runId);
	// The CI watcher and the bars both fetch into the mirror: one fetch at a time keeps them off its ref lock.
	const fetchHead = oneAtATime((folder: RunFolder) => fetchMain(folder.remote, repoUrl, token, say));
	let folder: RunFolder;
	if (group === 1 || prepare) {
		folder = await (prepare ? prepare() : prepareRun(agent, runId, group));
		// An Antigravity run's repository gets GitHub Actions off, as a plain run's does (task #169).
		if (agent === "antigravity") await ensureRunRepo(keys.HARNESS_GITHUB_ORG, `${agent}-${runId}`);
		else await createRunRepo(keys.HARNESS_GITHUB_ORG, `${agent}-${runId}`);
	} else {
		const known = folderFor(agent, runId, group);
		if (!existsSync(known.remote)) throw new Error(`no group 1 run at ${known.dir}`);
		const fetched = await fetchWithRetry(() => fetchHead(known), abortableSleep, 3, say);
		if (fetched === "unreachable" || fetched === null) throw new Error(`can't continue ${runId}: ${fetched === null ? "GitHub has no main" : "GitHub can't be reached"}`);
		folder = await prepareRun(agent, runId, group, { syncRepo: true });
	}
	await pushMain(folder.remote, repoUrl, token);
	const kit = join(folder.config, "kit");
	mkdirSync(kit, { recursive: true });
	const startedAt = new Date().toISOString();
	say(`run ${agent}/${runId} group ${group} in ${folder.dir}, ${repoUrl}`);
	let checks = 0;
	// Group 3: the kit is the agent's CI. It polls GitHub, and after each job it pushes the results to the branch
	// ci-results, where the agent reads them (section 6).
	const base = usesCompose(group) ? runCi(folder) : undefined;
	const ci: CiRunner | undefined = base && {
		run: async (head) => {
			const result = await base.run(head);
			await pushCiResults(folder, repoUrl, token).catch((error) => say(`ci results not pushed: ${String(error).slice(0, 200)}`));
			return result;
		},
		resultsAt: "latest.json on the branch ci-results",
	};
	let running = true;
	const watcher = ci
		? watchPushes({ head: () => fetchHead(folder), runner: ci, sleep: abortableSleep, stopped: () => !running, pollMs: 30_000, say }).catch((error) => say(`ci watcher stopped: ${String(error).slice(0, 200)}`))
		: Promise.resolve();
	const bars = (f: RunFolder) => fetchedBars(() => fetchHead(f), abortableSleep, () => barsOnRemote(f, ++checks, ci));
	const common = { note, clock: { now: () => Date.now() }, sleep: abortableSleep, bars, say };
	const result =
		pre.kind === "managed-agents"
			? await runManagedAgents(folder, LIMITS[group], { ...common, api: realMaApi(pre.keys.HARNESS_ANTHROPIC_API_KEY), agentId: pre.agentId, environmentId: pre.environmentId, repoUrl, githubToken: token })
			: pre.kind === "openai-agents"
				? await runOpenAiAgents(folder, LIMITS[group], { ...common, api: realOaApi(pre.keys.HARNESS_OPENAI_API_KEY), environment: oaEnvironment(pre.pass, repoUrl), vaultId: pre.vaultId })
				: await runAntigravity(folder, LIMITS[group], {
						...common,
						api: realAgApi(pre.keys.HARNESS_GEMINI_API_KEY, { hide: agTokenForms(token) }),
						environment: agEnvironment(repoUrl, token, setupScript()),
						runSpentCents,
						toolUseInInput: pre.pass.toolUseInInput,
					});

	running = false;
	await watcher;
	if ((await fetchWithRetry(() => fetchHead(folder), abortableSleep, 3, say)) === "unreachable") say("GitHub can't be reached: the head is the last one fetched");
	const head = await remoteHead(folder);
	const record = { agent, runId, group, ...remoteRecordNames(agent), repoUrl, head, docsCommit: readDocs(folder), startedAt, endedAt: new Date().toISOString(), ...result };
	writeFileSync(join(kit, `result-${fileStem(group)}.json`), `${JSON.stringify(record, null, 2)}\n`);
	say(`done: ${result.stoppedBy}, ${(result.activeMs / 3_600_000).toFixed(2)} h, $${result.costUsd.toFixed(2)}, ${result.restarts} restarts, head ${head.slice(0, 8)}`);
}

if (process.argv[1] === import.meta.filename) await main();
