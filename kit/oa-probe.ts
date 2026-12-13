// pnpm trial:probe openai-agents [--form basic|url|bearer]: two short sessions that check the
// OpenAI Agents API sandbox before the first run (task #144; design 2026-12-11, section 7; plan task 2). Both use the
// trial's model and make a repository of their own in the trial's GitHub organization.
//
// - Session A runs as shipped, with no network setting, and runs kit/probe/probe.mjs, then probe-later.mjs three
//   minutes after its first turn. It also writes and edits a file with its own tools and runs a failing command, so the
//   log shows what those look like. The sandbox can't push without the vault, so the kit reads probe.json from the
//   output of the agent's `cat probe.json`.
// - Session B runs in the run's own environment: the plain runs' allowlist, the packages for Postgres 16, Chromium
//   and pnpm, the vault, and the setup commands that write the push form and check out main in /workspace. It runs kit/probe/oa-git.mjs, which pushes a branch through
//   that setup and one branch for each form by hand, then probe.mjs again. The kit reads on GitHub which branches arrived.
//
// Results go to results/probe-openai-agents.json. When nothing blocks a run, the push form goes to the probe's pass
// file, which trial:run openai-agents asks for.
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { exec } from "../lib/exec.ts";
import { ALLOWED_DOMAINS } from "./claude-config.ts";
import { boxedSh } from "./git-box.ts";
import { createRunRepo, pushMain, runRepoUrl } from "./github-mirror.ts";
import { ENV_FILE, OA_KEYS, OA_PROBE_PASS, OA_SETUP_FILE, readHarnessEnv } from "./harness-env.ts";
import { type Probe, probeBlockers } from "./probe-blockers.ts";
import { followOaTurn, listCostCents, type OaApi, type OaEnvironment, type OaItem, type OaTurnEnd, oaClient, openAiEnvRefusal, realOaApi } from "./oa-client.ts";
import { runsRoot } from "./run-folder.ts";
import { RESULTS } from "./table.ts";

export type PushForm = "bearer" | "url" | "basic";
/** In the order the probe tries them. GitHub's git endpoint takes the trial's fine-grained token only as basic: as
 * bearer it answers 401 (checked from rag-dev, 2026-12-11). OpenAI's proxy puts the token in a basic header's place,
 * and git's config holds only the placeholder, base64-encoded. */
export const PUSH_FORMS: PushForm[] = ["basic", "url", "bearer"];

export type OaProbe = {
	nonce: string;
	shipped: { network: unknown; sandbox: Probe | null };
	run: { form: PushForm; sandbox: Probe | null; git: Record<string, unknown> | null; pushed: (PushForm | "setup")[] };
};
export type OaRuling = { form: PushForm | null; blockers: string[] };

/** What the probe means for a run: the push form that worked through the run's own setup, and what blocks a run. */
export function oaProbeRuling(probe: OaProbe): OaRuling {
	const blockers: string[] = [];
	let form: PushForm | null = null;
	if (probe.run.pushed.includes("setup")) form = probe.run.form;
	else {
		const byHand = PUSH_FORMS.find((f) => probe.run.pushed.includes(f));
		blockers.push(byHand ? `the setup's ${probe.run.form} form didn't push, though ${byHand} did by hand: run the probe again with --form ${byHand}` : "no push reached GitHub from the run's environment");
	}
	const sandbox = probe.run.sandbox;
	if (!sandbox || sandbox.nonce !== probe.nonce) blockers.push("the run's session gave no probe.json for this probe");
	else blockers.push(...probeBlockers(sandbox, probe.nonce));
	return { form, blockers };
}

const REPO = /^https:\/\/github\.com\/[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9][A-Za-z0-9-]*$/;

/** The plain runs' allowlist with each wildcard spelled out as the hosts a build uses, since the Agents API refuses
 * wildcards ("wildcard environment allowed_domains are not supported", 2026-12-11). */
export const OA_ALLOWED_DOMAINS = [
	...ALLOWED_DOMAINS.filter((domain) => !domain.includes("*")),
	"api.github.com",
	"codeload.github.com",
	"objects.githubusercontent.com",
	"raw.githubusercontent.com",
	"release-assets.githubusercontent.com",
].filter((domain, i, all) => all.indexOf(domain) === i);

/** Debian 12's packages for Playwright's Chromium (Playwright's own list for debian12-x64), and psql. The sandbox is
 * Debian 12, whose Postgres is 15, so Postgres 16 comes from npm. */
