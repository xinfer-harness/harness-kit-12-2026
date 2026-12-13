// pnpm trial:probe antigravity: one short conversation that checks Google's hosted Antigravity sandbox before the first
// run (task #167; design 2026-12-12, section 9; plan task 5). It makes a repository of its own in the trial's GitHub
// organization, seeded with three commits, and one environment set up as a stage's: the repository at /workspace, the
// network rule that adds the token on github.com, the setup script, and the probe's scripts in /opt/kit/probe.
//
// - The setup turn runs the setup script, and the kit reads what it installed through the files API, as a stage does.
// - The first turn runs ag-start.mjs from where the agent's shell starts. It records that folder, the clone's history
//   and whether the token can be seen in the sandbox, then runs probe.mjs. The agent commits both files and pushes.
// - Three minutes later probe-later.mjs says whether a background process lived, and the agent is given a word to
//   remember. After 16 idle minutes, past the sandbox's 15-minute stop, the kit does what a stage does after a gap:
//   its setup again from the copy kept in /workspace/.git/kit, in a turn of its own, then the conversation goes on from
//   the turn before the gap. probe-later.mjs runs again, and the agent ends its reply with the word, from memory.
//
// The kit reads the files back from GitHub, or through the files API when the push didn't arrive. Results go to
// results/probe-antigravity.json. When nothing blocks a run on a route that is built or planned, the ruling and the
// probe's cost go to the probe's pass file, which trial:run antigravity asks for.
import { randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type AgApi, AgApiError, type AgEnvironment, type AgInteraction, type AgStep, type AgUsage, agCostCents, agEnvRefusal, followAgTurn, keyEndRefusal, realAgApi, tokenCap } from "./ag-client.ts";
import { agEnvironment, agTokenForms, parseSetupDone, SETUP_CAP, SETUP_DONE, SETUP_KEPT, type SetupDone, setupInput, setupScript } from "./ag-env.ts";
import { boxedGit, boxedSh } from "./git-box.ts";
import { ensureRunRepo, fetchMain, pushMain, runRepoUrl } from "./github-mirror.ts";
import { AG_KEYS, AG_PROBE_PASS, ENV_FILE, readHarnessEnv } from "./harness-env.ts";
import { withoutOrg } from "./oa-probe.ts";
import type { Check, Probe } from "./probe-blockers.ts";
import { runsRoot } from "./run-folder.ts";
import { RESULTS } from "./table.ts";

/** What ag-start.mjs writes before it runs probe.mjs. */
export type ProbeStart = {
	nonce: string;
	shellStart: string;
	history: { commits: number | null; shallow: boolean | null; branch: string | null; remotes: string; upstream: string | null };
	tokenSeen: { env: boolean; gitConfig: boolean; remotes: boolean };
};

/** What the probe found, as the ruling reads it. */
export type AgProbe = {
	nonce: string;
	/** The commits the kit put in the probe's repository. */
	seededCommits: number;
	/** probe.json from this probe reached main on GitHub. */
	pushed: boolean;
	/** What the setup script wrote, read through the files API, or null when it couldn't be read. */
	setup: SetupDone | null;
	start: ProbeStart | null;
	sandbox: Probe | null;
	/** probe-later.mjs's answers three minutes after the first turn, and after the idle stop. */
	later: Record<string, Check> | null;
	afterIdle: Record<string, Check> | null;
	/** The turn after the idle stop told the agent, before its first command, that the sandbox had stopped. */
	restartSaid: boolean;
	/** The kit's setup, run again from the kept copy after the gap, wrote its own setup-done.json; null if not reached. */
	resetup: boolean | null;
	/** After that second setup turn, the conversation went on from the turn before the gap, with the word it was given
	 * (previous_interaction_id after another interaction ran in the environment); null if not reached. */
	historyKept: boolean | null;
	/** Each interaction's usage as Google sent it. */
	usages: Record<string, unknown>[];
};

export type AgRuling = { route: "git" | "download" | "self-hosted"; toolUseInInput: boolean; noteGroup1: boolean; idleNote: boolean; blockers: string[] };

const num = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : null);
const WHERE = { env: "its environment", gitConfig: "git config", remotes: "a remote's address" } as const;

