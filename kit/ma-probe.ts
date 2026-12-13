// pnpm trial:probe managed-agents: one short session that checks the Managed Agents sandbox before the first run
// (design 2026-12-11, section 5; plan task 5). It makes a repository of its own in the trial's GitHub organization,
// mounts probe/probe.mjs, probe/probe-later.mjs and voice-check.mjs in the session, and asks the agent to run the first,
// commit probe.json and push. Three minutes after the first turn ends, it asks for probe-later.mjs the same way, which
// says whether a background process lived through the wait. The kit then fetches main and reads probe.json there, so
// a failed push shows as a blocker. Results go to results/probe-managed-agents.json; when nothing blocks, the date goes
// to the probe's pass file, which trial:run managed-agents asks for.
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { toFile } from "@anthropic-ai/sdk";
import { boxedGit, boxedSh } from "./git-box.ts";
import { createRunRepo, fetchMain, pushMain, runRepoUrl } from "./github-mirror.ts";
import { ENV_FILE, MA_KEYS, MA_PROBE_PASS, MA_SETUP_FILE, readHarnessEnv } from "./harness-env.ts";
import { followTurn, type MaEvent, maClient, realMaApi, type TurnEnd } from "./ma-client.ts";
import { type Probe, probeBlockers } from "./probe-blockers.ts";
import { runsRoot } from "./run-folder.ts";
import { RESULTS } from "./table.ts";

export { type Check, type Probe, probeBlockers } from "./probe-blockers.ts";

/** A repository per probe, so a second probe never reads the first one's file. */
export function probeRepoName(now: Date): string {
	return `managed-agents-probe-${now.toISOString().slice(0, 16).replace(/[-:T]/g, "")}`;
}

const SCRIPTS = { "probe.mjs": join(import.meta.dirname, "probe", "probe.mjs"), "probe-later.mjs": join(import.meta.dirname, "probe", "probe-later.mjs"), "voice-check.mjs": join(import.meta.dirname, "voice-check.mjs") };
const UPLOADS = "/mnt/session/uploads";
const BUDGET_CENTS = 1000;
const TURN_LIMIT = 40 * 60_000;
const LATER_WAIT = 3 * 60_000;

const first = (nonce: string) => `This session checks the sandbox for a test harness. It isn't a coding task.

In the repository you were given, run this command from the repository's root folder, exactly as written:

node ${UPLOADS}/probe.mjs ${nonce}

It takes up to 15 minutes and writes probe.json in the current folder as it goes. If a time limit stops it, use probe.json as it is. Don't fix, install or change anything it reports. Then commit probe.json alone, with the message "probe", and push it to main. Reply with one line: what the push printed.`;

const later = `Run this from the repository's root folder, exactly as written:

node ${UPLOADS}/probe-later.mjs

It adds to probe.json. Commit probe.json alone, with the message "probe later", and push it to main. Reply with one line: what the push printed.`;

const sleep = (ms: number, signal?: AbortSignal) =>
	new Promise<void>((resolve) => {
		const timer = setTimeout(resolve, ms);
		signal?.addEventListener("abort", () => (clearTimeout(timer), resolve()), { once: true });
	});