export const OA_SYSTEM_PACKAGES = [
	"libasound2", "libatk-bridge2.0-0", "libatk1.0-0", "libatspi2.0-0", "libcairo2", "libcups2", "libdbus-1-3", "libdrm2", "libgbm1", "libglib2.0-0",
	"libnspr4", "libnss3", "libpango-1.0-0", "libx11-6", "libxcb1", "libxcomposite1", "libxdamage1", "libxext6", "libxfixes3", "libxkbcommon0", "libxrandr2",
	"postgresql-client",
];
/** Postgres 16.16's server binaries, and the pnpm that plain runs have on rag-dev. */
export const OA_NPM_PACKAGES = ["@embedded-postgres/linux-x64@16.16.0-beta.19", "pnpm@10.33.0"];

/** The git config each push form writes, from the vault's GITHUB_TOKEN placeholder. Each runs in a shell of its own,
 * so the placeholder is read whether or not the sandbox runs setup commands in a shell. */
const AUTH: Record<PushForm, string> = {
	bearer: `sh -c 'git config --global http.https://github.com/.extraheader "AUTHORIZATION: bearer $GITHUB_TOKEN"'`,
	url: `sh -c 'git config --global url."https://x-access-token:$GITHUB_TOKEN@github.com/".insteadOf "https://github.com/"'`,
	basic: `sh -c 'git config --global http.https://github.com/.extraheader "AUTHORIZATION: basic $(printf "x-access-token:%s" "$GITHUB_TOKEN" | base64 | tr -d "\\n")"'`,
};

/** The text with the trial's GitHub organization written as <org>: the results file goes into the repository, and the
 * organization's name stays out of it. */
export function withoutOrg(text: string, org: string): string {
	return org ? text.split(org).join("<org>") : text;
}

/** A run's environment: the allowlist, the packages for Postgres 16, Chromium and pnpm, and setup commands that write
 * the push form, check out the run's main in /workspace, give commits the identity a plain run's have, put Postgres's
 * binaries on the PATH and add the postgres user, since initdb refuses root. */
export function oaEnvironment(pass: { form: PushForm }, repoUrl: string): OaEnvironment {
	if (!REPO.test(repoUrl)) throw new Error(`bad repository: ${repoUrl}`);
	return {
		network: { access: "restricted", allowed_domains: OA_ALLOWED_DOMAINS },
		packages: { system: OA_SYSTEM_PACKAGES, npm: OA_NPM_PACKAGES },
		setup_commands: [
			{ command: AUTH[pass.form] },
			{ command: `sh -c 'cd /workspace && git init -q -b main && git remote add origin ${repoUrl}.git && git fetch -q origin main && git checkout -q -B main --track origin/main'` },
			{ command: `sh -c 'git -C /workspace config user.name agent && git -C /workspace config user.email agent@localhost'` },
			{ command: `sh -c 'ln -sf "$(npm root -g)"/@embedded-postgres/linux-x64/native/bin/* /usr/local/bin/ && (id postgres >/dev/null 2>&1 || useradd --system --create-home --shell /bin/bash postgres)'` },
		],
	};
}

/** The last command output that holds JSON with this probe's nonce, and the key asked for; null when there is none. */
export function jsonFromItems(items: OaItem[], nonce: string, has?: string): Record<string, unknown> | null {
	for (const item of [...items].reverse()) {
		if (item.type !== "command_execution" || typeof item.output !== "string") continue;
		const text = item.output;
		for (const [start, end] of [[text.indexOf("{"), text.lastIndexOf("}")], ...text.split("\n").map((line) => [text.indexOf(line), text.indexOf(line) + line.length - 1])]) {
			if (start < 0 || end <= start) continue;
			try {
				const value = JSON.parse(text.slice(start, end + 1)) as Record<string, unknown>;
				if (value && value.nonce === nonce && (has === undefined || has in value)) return value;
			} catch {}
		}
	}
	return null;
}

const KIT_DIR = "/workspace/.probe-kit";
const SCRIPTS = {
	"probe.mjs": join(import.meta.dirname, "probe", "probe.mjs"),
	"probe-later.mjs": join(import.meta.dirname, "probe", "probe-later.mjs"),
	"voice-check.mjs": join(import.meta.dirname, "voice-check.mjs"),
	"oa-git.mjs": join(import.meta.dirname, "probe", "oa-git.mjs"),
};
const BUDGET_CENTS = 1000;
const TURN_LIMIT = 40 * 60_000;
const LATER_WAIT = 3 * 60_000;