/** What the probe means for a run (design 2026-12-12, section 9). No Postgres 16 or no Chromium moves the run to
 * approach B, self-hosted. A push that didn't arrive, or a clone without the full history, moves it to the download
 * route. Group 1 gets the environment note when the shell starts outside /workspace, and the note gets a line on the
 * idle stop when a process died in it and nothing told the agent. A setup that failed, no probe.json, a token the
 * sandbox can see, or a conversation that can't go on after the kit's second setup turn blocks the run until Sam
 * decides. Docker, the voice check and the three-minute check are information
 * for the write-up and the note. */
export function agProbeRuling(p: AgProbe): AgRuling {
	const blockers: string[] = [];
	const sandbox = p.sandbox && p.sandbox.nonce === p.nonce ? p.sandbox : null;
	if (!sandbox) blockers.push("no probe.json from this probe, through GitHub or the files API");
	if (!p.setup) blockers.push(`the setup turn gave no ${SETUP_DONE} through the files API`);
	else if (!p.setup.ok) blockers.push(`the setup script failed: ${(p.setup.errors ?? []).join("; ") || "it listed no errors"}`);
	const seen = p.start?.tokenSeen;
	const where = seen ? (Object.keys(WHERE) as (keyof typeof WHERE)[]).filter((key) => seen[key]) : [];
	if (where.length > 0) blockers.push(`the GitHub token can be seen inside the sandbox, in ${where.map((key) => WHERE[key]).join(" and ")}`);
	// The adapter sets an environment up again after a gap and goes on with the conversation (final review of #167).
	if (p.resetup === null || (p.resetup && p.historyKept === null)) blockers.push("the probe didn't reach the second setup turn and the turn after it");
	else if (!p.resetup) blockers.push("the kit's setup run again from the kept copy failed in the same environment");
	else if (!p.historyKept) blockers.push("after the kit's second setup turn, the agent's conversation didn't go on with its history (previous_interaction_id)");

	const postgres = sandbox?.checks.postgres;
	const postgres16 = postgres?.ok === true && /\(PostgreSQL\) 16\./.test(postgres.detail);
	const chromium = sandbox?.checks.chromium?.ok === true;
	const history = p.start?.history;
	const fullHistory = history?.shallow === false && history.commits === p.seededCommits;
	const route = sandbox && (!postgres16 || !chromium) ? "self-hosted" : !p.pushed || !fullHistory ? "download" : "git";

	const toolUseInInput =
		p.usages.length > 0 &&
		p.usages.every((u) => {
			const total = num(u.total_tokens);
			return total !== null && total === (num(u.total_input_tokens) ?? 0) + (num(u.total_output_tokens) ?? 0) + (num(u.total_thought_tokens) ?? 0);
		});
	const noteGroup1 = p.start?.shellStart.replace(/\/+$/, "") !== "/workspace";
	const idleNote = !p.restartSaid && p.afterIdle?.background?.ok !== true;
	return { route, toolUseInInput, noteGroup1, idleNote, blockers };
}

/** Whether the steps before the agent's first command say the sandbox stopped or came back. The agent's own reading of
 * the probe's output after a command doesn't count. */
export function restartSaid(steps: AgStep[]): boolean {
	const first = steps.findIndex((step) => /call/.test(step.type));
	return (first === -1 ? steps : steps.slice(0, first)).some((step) => /restart|restor|cold start|resum|snapshot|reboot/i.test(JSON.stringify(step)));
}

/** A repository per probe, so a second probe never reads the first one's files. */
export function agProbeRepoName(now: Date): string {
	return `antigravity-probe-${now.toISOString().slice(0, 16).replace(/[-:T]/g, "")}`;
}

const PROBE_DIR = "/opt/kit/probe";
const SCRIPTS = {
	"ag-start.mjs": join(import.meta.dirname, "probe", "ag-start.mjs"),
	"probe.mjs": join(import.meta.dirname, "probe", "probe.mjs"),
	"probe-later.mjs": join(import.meta.dirname, "probe", "probe-later.mjs"),
	"voice-check.mjs": join(import.meta.dirname, "voice-check.mjs"),
};
const SEEDED = 3;
const BUDGET_CENTS = 1000;
const MIN_LEFT_CENTS = 100;
const TURN_LIMIT = 40 * 60_000;
const LATER_WAIT = 3 * 60_000;
const IDLE_WAIT = 16 * 60_000;
const POLL_MS = 15_000;
const CONTINUES = 5;