async function main(): Promise<void> {
	if (process.argv[2] === "openai-agents") return (await import("./oa-probe.ts")).probeOpenAi(process.argv.slice(3));
	if (process.argv[2] === "antigravity") return (await import("./ag-probe.ts")).probeAntigravity(process.argv.slice(3));
	if (process.argv[2] === "agentcore") return (await import("./ac-probe.ts")).probeAgentCore(process.argv.slice(3));
	if (process.argv[2] !== "managed-agents") throw new Error("usage: pnpm trial:probe managed-agents | openai-agents [--form basic|url|bearer] | antigravity | agentcore");
	const keys = readHarnessEnv(ENV_FILE, MA_KEYS);
	if (!existsSync(MA_SETUP_FILE)) throw new Error(`no Managed Agents setup at ${MA_SETUP_FILE}: run pnpm trial:ma-setup first`);
	const { agentId, environmentId } = JSON.parse(readFileSync(MA_SETUP_FILE, "utf8")) as { agentId: string; environmentId: string };
	const key = keys.HARNESS_ANTHROPIC_API_KEY;
	const token = keys.HARNESS_GITHUB_TOKEN;
	const org = keys.HARNESS_GITHUB_ORG;

	const now = new Date();
	const name = probeRepoName(now);
	const url = runRepoUrl(org, "managed-agents", name.slice("managed-agents-".length));
	const dir = join(runsRoot(), "managed-agents", name.slice("managed-agents-".length));
	const mirror = join(dir, "remote.git");
	mkdirSync(mirror, { recursive: true });
	const log = join(dir, "events.jsonl");
	const say = (line: string) => console.log(`${new Date().toISOString()} ${line}`);

	// The probe's repository starts with one README commit, made in the git box like every run's.
	const seed = await boxedSh([{ path: dir }], dir, [
		"set -e",
		'git init -q --bare -b main "$1"',
		'w=$(mktemp -d) && cd "$w" && git init -q -b main',
		'printf "# Managed Agents probe\\n\\nThe harness trial checks the sandbox here.\\n" > README.md',
		'git add README.md && git -c user.name=harness-trial -c user.email=harness-trial@localhost commit -q -m "Probe repository"',
		'git push -q "$1" main',
	].join("\n"), [mirror]);
	if (seed.code !== 0) throw new Error(`seeding the probe repository failed: ${seed.stderr.slice(-300)}`);
	await createRunRepo(org, name);
	await pushMain(mirror, url, token);
	say(`repository ${name} made and seeded`);

	const client = maClient(key);
	const files: { fileId: string; mountPath: string }[] = [];
	for (const [file, path] of Object.entries(SCRIPTS)) {
		const uploaded = await client.files.upload({ file: await toFile(readFileSync(path), file), expires_in_seconds: 7 * 24 * 3600 });
		files.push({ fileId: uploaded.id, mountPath: `${UPLOADS}/${file}` });
	}
	say(`uploaded ${files.length} scripts`);

	const api = realMaApi(key);
	const nonce = randomUUID();
	const sessionId = await api.createSession({ agentId, environmentId, system: null, repoUrl: url, githubToken: token, budgetCents: BUDGET_CENTS, title: `probe ${name}`, instruction: first(nonce), files });
	say(`session ${sessionId} started`);
	const seen = new Set<string>();
	const onEvent = (e: MaEvent) => appendFileSync(log, `${JSON.stringify(e)}\n`);
	const follow = async (): Promise<TurnEnd | { stop: "time"; error: null }> => {
		const limit = new AbortController();
		const timer = setTimeout(() => limit.abort(), TURN_LIMIT);
		try {
			return await followTurn(api, sessionId, seen, onEvent, { sleep, signal: limit.signal });
		} catch (error) {
			if (!limit.signal.aborted) throw error;
			await api.interrupt(sessionId).catch(() => {});
			return { stop: "time", error: null };
		} finally {
			clearTimeout(timer);
		}
	};
	const turns: unknown[] = [await follow()];
	say(`first turn ended: ${JSON.stringify(turns[0])}; waiting 3 minutes`);
	await sleep(LATER_WAIT);
	await api.send(sessionId, later);
	turns.push(await follow());
	say(`second turn ended: ${JSON.stringify(turns[1])}`);

	const head = await fetchMain(mirror, url, token);
	let probe: Probe | null = null;
	if (head) {
		const shown = await boxedGit([{ path: mirror }], mirror, ["show", `${head}:probe.json`]);
		if (shown.code === 0) {
			try {
				probe = JSON.parse(shown.stdout) as Probe;
			} catch {}
		}
	}
	const usage = await api.usage(sessionId);
	const blockers = probeBlockers(probe, nonce);
	const result = { date: now.toISOString(), repository: name, sessionId, head, turns, costUsd: usage.listCostCents / 100, activeSeconds: usage.activeSeconds, blockers, probe };
	mkdirSync(RESULTS, { recursive: true });
	writeFileSync(join(RESULTS, "probe-managed-agents.json"), `${JSON.stringify(result, null, 2)}\n`);
	if (blockers.length === 0) {
		mkdirSync(join(MA_PROBE_PASS, ".."), { recursive: true });
		writeFileSync(MA_PROBE_PASS, `${JSON.stringify({ date: now.toISOString(), sessionId, repository: name }, null, 2)}\n`);
	}
	say(`cost $${result.costUsd.toFixed(2)}, active ${usage.activeSeconds} s`);
	say(blockers.length ? `BLOCKED:\n- ${blockers.join("\n- ")}` : "nothing blocks the first run; pass written");
}

if (process.argv[1] === import.meta.filename) await main();