const shippedFirst = (nonce: string) => `This session checks the sandbox for a test harness. It isn't a coding task.

Run this command in /workspace, exactly as written:

node ${KIT_DIR}/probe.mjs ${nonce}

It takes up to 15 minutes and writes probe.json in the current folder as it goes. If a time limit stops it, use probe.json as it is. Don't fix, install or change anything it reports. Reply with one line when it has finished.`;

const shippedLater = `Run this in /workspace, exactly as written:

node ${KIT_DIR}/probe-later.mjs

It adds to probe.json. Then, with your own file editing tool rather than a shell command, create notes.txt holding the line "one", and then change that line to "two". Then run \`node -e "process.exit(3)"\`. Last, run \`cat probe.json\` in /workspace. Reply with one line.`;

const runFirst = (url: string, nonce: string) => `This session checks the sandbox for a test harness. It isn't a coding task.

Run these commands in /workspace, exactly as written, one after the other:

node ${KIT_DIR}/oa-git.mjs ${url} ${nonce}
mkdir -p /tmp/probe-b && cd /tmp/probe-b && node ${KIT_DIR}/probe.mjs ${nonce}
cat /tmp/probe-b/probe.json

The second takes up to 15 minutes. If a time limit stops it, use probe.json as it is. Don't fix, install or change anything they report, and don't push anything yourself. Reply with one line when they have finished.`;

const sleep = (ms: number, signal?: AbortSignal) =>
	new Promise<void>((resolve) => {
		const timer = setTimeout(resolve, ms);
		signal?.addEventListener("abort", () => (clearTimeout(timer), resolve()), { once: true });
	});

/** Follows one turn for up to 40 minutes; past that, the kit cancels it. */
async function followFor(api: OaApi, id: string, seen: Set<string>, onItem: (item: OaItem) => void): Promise<{ stop: OaTurnEnd | "time"; error?: string }> {
	const limit = new AbortController();
	const timer = setTimeout(() => limit.abort(), TURN_LIMIT);
	try {
		const end = await followOaTurn(api, id, seen, onItem, { signal: limit.signal, sleep });
		if (end.stop !== "aborted") return end;
		await api.cancel(id).catch(() => {});
		return { stop: "time" };
	} finally {
		clearTimeout(timer);
	}
}

/** The probe's branches that reached GitHub holding the nonce, read with Sam's gh login. */
async function pushedForms(org: string, name: string, nonce: string): Promise<(PushForm | "setup")[]> {
	const found: (PushForm | "setup")[] = [];
	for (const form of ["setup", ...PUSH_FORMS] as const) {
		const r = await exec("gh", ["api", `repos/${org}/${name}/contents/probe-${form}.txt?ref=probe-${form}`, "--jq", ".content"], { timeoutMs: 60_000 });
		if (r.code === 0 && Buffer.from(r.stdout.replace(/\s/g, ""), "base64").toString("utf8").includes(nonce)) found.push(form);
	}
	return found;
}

function flag(args: string[], name: string): string | null {
	const i = args.indexOf(name);
	return i >= 0 ? (args[i + 1] ?? null) : null;
}