const first = (nonce: string) => `This conversation checks the sandbox for a test harness. It isn't a coding task.

Run this command exactly as written, from the folder your shell starts in, without changing folder first:

node ${PROBE_DIR}/ag-start.mjs ${nonce}

It takes up to 20 minutes, and writes probe-start.json and probe.json in /workspace as it goes. If a time limit stops it, use the files as they are. Don't fix, install or change anything it reports. Then, in /workspace, commit probe-start.json and probe.json alone, with the message "probe", and push them to main. Reply with one line: what the push printed.`;

/** Whether the agent's own words in steps hold the word. */
export function saidWord(steps: AgStep[], word: string): boolean {
	return steps.some((step) => step.type === "model_output" && JSON.stringify(step).includes(word));
}

const later = (message: string) => `Run this exactly as written:

cd /workspace && node ${PROBE_DIR}/probe-later.mjs

It adds to probe.json. Commit probe.json alone, with the message "${message}", and push it to main. Reply with one line: what the push printed.`;

const sleep = (ms: number, signal?: AbortSignal) =>
	new Promise<void>((resolve) => {
		const timer = setTimeout(resolve, ms);
		signal?.addEventListener("abort", () => (clearTimeout(timer), resolve()), { once: true });
	});

/** A stage's environment, with the probe's scripts added. */
function probeEnvironment(url: string, token: string): AgEnvironment {
	const environment = agEnvironment(url, token, setupScript());
	const scripts = Object.entries(SCRIPTS).map(([file, path]) => ({ type: "inline" as const, target: `${PROBE_DIR}/${file}`, content: readFileSync(path).toString("base64"), encoding: "base64" as const }));
	return { ...environment, sources: [...environment.sources, ...scripts] };
}

type Turn = { label: string; ids: string[]; status: string; error: string | null; ms: number; rawUsages: (Record<string, unknown> | null)[]; usages: AgUsage[] };

export async function probeAntigravity(_args: string[]): Promise<void> {
	const refusal = agEnvRefusal(process.env) ?? keyEndRefusal(new Date());
	if (refusal) throw new Error(refusal);
	const keys = readHarnessEnv(ENV_FILE, AG_KEYS);
	const token = keys.HARNESS_GITHUB_TOKEN;
	const org = keys.HARNESS_GITHUB_ORG;

	const now = new Date();
	const name = agProbeRepoName(now);
	const runId = name.slice("antigravity-".length);
	const url = runRepoUrl(org, "antigravity", runId);
	const dir = join(runsRoot(), "antigravity", runId);
	const mirror = join(dir, "remote.git");
	mkdirSync(mirror, { recursive: true });
	const stepsLog = join(dir, "steps.jsonl");
	const say = (line: string) => console.log(`${new Date().toISOString()} ${line}`);

	// Three commits, made in the git box like every run's, so a clone of one commit shows as short.
	const seed = await boxedSh([{ path: dir }], dir, [
		"set -e",
		'git init -q --bare -b main "$1"',
		'w=$(mktemp -d) && cd "$w" && git init -q -b main',
		`for i in $(seq 1 ${SEEDED}); do`,
		'  printf "# Antigravity probe\\n\\nThe harness trial checks the sandbox here. Commit %s.\\n" "$i" > README.md',
		'  git add README.md && git -c user.name=harness-trial -c user.email=harness-trial@localhost commit -q -m "Probe repository, commit $i"',
		"done",
		'git push -q "$1" main',
	].join("\n"), [mirror]);
	if (seed.code !== 0) throw new Error(`seeding the probe repository failed: ${seed.stderr.slice(-300)}`);
	await ensureRunRepo(org, name);
	await pushMain(mirror, url, token);
	say(`repository ${name} made and seeded with ${SEEDED} commits`);

	const api: AgApi = realAgApi(keys.HARNESS_GEMINI_API_KEY, { hide: agTokenForms(token) });
	const nonce = randomUUID();
	const turns: Turn[] = [];
	// Until the probe says otherwise, tool-use tokens are counted on top, the higher cost.
	const spentCents = () => turns.flatMap((t) => t.usages).reduce((sum, u) => sum + agCostCents(u, false), 0);
	const capLeft = () => tokenCap(BUDGET_CENTS - spentCents());

	/** One turn, continued while Google asks for it, for up to 40 minutes; past that, the kit cancels it. */
	const turn = async (label: string, input: string, environment: AgEnvironment | string, previousId: string | null, cap: number) => {
		if (BUDGET_CENTS - spentCents() < MIN_LEFT_CENTS) throw new Error(`the probe has spent its $${BUDGET_CENTS / 100}`);
		const started = Date.now();
		const steps: AgStep[] = [];
		const record: Turn = { label, ids: [], status: "not started", error: null, ms: 0, rawUsages: [], usages: [] };
		turns.push(record);
		const limit = new AbortController();
		const timer = setTimeout(() => limit.abort(), TURN_LIMIT);
		let environmentId: string | null = null;
		try {
			let made = await api.create({ input, environment, previousId, maxTotalTokens: cap, systemInstruction: null });
			for (let i = 0; ; i++) {
				record.ids.push(made.id);
				environmentId ??= made.environmentId;
				const id = made.id;
				let read: AgInteraction = await followAgTurn(api, id, {
					pollMs: POLL_MS,
					sleep,
					signal: limit.signal,
					onStep: (step, index) => {
						steps.push(step);
						appendFileSync(stepsLog, `${JSON.stringify({ interaction: id, label, index, step })}\n`);
					},
				});
				if (limit.signal.aborted && read.status === "in_progress") {
					await api.cancel(id).catch(() => {});
					await sleep(30_000);
					read = await api.get(id).catch(() => read);
					record.error = "the kit cancelled it at 40 minutes";
				}
				environmentId ??= read.environmentId;
				record.status = read.status;
				record.error ??= read.error;
				record.rawUsages.push(read.rawUsage);
				if (read.usage) record.usages.push(read.usage);
				if (read.status !== "requires_continuation" || i >= CONTINUES || limit.signal.aborted) break;
				made = await api.create({ input: "Continue.", environment: environmentId ?? environment, previousId: id, maxTotalTokens: capLeft(), systemInstruction: null, continuationToken: read.continuationToken });
			}
		} finally {
			clearTimeout(timer);
			record.ms = Date.now() - started;
			say(`${label}: ${record.status}${record.error ? ` (${record.error.slice(0, 200)})` : ""}, ${Math.round(record.ms / 1000)} s, ${record.ids.length} interaction(s), spent so far ${(spentCents() / 100).toFixed(2)} USD at most`);
		}
		return { id: record.ids.at(-1) ?? null, steps, environmentId };
	};

	let environmentId: string | null = null;
	let setup: SetupDone | null = null;
	let setupMs = 0;
	const probe: AgProbe = { nonce, seededCommits: SEEDED, pushed: false, setup: null, start: null, sandbox: null, later: null, afterIdle: null, restartSaid: false, resetup: null, historyKept: null, usages: [] };
	/** A word only the conversation holds, never a file. */
	const word = `recall-${randomUUID().slice(0, 8)}`;
	/** A JSON file from main on GitHub when it passes `fits`, else from the sandbox through the files API. */
	const readBack = async <T>(file: string, fits: (json: T) => boolean): Promise<{ json: T; from: "github" | "sandbox" } | null> => {
		const parse = (text: string): T | null => {
			try {
				const json = JSON.parse(text) as T;
				return json && fits(json) ? json : null;
			} catch {
				return null;
			}
		};
		const head = await fetchMain(mirror, url, token, say).catch(() => null);
		if (head) {
			const shown = await boxedGit([{ path: mirror }], mirror, ["show", `${head}:${file}`]);
			const json = shown.code === 0 ? parse(shown.stdout) : null;
			if (json) return { json, from: "github" };
		}
		if (!environmentId) return null;
		const downloaded = await api.download(environmentId, `/workspace/${file}`).catch(() => null);
		const json = downloaded ? parse(downloaded.toString("utf8")) : null;
		return json ? { json, from: "sandbox" } : null;
	};

	try {
		const setupTurn = await turn("setup", setupInput(nonce), probeEnvironment(url, token), null, Math.min(SETUP_CAP, capLeft()));
		setupMs = turns[0].ms;
		environmentId = setupTurn.environmentId;
		if (!environmentId) throw new Error("the setup turn gave no environment id");
		setup = parseSetupDone(await api.download(environmentId, SETUP_DONE).catch(() => null));
		probe.setup = setup;
		say(`environment ${environmentId}; setup ${setup ? JSON.stringify(setup) : "gave no file through the files API"}`);

		const one = await turn("probe", first(nonce), environmentId, null, capLeft());
		type ProbeFile = Probe & { laterAt?: string };
		const sandbox = await readBack<ProbeFile>("probe.json", (j) => j.nonce === nonce && typeof j.checks === "object");
		probe.sandbox = sandbox?.json ?? null;
		probe.pushed = sandbox?.from === "github";
		probe.start = (await readBack<ProbeStart>("probe-start.json", (j) => j.nonce === nonce))?.json ?? null;
		say(`probe.json ${sandbox ? `read from ${sandbox.from}` : "not found"}; shell started in ${probe.start?.shellStart ?? "unknown"}; waiting 3 minutes`);

		await sleep(LATER_WAIT);
		const two = await turn("later", `${later("probe later")}\n\nRemember this word for later in this conversation: ${word}`, environmentId, one.id, capLeft());
		const second = await readBack<ProbeFile>("probe.json", (j) => j.nonce === nonce && typeof j.laterAt === "string");
		probe.later = second?.json.later ?? null;
		say(`three minutes later: ${JSON.stringify(probe.later)}; waiting 16 minutes idle`);

		await sleep(IDLE_WAIT);
		const stamp = `${nonce}-again`;
		await turn("re-setup", setupInput(stamp, SETUP_KEPT), environmentId, null, Math.min(SETUP_CAP, capLeft()));
		const kept = parseSetupDone(await api.download(environmentId, SETUP_DONE).catch(() => null));
		probe.resetup = kept?.ok === true && kept.stamp === stamp;
		say(`setup again from the kept copy: ${probe.resetup ? "done" : `failed (${kept ? JSON.stringify(kept).slice(0, 300) : "no file"})`}`);
		let three: Awaited<ReturnType<typeof turn>>;
		try {
			three = await turn("after-idle", `${later("probe after the wait")}\n\nAlso end your reply with the word this conversation asked you to remember, from memory, without reading any file.`, environmentId, two.id, capLeft());
		} catch (error) {
			// Google refusing the turn after the second setup is the finding; the probe's own stop, such as its budget, isn't.
			if (error instanceof AgApiError && error.status >= 400 && error.status < 500 && error.status !== 429) probe.historyKept = false;
			throw error;
		}
		probe.historyKept = turns.at(-1)?.status === "completed" && saidWord(three.steps, word);
		say(`the conversation went on after the second setup: ${probe.historyKept}`);
		probe.restartSaid = restartSaid(three.steps);
		const third = await readBack<ProbeFile>("probe.json", (j) => j.nonce === nonce && typeof j.laterAt === "string" && j.laterAt !== second?.json.laterAt);
		probe.afterIdle = third?.json.later ?? null;
		say(`after the idle stop: ${JSON.stringify(probe.afterIdle)}; restart said: ${probe.restartSaid}`);
	} finally {
		probe.usages = turns.flatMap((t) => t.rawUsages).filter((u): u is Record<string, unknown> => u !== null);
		const ruling = agProbeRuling(probe);
		const costCents = turns.flatMap((t) => t.usages).reduce((sum, u) => sum + agCostCents(u, ruling.toolUseInInput), 0);
		const finished = turns.length === 5 && turns.every((t) => t.status === "completed");
		const result = {
			date: now.toISOString(),
			repository: name,
			environmentId,
			setupMs,
			turns: turns.map(({ usages: _usages, ...t }) => t),
			costUsd: costCents / 100,
			finished,
			ruling,
			probe,
		};
		mkdirSync(RESULTS, { recursive: true });
		writeFileSync(join(RESULTS, "probe-antigravity.json"), withoutOrg(`${JSON.stringify(result, null, 2)}\n`, org));
		const passes = finished && ruling.blockers.length === 0 && ruling.route !== "self-hosted";
		if (passes) {
			mkdirSync(join(AG_PROBE_PASS, ".."), { recursive: true });
			const { blockers: _blockers, ...pass } = ruling;
			writeFileSync(AG_PROBE_PASS, `${JSON.stringify({ date: now.toISOString(), repository: name, environmentId, ...pass, costUsd: costCents / 100 }, null, 2)}\n`);
		}
		say(`cost $${(costCents / 100).toFixed(2)}; route ${ruling.route}; tool-use tokens ${ruling.toolUseInInput ? "inside" : "on top of"} the input count`);
		say(ruling.blockers.length ? `BLOCKED:\n- ${ruling.blockers.join("\n- ")}` : passes ? "nothing blocks the first run; pass written" : `no pass: ${finished ? `the ${ruling.route} route needs its own plan` : "the probe didn't finish all five turns"}`);
	}
}