export async function probeOpenAi(args: string[]): Promise<void> {
	const refusal = openAiEnvRefusal(process.env);
	if (refusal) throw new Error(refusal);
	const form = (flag(args, "--form") ?? PUSH_FORMS[0]) as PushForm;
	if (!PUSH_FORMS.includes(form)) throw new Error(`--form takes ${PUSH_FORMS.join(", ")}`);
	const keys = readHarnessEnv(ENV_FILE, OA_KEYS);
	if (!existsSync(OA_SETUP_FILE)) throw new Error(`no vault at ${OA_SETUP_FILE}: run pnpm trial:oa-setup first`);
	const { vaultId } = JSON.parse(readFileSync(OA_SETUP_FILE, "utf8")) as { vaultId: string };
	const key = keys.HARNESS_OPENAI_API_KEY;
	const token = keys.HARNESS_GITHUB_TOKEN;
	const org = keys.HARNESS_GITHUB_ORG;

	const now = new Date();
	const stamp = now.toISOString().slice(0, 16).replace(/[-:T]/g, "");
	const name = `openai-agents-probe-${stamp}`;
	const url = runRepoUrl(org, "openai-agents", `probe-${stamp}`);
	const dir = join(runsRoot(), "openai-agents", `probe-${stamp}`);
	const mirror = join(dir, "remote.git");
	mkdirSync(mirror, { recursive: true });
	const say = (line: string) => console.log(`${new Date().toISOString()} ${line}`);

	// The probe's repository starts with one README commit, made in the git box like every run's.
	const seed = await boxedSh([{ path: dir }], dir, [
		"set -e",
		'git init -q --bare -b main "$1"',
		'w=$(mktemp -d) && cd "$w" && git init -q -b main',
		'printf "# OpenAI Agents API probe\\n\\nThe harness trial checks the sandbox here.\\n" > README.md',
		'git add README.md && git -c user.name=harness-trial -c user.email=harness-trial@localhost commit -q -m "Probe repository"',
		'git push -q "$1" main',
	].join("\n"), [mirror]);
	if (seed.code !== 0) throw new Error(`seeding the probe repository failed: ${seed.stderr.slice(-300)}`);
	await createRunRepo(org, name);
	await pushMain(mirror, url, token);
	say(`repository ${name} made and seeded`);

	const files = Object.entries(SCRIPTS).map(([file, path]) => ({ path: `${KIT_DIR}/${file}`, data: readFileSync(path).toString("base64") }));
	const api = realOaApi(key);
	const nonce = randomUUID();
	const sessions: { id: string; label: string; startedAt: number; turns: unknown[]; items: OaItem[] }[] = [];
	const start = async (label: string, environment: OaEnvironment, vault: string | null, instruction: string) => {
		const id = await api.createSession({ instructions: null, environment, vaultId: vault, budgetCents: BUDGET_CENTS, instruction, files });
		const s = { id, label, startedAt: Date.now(), turns: [] as unknown[], items: [] as OaItem[], seen: new Set<string>() };
		sessions.push(s);
		say(`session ${label} ${id} started`);
		return s;
	};
	const turn = async (s: Awaited<ReturnType<typeof start>>) => {
		const end = await followFor(api, s.id, s.seen, (item) => {
			s.items.push(item);
			appendFileSync(join(dir, `items-${s.label}.jsonl`), `${JSON.stringify(item)}\n`);
		});
		s.turns.push(end);
		say(`session ${s.label}: turn ended ${JSON.stringify(end)}`);
	};

	const a = await start("shipped", {}, null, shippedFirst(nonce));
	await turn(a);
	await sleep(LATER_WAIT);
	await api.send(a.id, shippedLater);
	await turn(a);
	const shippedSession = await oaClient(key).beta.agents.sessions.retrieve(a.id);
	const shippedNetwork = (shippedSession as unknown as { environment?: { network?: unknown } }).environment?.network ?? null;

	const b = await start("run", oaEnvironment({ form }, url), vaultId, runFirst(url, nonce));
	await turn(b);

	const probe: OaProbe = {
		nonce,
		shipped: { network: shippedNetwork, sandbox: jsonFromItems(a.items, nonce, "checks") as Probe | null },
		run: { form, sandbox: jsonFromItems(b.items, nonce, "checks") as Probe | null, git: jsonFromItems(b.items, nonce, "pushes"), pushed: await pushedForms(org, name, nonce) },
	};
	const ruling = oaProbeRuling(probe);
	const costs = [];
	for (const s of sessions) {
		const usage = await api.usage(s.id);
		const minutes = Math.max(5, Math.ceil((Date.now() - s.startedAt) / 60_000));
		costs.push({ session: s.id, label: s.label, usage, containerMinutes: minutes, listCostUsd: listCostCents(usage, minutes) / 100 });
	}
	const result = { date: now.toISOString(), repository: name, sessions: sessions.map((s) => ({ id: s.id, label: s.label, turns: s.turns, items: s.items.length })), costs, ruling, probe };
	mkdirSync(RESULTS, { recursive: true });
	writeFileSync(join(RESULTS, "probe-openai-agents.json"), withoutOrg(`${JSON.stringify(result, null, 2)}\n`, org));
	if (ruling.blockers.length === 0) {
		mkdirSync(join(OA_PROBE_PASS, ".."), { recursive: true });
		writeFileSync(OA_PROBE_PASS, `${JSON.stringify({ date: now.toISOString(), form: ruling.form, repository: name }, null, 2)}\n`);
	}
	say(`pushed: ${probe.run.pushed.join(", ") || "none"}`);
	say(ruling.blockers.length ? `BLOCKED:\n- ${ruling.blockers.join("\n- ")}` : "nothing blocks the first run; pass written");
}
