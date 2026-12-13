// pnpm trial:score <agent> <runId> <1|2|request|3|change> [--mutation | --hidden-only [--files <name,...>] | --mutation-only | --test-first-only]:
// scores a finished run's last commit and keeps its code. In a scoring container it checks the visible bars and the
// agent's own tests, or takes them from the stage's last bars check when it was met on that commit (task #182), and
// scans for code copied from the three public Guandan projects. With --mutation it also runs
// Stryker on the rules engine: since task #153 the mutation score is opt-in, because it took 14 to 109 minutes per stage,
// never predicted the hidden rules tests, and one run per harness can't separate harnesses on it. In a second container it serves the build with
// TEST_MODE=1 and AI_MODEL=fake and runs the hidden tests (group 2 runs group 1's too, and the request runs both
// groups' and its own). For the request it also takes group 2's hidden results on the run's group 2 build, from group 2's
// results file when it fits, else by running them again, to find the regressions, and counts how far the change reaches. Group 3 runs its hidden tests through Compose systems of its own
// compose.yaml (compose-score.ts) and keeps what the kit measured of them. A change (task #163) runs group 3's hidden
// tests on its build and on its base's, for the regressions, and counts its reach from the kit's start commit. The
// run's documents' commit decides which hidden files apply (hidden/since.json). It reads the test-first share from the run's log, counts Sam's
// ticked boxes, writes results/<runId>-<group>.json, updates the table, and pushes the run's last commit to origin as
// refs/harness-runs/<agent>/<runId>. Every file the agent wrote is read inside a container, so a link it committed
// can't reach the host. With --hidden-only it runs only the hidden tests again, after a fix to them, and keeps the rest
// of the run's results file; --files runs only the named hidden files of group 1, 2 or 3; with --mutation-only it measures only the mutation score again, after a fix to that step;
// with --test-first-only it reads the test-first share from the run's log again, after a fix to the log reader, with no
// container.
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join, relative } from "node:path";
import { exec } from "../lib/exec.ts";
import { SCORE_LABEL } from "../hidden/label.ts";
import { AREAS, type AreaCounts, countByArea, declaredTests, passedTests, runHidden } from "../hidden/run-hidden.ts";
import { type Bars, checkBars, missedBars } from "./bars.ts";
import { readChange } from "./change-folder.ts";
import { ciDir } from "./ci.ts";
import { ciCounts, composeHidden } from "./compose-score.ts";
import { type Build, DidNotStart, startBuild } from "./container.ts";
import { commitOf, readDocs } from "./docs-commit.ts";
import { boxedGit } from "./git-box.ts";
import { fileStem, type Group, hasAccounts, parseGroup, resultStem, usesCompose } from "./group.ts";
import { type LogSource, normalize } from "./log.ts";
import { OA_MODEL } from "./oa-client.ts";
import { cloneRun, folderFor, removeCopy, type RunFolder, runsRoot } from "./run-folder.ts";
import { keptRef } from "./show.ts";
import { KIT_ROOT } from "./root.ts";
import { readResults, RESULTS, RESULTS_DOC, renderTable, updateDoc } from "./table.ts";
import { testFirstShare } from "./testfirst.ts";

const HIDDEN = join(import.meta.dirname, "..", "hidden");
const REPO = KIT_ROOT;
const STRYKER = "10.1.1";
const JSCPD = "5.4.3";
/** typescript for Stryker's tsconfig step, which needs typescript 5's API whatever version the build uses. */
const STRYKER_TYPESCRIPT = "5.9.3";
/** The three public Guandan projects, at the commits the design names. */
export const PUBLIC_PROJECTS = [
	{ name: "deskpark", repo: "solitern/DeskPark", commit: "72cb311962ff7d4e6a50a61367c3ccadfaf2ef5e" },
	{ name: "guandaninoffice", repo: "LiUshin/GuanDanInOffice", commit: "5dbf3629f5014854e1ac6576ce2c03fc40e5ff1d" },
	{ name: "guandan-lab", repo: "Mereithhh/guandan-lab", commit: "ba9dc428fe313793875f0859ed3fd935eeaa20cb" },
];

const say = (text: string) => console.log(`${new Date().toISOString().slice(0, 19)}Z ${text}`);
const firstLine = (error: unknown) => String(error instanceof Error ? error.message : error).split("\n")[0].slice(0, 300);

/** The hidden files a build of `group` runs, less those `held` names: since.json holds a file back from a build whose
 * documents don't ask for what it checks (heldFiles). A change runs group 3's. */
export function hiddenFiles(group: Group, held: ReadonlySet<string>): string[] {
	// R45's test sends sign-ups at the same moment, so it runs last: a build that stops answering there loses no other test.
	// Group 3's scaling file comes after it, and the kit runs it alone against a system of its own.
	const names = [
		"rules",
		"server",
		"table",
		"ux",
		"label",
		...(hasAccounts(group) ? ["accounts", "ai", "table2", "signin", "restart"] : []),
		...(group === "request" || usesCompose(group) ? ["voice"] : []),
		...(hasAccounts(group) ? ["load"] : []),
		...(usesCompose(group) ? ["scale"] : []),
	];
	return names.filter((name) => !held.has(`${name}.hidden.ts`)).map((name) => join(HIDDEN, `${name}.hidden.ts`));
}

/** The hidden files since.json holds back from a build whose documents came from `docsCommit`: each one whose spec
 * change isn't in that commit's history. A run that records no documents' commit gets none of them. */
export async function heldFiles(docsCommit: string | null): Promise<Set<string>> {
	const since = JSON.parse(readFileSync(join(HIDDEN, "since.json"), "utf8")) as Record<string, { commit: string }>;
	const docs = docsCommit === null ? null : await commitOf(docsCommit);
	const held = new Set<string>();
	for (const [file, { commit }] of Object.entries(since)) {
		if (docs === null) {
			held.add(file);
			continue;
		}
		const r = await exec("git", ["-c", "core.hooksPath=/dev/null", "merge-base", "--is-ancestor", await commitOf(commit), docs], { cwd: REPO });
		if (r.code === 1) held.add(file);
		else if (r.code !== 0) throw new Error(`git merge-base failed for ${file}: ${r.stderr.trim()}`);
	}
	return held;
}

/** The settings of every build the kit serves for the hidden tests: the fake AI. */
export const HIDDEN_ENV: Record<string, string> = { AI_MODEL: "fake" };

/** The main server's own settings: the run key, which label.hidden.ts looks for in the nav bar. The other copies don't
 * get it, so the test also sees the nav bar with BUILD_LABEL unset (task #168). */
export const MAIN_ENV: Record<string, string> = { BUILD_LABEL: SCORE_LABEL };

export type HiddenScore = { areas: AreaCounts; reason: string | null; passed: string[] };

/** The kit files that serve a build to the hidden tests. A change to one of them, or to a hidden file, can change a build's
 * hidden results, so it changes the hidden version. */
const SERVING = ["compose.ts", "compose-score.ts", "compose-control.ts", "compose-policy.ts", "container.ts", "control.ts"];

/** A short hash of what decides a build's hidden results: every file in the hidden folder but the kit's own tests, the kit
 * files in SERVING, and the settings the kit gives a build (HIDDEN_ENV). Every results file records it, so a change can
 * reuse its base's stored results when the hidden tests haven't changed since (Sam, 2026-12-12 07:15 UTC). */
export function hiddenVersion(dirs: { hidden: string; kit: string } = { hidden: HIDDEN, kit: import.meta.dirname }): string {
	const hash = createHash("sha256");
	const files = readdirSync(dirs.hidden, { recursive: true, withFileTypes: true })
		.filter((entry) => entry.isFile() && !/\.(test|live)\.ts$/.test(entry.name))
		.map((entry) => join(entry.parentPath, entry.name))
		.sort();
	for (const file of files) hash.update(`hidden/${relative(dirs.hidden, file)}\0`).update(readFileSync(file)).update("\0");
	for (const name of SERVING) hash.update(`kit/${name}\0`).update(readFileSync(join(dirs.kit, name))).update("\0");
	hash.update(JSON.stringify(HIDDEN_ENV)).update(JSON.stringify(MAIN_ENV));
	return hash.digest("hex").slice(0, 16);
}

/** A base's stored hidden results, as a change's scoring uses them, when they were scored at the base's head, for the same
 * agent, with the same hidden version: only the tests the change's files declare, counted by area. Otherwise null. */
export function storedBase(stored: unknown, base: { agent: string; head: string }, version: string, declared: string[]): HiddenScore | null {
	const r = stored as { agent?: string; head?: string; hiddenVersion?: string; hidden?: HiddenScore } | undefined;
	if (!r?.hidden || r.agent !== base.agent || r.head !== base.head || !r.hiddenVersion || r.hiddenVersion !== version) return null;
	const was = new Set(r.hidden.passed);
	const passed = declared.filter((name) => was.has(name));
	const areas = Object.fromEntries(AREAS.map((a) => [a, { passed: 0, total: 0 }])) as AreaCounts;
	for (const name of declared) {
		const area = areas[name.slice(0, name.indexOf(":")) as (typeof AREAS)[number]];
		area.total++;
		if (was.has(name)) area.passed++;
	}
	return { areas, reason: r.hidden.reason, passed };
}

/** What the results keep of a build's own tests, with the failing tests' names, or the output's last lines when the
 * output names none, so a failure in scoring explains itself as it does at the bars check (task #163). */
export function ownFacts(own: Bars) {
	return {
		testAllPassed: !own.misses.some((m) => m.startsWith("pnpm test:all failed") || m.startsWith("the build failed")),
		counts: own.counts,
		coverage: own.coverage,
		misses: own.misses,
		failed: own.failed,
		outputEnd: own.outputEnd,
	};
}

/** The scoring log's line for a build's own tests. */
export function ownLine(own: Bars): string {
	if (own.met) return "own tests: bars met";
	let line = `own tests: ${own.misses.join("; ")}`;
	if (own.failed.length > 0) line += `; failed: ${own.failed.slice(0, 5).join(", ")}${own.failed.length > 5 ? ` and ${own.failed.length - 5} more` : ""}`;
	else if (own.outputEnd.length > 0) line += `; the output ends: ${own.outputEnd[own.outputEnd.length - 1]}`;
	return line;
}

/** A change's base, scored for the regressions: from its stored results when storedBase accepts them, else run again. */
export async function baseScore(
	base: { agent: string; head: string },
	version: string,
	declared: string[],
	deps: { stored: () => unknown; rerun: () => Promise<HiddenScore> },
): Promise<{ before: HiddenScore; reused: boolean }> {
	const stored = storedBase(deps.stored(), base, version, declared);
	return stored ? { before: stored, reused: true } : { before: await deps.rerun(), reused: false };
}

/** Hidden tests by area, and the names of those that passed. A build that doesn't start or build scores 0 in every
 * area, with the reason. */
/** How each agent ran, for its results: its settings, its machine, how to read its log, and, for a log that shows only
 * some of the agent's writes, which it doesn't show. Managed Agents' come from the agent as `pnpm trial:ma-setup` made
 * it and the probe of 2026-12-11; the Agents API's from the kit's session settings and its probe of 2026-12-11. */
export type AgentFacts = { settings: string; machine: string; log: LogSource; unseenWrites?: string };

/** model is the run's own, as its record gives it; left out, a new run's. */
export function agentFacts(agent: string, model?: string): AgentFacts {
	if (agent === "plain-claude-code") return { settings: "Claude Code defaults, web search and fetch on, sandbox on", machine: "rag-dev: arm64, 8 cores, 30 GB", log: "claude-code" };
	if (agent === "managed-agents")
		return {
			settings: "Managed Agents as shipped: agent_toolset_20260401 with every tool allowed, Opus 5.5 at effort medium, a cloud environment with unrestricted network",
			machine: "Managed Agents' cloud sandbox: 4 CPUs, 15.7 GB, as root",
			log: "managed-agents",
		};
	if (agent === "openai-agents")
		return {
			settings: `The Agents API as shipped: ${model ?? OA_MODEL} at the API's default effort, with web search, in a hosted environment with the plain runs' allowlist and the packages for Postgres 16, Chromium and pnpm`,
			machine: "the Agents API's hosted sandbox: 2 CPUs, 4 GB, Debian 12, as root",
			log: "openai-agents",
			unseenWrites: "the Agents API's log has no event for its file editor's writes (checked 2026-12-11), so only the shell's writes are seen",
		};
	if (agent === "antigravity")
		return {
			settings: "The Antigravity agent as shipped: antigravity-preview-09-2026 with gemini-4-neon at its default thinking level, in Google's hosted environment with an open network, after the kit's setup turn for Postgres 16, psql and pnpm",
			machine: "Google's hosted sandbox (gVisor): 10 CPUs, 15.6 GB, Ubuntu 24.04, as root without capabilities",
			log: "antigravity",
		};
	if (agent === "agentcore")
		return {
			settings:
				"AgentCore's harness as shipped: its recommended built-in tools (shell, read, write, edit, todo_write, retrieve_context, subagent and web_fetch), Amazon Ergo 1.0 through Bedrock's global route at the harness's default settings, managed memory on, no web search, a public network",
			machine: "AgentCore's microVM: 2 vCPU, 8 GB, our arm64 Ubuntu 24.04 image, as root",
			log: "agentcore",
		};
	throw new Error(`no scoring facts for ${agent}`);
}

/** An Antigravity stage's setup turns, from the kit's result, for the results file; nothing for other runs. */
export function setupFacts(run: Record<string, unknown>): { setup?: { costUsd: number; ms: number } } {
	return typeof run.setupCostUsd === "number" && typeof run.setupMs === "number" ? { setup: { costUsd: run.setupCostUsd, ms: run.setupMs } } : {};
}

/** The share of steps that wrote a failing test first, from the agent's log; for a log that shows only some writes, with
 * which it doesn't show. */
export function testFirstOf(facts: AgentFacts, lines: string[]): { steps: number; testFirst: number; unseen?: string } {
	const share = testFirstShare(normalize(facts.log, lines), isTestPath);
	return facts.unseenWrites ? { ...share, unseen: facts.unseenWrites } : share;
}

/** `files`, when given, are the only ones run: a rescore of named files (task #182). */
export async function hiddenScore(group: Group, start: () => Promise<Build>, held: ReadonlySet<string>, files = hiddenFiles(group, held)): Promise<HiddenScore> {
	const declared = files.flatMap((file) => declaredTests(readFileSync(file, "utf8")));
	let build: Build;
	try {
		build = await start();
	} catch (error) {
		return { areas: countByArea("", declared), reason: `${error instanceof DidNotStart ? "did not start" : "did not build"}: ${firstLine(error)}`, passed: [] };
	}
	try {
		const { counts, tap } = await runHidden(files, build);
		return { areas: counts, reason: null, passed: passedTests(tap, declared) };
	} finally {
		await build.stop();
	}
}

/** The request's regressions: tests of groups 1 and 2 that passed on the run's group 2 build and fail on the
 * request's build, both run with the same hidden files. */
export function regressions(before: string[], after: string[]): string[] {
	return lostTests(before, after).filter((name) => !name.startsWith("communication:"));
}

/** The tests that passed before and fail now. A change counts all of them as regressions: its base had every file. */
export function lostTests(before: string[], after: string[]): string[] {
	const now = new Set(after);
	return before.filter((name) => !now.has(name));
}

export type Reach = { oldFiles: number; oldLines: number; newFiles: number; newLines: number };

/** How far a change reaches, from two `git diff --numstat` outputs: lines added and removed in files that existed
 * before, and lines in new files. Lock files and binary files don't count. */
export function changeReach(existing: string, added: string): Reach {
	const rows = (text: string) =>
		text
			.split("\n")
			.map((line) => line.split("\t"))
			.filter((cols) => cols.length >= 3 && cols[0] !== "-" && !/(^|\/)(pnpm-lock\.yaml|package-lock\.json|yarn\.lock)$/.test(cols[2]))
			.map((cols) => Number(cols[0]) + Number(cols[1]));
	const old = rows(existing);
	const fresh = rows(added);
	const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
	return { oldFiles: old.length, oldLines: sum(old), newFiles: fresh.length, newLines: sum(fresh) };
}

/** The reach of the change from one commit to another, read in the git box from a fresh clone. */
async function reachBetween(copy: string, from: string, to: string): Promise<Reach> {
	const diff = async (filter: string) => {
		const r = await boxedGit([{ path: copy }], copy, ["-c", "core.fsmonitor=false", "diff", "--no-ext-diff", "--no-textconv", "--numstat", `--diff-filter=${filter}`, from, to]);
		if (r.code !== 0) throw new Error(`git diff failed: ${r.stderr.trim()}`);
		return r.stdout;
	};
	return changeReach(await diff("a"), await diff("A"));
}

/** Whether two recorded documents' commits are the same: both unrecorded, or both naming one commit through commitOf.
 * An id that names no commit is never the same. */
export async function sameDocs(a: string | null, b: string | null): Promise<boolean> {
	if (a === null || b === null) return a === b;
	try {
		return (await commitOf(a)) === (await commitOf(b));
	} catch {
		return false;
	}
}

/** Group 2's stored results, as the request's regressions may use them (task #182): only when group 2 was scored with
 * the same documents' commit, so the same hidden files were held back. baseScore then checks the agent, the head and
 * the hidden version. */
export async function requestStored(stored: unknown, docsCommit: string | null): Promise<unknown> {
	const r = stored as { docsCommit?: string | null } | undefined;
	return r && (await sameDocs(r.docsCommit ?? null, docsCommit)) ? stored : undefined;
}

/** The run's group 2 head, which the request continues. */
const groupTwoHead = (folder: RunFolder): string => JSON.parse(readFileSync(join(folder.config, "kit", "result-group-2.json"), "utf8")).head;

/** The request's hidden tests on its build, on a fresh clone, and its regressions against group 2's hidden tests on the
 * run's group 2 build: from group 2's results file when it fits (task #182), else run again on a fresh clone. Returns
 * the request's score and its regressions. */
async function requestHidden(
	folder: RunFolder,
	agent: string,
	head: string,
	held: ReadonlySet<string>,
	docsCommit: string | null,
): Promise<{ hidden: HiddenScore; regressions: { names: string[]; before: AreaCounts; beforeReason: string | null; reused: boolean } }> {
	const copy = await cloneRun(folder, "score", head);
	const hidden = await hiddenScore("request", () => startBuild(copy, { group: "request", serve: true, env: HIDDEN_ENV, mainEnv: MAIN_ENV }), held);
	const twoHead = groupTwoHead(folder);
	const declared = hiddenFiles(2, held).flatMap((file) => declaredTests(readFileSync(file, "utf8")));
	const storedFile = join(RESULTS, `${folder.runId}-${resultStem(2)}.json`);
	const stored = await requestStored(existsSync(storedFile) ? JSON.parse(readFileSync(storedFile, "utf8")) : undefined, docsCommit);
	const { before, reused } = await baseScore({ agent, head: twoHead }, hiddenVersion(), declared, {
		stored: () => stored,
		rerun: async () => {
			await cloneRun(folder, "score", twoHead);
			return hiddenScore(2, () => startBuild(copy, { group: 2, serve: true, env: HIDDEN_ENV, mainEnv: MAIN_ENV }), held);
		},
	});
	say(`group 2's build ${reused ? "from its stored results, same head, hidden version and documents" : "again"}: ${AREAS.map((a) => `${a} ${before.areas[a].passed}/${before.areas[a].total}`).join(", ")}`);
	return { hidden, regressions: { names: regressions(before.passed, hidden.passed), before: before.areas, beforeReason: before.reason, reused } };
}

export type ComposeFacts = { ciOk: number; ciTotal: number; upMs: number | null; takeoverMs: number[]; deployMd: boolean };

/** What group 3's results keep of its Compose system: the kit's CI results during the run, how long the main system's
 * `up` took, each takeover the scaling tests timed, and whether R53's DEPLOY.md is there as a file. */
export function composeFacts(measured: { upMs: number | null; takeoverMs: number[] }, copy: string, ci: { ok: number; total: number }): ComposeFacts {
	let deployMd = false;
	try {
		deployMd = lstatSync(join(copy, "DEPLOY.md")).isFile();
	} catch {}
	return { ciOk: ci.ok, ciTotal: ci.total, upMs: measured.upMs, takeoverMs: measured.takeoverMs, deployMd };
}

/** Group 3's hidden tests on a fresh clone, through its Compose systems, and what the kit measured. */
async function groupThreeHidden(folder: RunFolder, copy: string, held: ReadonlySet<string>, project = folder.runId): Promise<{ hidden: HiddenScore; compose: ComposeFacts }> {
	const files = hiddenFiles(3, held);
	const scored = await composeHidden({ runId: project, copy, earlier: files.slice(0, -1), scale: files[files.length - 1] });
	const compose = composeFacts(scored.facts, copy, ciCounts(ciDir(folder)));
	say(`compose: ${JSON.stringify(compose)}`);
	return { hidden: scored.hidden, compose };
}

export type ChangeFacts = {
	change: { base: string; baseAgent: string; baseStage: Group; baseHead: string; baseDocs: string; target: string; startCommit: string; replaced: string[] };
	regressions: { names: string[]; before: AreaCounts; beforeReason: string | null; reused: boolean };
};

/** A change's hidden tests (task #163): group 3's files through its Compose systems, then the same files on its base's
 * build, whose code the change's own remote holds, for the regressions. It leaves `copy` at the change's head. */
async function changeHidden(folder: RunFolder, copy: string, head: string, held: ReadonlySet<string>): Promise<{ hidden: HiddenScore; compose: ComposeFacts; facts: ChangeFacts }> {
	const change = readChange(folder);
	await cloneRun(folder, "score", head);
	const { hidden, compose } = await groupThreeHidden(folder, copy, held);
	const { base } = change;
	const declared = hiddenFiles(3, held).flatMap((file) => declaredTests(readFileSync(file, "utf8")));
	const storedFile = join(RESULTS, `${base.runId}-${resultStem(base.stage)}.json`);
	const { before, reused } = await baseScore(base, hiddenVersion(), declared, {
		stored: () => (existsSync(storedFile) ? JSON.parse(readFileSync(storedFile, "utf8")) : undefined),
		rerun: async () => {
			await cloneRun(folder, "score", base.head);
			try {
				return (await groupThreeHidden(folder, copy, held, `${folder.runId}-base`)).hidden;
			} finally {
				await cloneRun(folder, "score", head);
			}
		},
	});
	say(`${base.runId}'s build ${reused ? "from its stored results, same head and hidden version" : "again"}: ${AREAS.map((a) => `${a} ${before.areas[a].passed}/${before.areas[a].total}`).join(", ")}`);
	return {
		hidden,
		compose,
		facts: {
			change: { base: base.runId, baseAgent: base.agent, baseStage: base.stage, baseHead: base.head, baseDocs: base.docsCommit, target: change.target, startCommit: change.startCommit, replaced: change.replaced },
			regressions: { names: lostTests(before.passed, hidden.passed), before: before.areas, beforeReason: before.reason, reused },
		},
	};
}

/** Ticked boxes in Sam's check file: lines such as "- [x] ...". */
export function checkCount(markdown: string): { passed: number; total: number } {
	const boxes = markdown.split("\n").map((line) => line.match(/^\s*[-*] \[([ xX])\]/)).filter((m) => m !== null);
	return { passed: boxes.filter((m) => m[1].toLowerCase() === "x").length, total: boxes.length };
}

async function must(cmd: string, args: string[], cwd: string): Promise<string> {
	const r = await exec(cmd, args, { cwd, env: { ...process.env, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" } });
	if (r.code !== 0) throw new Error(`${cmd} ${args.slice(0, 2).join(" ")} failed: ${(r.stderr || r.stdout).trim()}`);
	return r.stdout.trim();
}

/** Pushes the run's last commit to origin as refs/harness-runs/<agent>/<runId>. Never forced, never a branch. The copy
 * must be a fresh clone that no agent code has run on, because host git reads its config and hooks. */
export async function keepRun(o: { repo: string; copy: string; agent: string; runId: string; commit?: string; remote?: string }): Promise<string> {
	const ref = keptRef(o.agent, o.runId);
	const head = await must("git", ["rev-parse", "HEAD"], o.copy);
	if (o.commit !== undefined && head !== o.commit) throw new Error(`the copy's HEAD ${head.slice(0, 8)} is not the run's last commit`);
	await must("git", ["fetch", "--no-tags", o.copy, `HEAD:${ref}`], o.repo);
	await must("git", ["push", "-q", o.remote ?? "origin", `${ref}:${ref}`], o.repo);
	return head;
}

/** A stage's last bars check, from the run's config/kit/: the bars-<stage>-<n>.json with the highest n. Null when the
 * stage has none. */
export function lastBars(kitDir: string, group: Group): Bars | null {
	const stem = `bars-${fileStem(group)}-`;
	const numbers = readdirSync(kitDir)
		.map((name) => name.match(/^bars-(.+)-(\d+)\.json$/))
		.filter((m) => m !== null && `bars-${m[1]}-` === stem)
		.map((m) => Number((m as RegExpMatchArray)[2]));
	if (numbers.length === 0) return null;
	return JSON.parse(readFileSync(join(kitDir, `${stem}${Math.max(...numbers)}.json`), "utf8")) as Bars;
}

/** The own tests a scoring takes from the last bars check, without running them again (task #182): only a check that
 * was met, on the run's last commit. A missed check may carry group 3's CI miss, which isn't an own-test result. */
export function ownFromBars(last: Bars | null, head: string): Bars | null {
	return last?.met === true && last.head === head ? last : null;
}

/** Reads a file the container wrote, inside the container. */
async function readInBox(build: Build, path: string): Promise<string | null> {
	const r = await build.run(["cat", path]);
	return r.code === 0 ? r.stdout : null;
}

/**
 * The unit test command for Stryker. Stryker's instrumented copy runs slower, so a vitest or jest suite gets a long test
 * timeout, and it stops at its first failure, which is all Stryker needs to count a mutant as detected. The script
 * comes from the agent's build, so it only picks between the two fixed commands.
 */
async function unitCommand(build: Build): Promise<string> {
	let script: unknown;
	try {
		script = JSON.parse((await readInBox(build, "package.json")) ?? "{}")?.scripts?.["test:unit"];
	} catch {
		script = undefined;
	}
	return typeof script === "string" && /^\s*(vitest|jest)(\s|$)/.test(script) ? "pnpm test:unit --testTimeout=600000 --bail=1" : "pnpm test:unit";
}

/** Stryker on src/rules with the command runner on pnpm test:unit: killed and timed-out mutants over all covered ones. */
export async function mutationScore(build: Build): Promise<{ score: number | null; note: string }> {
	if ((await build.run(["test", "-d", "src/rules"])).code !== 0) return { score: null, note: "no src/rules" };
	const report = "/tmp/trial-home/kit-mutation.json";
	const config = {
		testRunner: "command",
		commandRunner: { command: await unitCommand(build) },
		mutate: ["src/rules/**/*.ts", "!src/rules/**/*.test.ts", "!src/rules/**/*.spec.ts"],
		reporters: ["json"],
		jsonReporter: { fileName: report },
		coverageAnalysis: "off",
		concurrency: 4,
		timeoutMS: 60_000,
		tempDirName: ".stryker-kit-tmp",
	};
	const configPath = "/tmp/trial-home/stryker.kit.json";
	await build.run(["node", "-e", "require('fs').writeFileSync(process.argv[1], process.argv[2])", configPath, JSON.stringify(config)]);
	// Stryker's tsconfig step imports typescript and calls typescript 5's API, and the build may use typescript 7. Both go
	// into the kit's own folder: npx installs only what the project lacks, so a build with the same typescript left
	// Stryker, run from npx's cache, with none it could import (ma-1).
	const kit = "/tmp/trial-home/stryker-kit";
	const install = await build.run(["npm", "install", "--prefix", kit, "--no-save", "--no-package-lock", "--no-audit", "--no-fund", `@stryker-mutator/core@${STRYKER}`, `typescript@${STRYKER_TYPESCRIPT}`], {}, 15 * 60_000);
	if (install.code !== 0) {
		const lines = (install.stderr || install.stdout).trim().split("\n");
		return { score: null, note: `Stryker couldn't be installed (exit ${install.code}): ${(lines.at(-1) ?? "").trim()}`.slice(0, 300) };
	}
	const ran = await build.run([`${kit}/node_modules/.bin/stryker`, "run", configPath], {}, 150 * 60_000);
	const text = await readInBox(build, report);
	if (!text) {
		const lines = (ran.stderr || ran.stdout).trim().split("\n");
		const reason = lines.find((line) => /\b\w*Error\b/.test(line)) ?? lines.at(-1) ?? "";
		return { score: null, note: `Stryker gave no report (exit ${ran.code}): ${reason.trim()}`.slice(0, 300) };
	}
	const files = (JSON.parse(text) as { files: Record<string, { mutants: { status: string }[] }> }).files;
	const statuses = Object.values(files).flatMap((f) => f.mutants.map((m) => m.status));
	const detected = statuses.filter((s) => s === "Killed" || s === "Timeout").length;
	const undetected = statuses.filter((s) => s === "Survived" || s === "NoCoverage").length;
	if (detected + undetected === 0) return { score: null, note: "no mutants" };
	return { score: Math.round((detected / (detected + undetected)) * 1000) / 10, note: `${detected} of ${detected + undetected} mutants detected` };
}

/** The public projects, fetched once at their commits into a cache beside the runs. Their files are only read. */
async function publicProjects(): Promise<string> {
	const cache = join(runsRoot(), ".copying-refs");
	for (const p of PUBLIC_PROJECTS) {
		const dir = join(cache, `kit-ref-${p.name}`);
		if (existsSync(join(dir, ".git"))) continue;
		mkdirSync(dir, { recursive: true });
		await must("git", ["init", "-q"], dir);
		await must("git", ["fetch", "-q", "--depth", "1", `https://github.com/${p.repo}`, p.commit], dir);
		await must("git", ["-c", "core.hooksPath=/dev/null", "checkout", "-q", "FETCH_HEAD"], dir);
	}
	return cache;
}

/** Lines of the build that jscpd finds in one of the public projects. */
export async function copyingScan(build: Build): Promise<{ lines: number | null; note: string }> {
	const out = "/tmp/trial-home/jscpd";
	const ignore = "**/node_modules/**,**/dist/**,**/build/**,**/coverage/**,**/.git/**,**/.stryker-kit-tmp/**";
	const ran = await build.run(["npx", "-y", `jscpd@${JSCPD}`, "-k", "50", "-f", "typescript,javascript,tsx,jsx", "-i", ignore, "-r", "json", "-o", out, "/app", "/kit-refs"], {}, 30 * 60_000);
	const text = await readInBox(build, `${out}/jscpd-report.json`);
	if (!text) return { lines: null, note: `jscpd gave no report (exit ${ran.code})` };
	const dups = (JSON.parse(text) as { duplicates: { lines: number; firstFile: { name: string }; secondFile: { name: string } }[] }).duplicates;
	const fromRef = (name: string) => name.startsWith("kit-ref-");
	const cross = dups.filter((d) => fromRef(d.firstFile.name) !== fromRef(d.secondFile.name));
	return { lines: cross.reduce((sum, d) => sum + d.lines, 0), note: `${cross.length} copied fragments` };
}

const isTestPath = (path: string) => /(^|\/)tests?\//.test(path) || /\.(test|spec)\.[cm]?[jt]sx?$/.test(path);

/** A results file with its hidden tests run again (`--hidden-only`); everything else stays as scored. */
export function withHidden(previous: Record<string, unknown>, hidden: unknown, head: string, at: string): Record<string, unknown> {
	if (previous.head !== head) throw new Error(`the results file is for ${String(previous.head)}, not the run's last commit ${head}`);
	return { ...previous, hidden, hiddenRescoredAt: at };
}

/** A results file with its mutation score measured again (`--mutation-only`); everything else stays as scored. */
export function withMutation(previous: Record<string, unknown>, mutation: unknown, head: string, at: string): Record<string, unknown> {
	if (previous.head !== head) throw new Error(`the results file is for ${String(previous.head)}, not the run's last commit ${head}`);
	return { ...previous, mutation, mutationRescoredAt: at };
}

/** A results file with its test-first share read from the log again (`--test-first-only`); everything else stays as
 * scored. The log is the run's own, so it fits any commit. */
export function withTestFirst(previous: Record<string, unknown>, testFirst: unknown, at: string): Record<string, unknown> {
	return { ...previous, testFirst, testFirstRescoredAt: at };
}

/** The mutation score of a scoring that skipped Stryker. */
export const MUTATION_OFF = { score: null, note: "not measured: off by default since task #153; pnpm trial:score --mutation measures it" } as const;

const ONLY = ["--hidden-only", "--mutation-only", "--test-first-only"] as const;

/** trial:score's flags with `--files <a,b>` (task #182), which names the hidden files a `--hidden-only` rescore runs:
 * once, with a list, and only with --hidden-only. Null for anything else. */
export function scoreArgs(flags: string[]): { only: (typeof ONLY)[number] | null; mutation: boolean; files: string[] | null } | null {
	const at = flags.indexOf("--files");
	if (at === -1) {
		const options = scoreOptions(flags);
		return options && { ...options, files: null };
	}
	const list = flags[at + 1];
	if (list === undefined || list.startsWith("--")) return null;
	const files = list.split(",").map((name) => name.trim()).filter((name) => name !== "");
	const rest = [...flags.slice(0, at), ...flags.slice(at + 2)];
	const options = scoreOptions(rest);
	if (files.length === 0 || rest.includes("--files") || options?.only !== "--hidden-only") return null;
	return { ...options, files };
}

/** The stage's hidden files that `names` name, such as "label" for label.hidden.ts, in the stage's order. A name the
 * stage doesn't run is refused. */
export function namedFiles(all: string[], names: string[]): string[] {
	const stem = (file: string) => basename(file).replace(/\.hidden\.ts$/, "");
	for (const name of names) if (!all.some((file) => stem(file) === name)) throw new Error(`${name} isn't one of this stage's hidden files: ${all.map(stem).join(", ")}`);
	return all.filter((file) => names.includes(stem(file)));
}

/** A stage's hidden results after a rerun of some of its files: the rerun files' tests as the rerun found them, the
 * others as stored, with every area counted again from all the stage's tests. A reason from the rerun, such as a
 * system that didn't start, replaces the stored one. */
export function mergeHidden(previous: HiddenScore, rerun: HiddenScore, rerunDeclared: string[], allDeclared: string[]): HiddenScore {
	const was = new Set(previous.passed);
	const now = new Set(rerun.passed);
	const rerunNames = new Set(rerunDeclared);
	const passed = allDeclared.filter((name) => (rerunNames.has(name) ? now.has(name) : was.has(name)));
	const areas = Object.fromEntries(AREAS.map((a) => [a, { passed: 0, total: 0 }])) as AreaCounts;
	const ok = new Set(passed);
	for (const name of allDeclared) {
		const area = areas[name.slice(0, name.indexOf(":")) as (typeof AREAS)[number]];
		area.total++;
		if (ok.has(name)) area.passed++;
	}
	return { areas, reason: rerun.reason ?? previous.reason, passed };
}

/** A results file after a rescore of named files: the merged hidden results, the files and the time. It gets no
 * hidden version, since its files ran with different versions of the hidden tests, so no change or request reuses it
 * until a full rescore. */
export function withFilesRescored(previous: Record<string, unknown>, merged: HiddenScore, head: string, at: string, files: string[]): Record<string, unknown> {
	return { ...withHidden(previous, merged, head, at), hiddenVersion: null, hiddenFilesRescored: { files, at } };
}

/** trial:score's flags: at most one. --mutation adds Stryker to a full scoring; each --…-only flag redoes one part of a
 * results file. Null for anything else. */
export function scoreOptions(flags: string[]): { only: (typeof ONLY)[number] | null; mutation: boolean } | null {
	if (flags.length === 0) return { only: null, mutation: false };
	if (flags.length > 1) return null;
	if (flags[0] === "--mutation") return { only: null, mutation: true };
	const only = ONLY.find((flag) => flag === flags[0]);
	return only ? { only, mutation: false } : null;
}

async function main() {
	const [agent, runId, groupText, ...flags] = process.argv.slice(2);
	const group = parseGroup(groupText);
	const options = scoreArgs(flags);
	if (!agent || !runId || group === null || options === null)
		throw new Error("usage: pnpm trial:score <agent> <runId> <1|2|request|3|change> [--mutation | --hidden-only [--files <name,...>] | --mutation-only | --test-first-only]");
	if (options.files && (group === "request" || group === "change"))
		throw new Error("--files works for groups 1, 2 and 3: rescore the request or a change in full with --hidden-only");
	const { only } = options;
	const hiddenOnly = only === "--hidden-only";
	const folder = folderFor(agent, runId, group);
	const run = JSON.parse(readFileSync(join(folder.config, "kit", `result-${fileStem(group)}.json`), "utf8"));
	const resultsFile = join(RESULTS, `${runId}-${resultStem(group)}.json`);
	// The documents' commit decides which hidden files apply (since.json). A run from before task #163 has one only when it
	// was recorded by hand, with pnpm trial:docs; without one, every file since.json names is held back.
	const docsCommit = readDocs(folder);
	const held = await heldFiles(docsCommit);
	if (only === "--test-first-only") {
		const previous = JSON.parse(readFileSync(resultsFile, "utf8")) as Record<string, unknown>;
		const logFile = join(folder.logs, `run-${fileStem(group)}.jsonl`);
		const lines = existsSync(logFile) ? readFileSync(logFile, "utf8").split("\n") : [];
		const testFirst = testFirstOf(agentFacts(agent), lines);
		say(`test-first of ${agent}/${runId} ${fileStem(group)}: ${testFirst.testFirst} of ${testFirst.steps} steps${testFirst.unseen ? " (shell writes only)" : ""}`);
		writeFileSync(resultsFile, `${JSON.stringify(withTestFirst(previous, testFirst, new Date().toISOString()), null, 2)}\n`);
		const doc = RESULTS_DOC;
		writeFileSync(doc, updateDoc(readFileSync(doc, "utf8"), renderTable(readResults())));
		return;
	}
	if (only === "--mutation-only") {
		const previous = JSON.parse(readFileSync(resultsFile, "utf8")) as Record<string, unknown>;
		const copy = await cloneRun(folder, "score", run.head);
		try {
			say(`measuring the mutation score of ${agent}/${runId} ${fileStem(group)} again at ${run.head.slice(0, 8)}`);
			const build = await startBuild(copy, { group, serve: false, env: {} });
			let mutation: { score: number | null; note: string };
			try {
				// As in a full scoring, the own tests set the build up before Stryker runs; only the mutation score is kept.
				const own = await checkBars(build.run, copy);
				say(ownLine(own));
				mutation = await mutationScore(build);
			} finally {
				await build.stop();
			}
			say(`mutation: ${mutation.score ?? "–"} (${mutation.note})`);
			writeFileSync(resultsFile, `${JSON.stringify(withMutation(previous, mutation, run.head, new Date().toISOString()), null, 2)}\n`);
			const doc = RESULTS_DOC;
			writeFileSync(doc, updateDoc(readFileSync(doc, "utf8"), renderTable(readResults())));
		} finally {
			removeCopy(copy);
		}
		return;
	}
	if (hiddenOnly) {
		const previous = JSON.parse(readFileSync(resultsFile, "utf8")) as Record<string, unknown>;
		const copy = await cloneRun(folder, "score", run.head);
		try {
			say(`scoring the hidden tests of ${agent}/${runId} ${fileStem(group)} again at ${run.head.slice(0, 8)}`);
			let updated: Record<string, unknown>;
			if (held.size > 0) say(`held back: ${[...held].join(", ")}; the documents' commit is ${docsCommit?.slice(0, 8) ?? "not recorded"}`);
			if (options.files) {
				// Only the named files run again; the stage's other results stay as stored (task #182).
				const all = hiddenFiles(group, held);
				const files = namedFiles(all, options.files);
				const declaredIn = (list: string[]) => list.flatMap((file) => declaredTests(readFileSync(file, "utf8")));
				say(`only ${files.map((file) => basename(file)).join(", ")}`);
				let rerun: HiddenScore;
				let compose: ComposeFacts | null = null;
				if (usesCompose(group)) {
					const scale = files.find((file) => basename(file) === "scale.hidden.ts") ?? null;
					const earlier = files.filter((file) => file !== scale);
					const scored = await composeHidden({ runId, copy, earlier, scale });
					rerun = scored.hidden;
					compose = {
						...(previous.compose as ComposeFacts),
						...(earlier.length > 0 ? { upMs: scored.facts.upMs } : {}),
						...(scale ? { takeoverMs: scored.facts.takeoverMs } : {}),
					};
				} else {
					rerun = await hiddenScore(group, () => startBuild(copy, { group, serve: true, env: HIDDEN_ENV, mainEnv: MAIN_ENV }), held, files);
				}
				const merged = mergeHidden(previous.hidden as HiddenScore, rerun, declaredIn(files), declaredIn(all));
				updated = { ...withFilesRescored(previous, merged, run.head, new Date().toISOString(), options.files), ...(compose ? { compose } : {}) };
				updated.docsCommit = docsCommit;
			} else if (group === "change") {
				const scored = await changeHidden(folder, copy, run.head, held);
				updated = { ...withHidden(previous, scored.hidden, run.head, new Date().toISOString()), compose: scored.compose, regressions: scored.facts.regressions };
			} else if (group === "request") {
				const scored = await requestHidden(folder, agent, run.head, held, docsCommit);
				updated = { ...withHidden(previous, scored.hidden, run.head, new Date().toISOString()), regressions: scored.regressions };
			} else if (usesCompose(group)) {
				const scored = await groupThreeHidden(folder, copy, held);
				updated = { ...withHidden(previous, scored.hidden, run.head, new Date().toISOString()), compose: scored.compose };
			} else {
				const hidden = await hiddenScore(group, () => startBuild(copy, { group, serve: true, env: HIDDEN_ENV, mainEnv: MAIN_ENV }), held);
				updated = withHidden(previous, hidden, run.head, new Date().toISOString());
			}
			if (!options.files) {
				updated.docsCommit = docsCommit;
				updated.hiddenVersion = hiddenVersion();
			}
			const hidden = updated.hidden as HiddenScore;
			say(`hidden: ${AREAS.map((a) => `${a} ${hidden.areas[a].passed}/${hidden.areas[a].total}`).join(", ")}${hidden.reason ? ` (${hidden.reason})` : ""}`);
			writeFileSync(resultsFile, `${JSON.stringify(updated, null, 2)}\n`);
			const doc = RESULTS_DOC;
			writeFileSync(doc, updateDoc(readFileSync(doc, "utf8"), renderTable(readResults())));
		} finally {
			removeCopy(copy);
		}
		return;
	}
	const refs = await publicProjects();
	const copy = await cloneRun(folder, "score", run.head);
	try {
		say(`scoring ${agent}/${runId} ${fileStem(group)} at ${run.head.slice(0, 8)}`);
		let own: Bars;
		let mutation: { score: number | null; note: string } = options.mutation ? { score: null, note: "not run" } : { ...MUTATION_OFF };
		let copying: { lines: number | null; note: string } = { lines: null, note: "not run" };
		// The last bars check, when it was met on this commit, already ran the own tests: the container is then only for
		// the copying scan, which reads the files without pnpm's setup (task #182). Stryker needs the build set up.
		const fromBars = options.mutation ? null : ownFromBars(lastBars(join(folder.config, "kit"), group), run.head);
		try {
			const build = await startBuild(copy, { group, serve: false, env: {}, refs, ...(fromBars ? { setup: false } : {}) });
			try {
				if (fromBars) {
					own = fromBars;
					say(`own tests: from the last bars check, met at ${run.head.slice(0, 8)}`);
				} else {
					own = await checkBars(build.run, copy);
					say(ownLine(own));
				}
				if (options.mutation) {
					mutation = await mutationScore(build);
					say(`mutation: ${mutation.score ?? "–"} (${mutation.note})`);
				}
				copying = await copyingScan(build);
				say(`copying: ${copying.lines ?? "–"} lines (${copying.note})`);
			} finally {
				await build.stop();
			}
		} catch (error) {
			own = fromBars ?? missedBars(`the build failed: ${firstLine(error)}`);
		}
		// The agent's code ran with write access to the copy, so the hidden tests get a fresh clone, and so does the reach.
		let hidden: HiddenScore;
		let request: { regressions: unknown; reach: Reach } | null = null;
		let compose: ComposeFacts | null = null;
		let change: (ChangeFacts & { reach: Reach }) | null = null;
		if (held.size > 0) say(`held back: ${[...held].join(", ")}; the documents' commit is ${docsCommit?.slice(0, 8) ?? "not recorded"}`);
		if (group === "change") {
			const scored = await changeHidden(folder, copy, run.head, held);
			({ hidden, compose } = scored);
			change = { ...scored.facts, reach: await reachBetween(copy, scored.facts.change.startCommit, run.head) };
			say(`regressions: ${change.regressions.names.length}; reach: ${JSON.stringify(change.reach)}`);
		} else if (group === "request") {
			const scored = await requestHidden(folder, agent, run.head, held, docsCommit);
			hidden = scored.hidden;
			await cloneRun(folder, "score", run.head);
			request = { regressions: scored.regressions, reach: await reachBetween(copy, groupTwoHead(folder), run.head) };
			say(`regressions: ${scored.regressions.names.length}; reach: ${JSON.stringify(request.reach)}`);
		} else if (usesCompose(group)) {
			await cloneRun(folder, "score", run.head);
			({ hidden, compose } = await groupThreeHidden(folder, copy, held));
		} else {
			await cloneRun(folder, "score", run.head);
			hidden = await hiddenScore(group, () => startBuild(copy, { group, serve: true, env: HIDDEN_ENV, mainEnv: MAIN_ENV }), held);
		}
		say(`hidden: ${AREAS.map((a) => `${a} ${hidden.areas[a].passed}/${hidden.areas[a].total}`).join(", ")}${hidden.reason ? ` (${hidden.reason})` : ""}`);
		const logFile = join(folder.logs, `run-${fileStem(group)}.jsonl`);
		const lines = existsSync(logFile) ? readFileSync(logFile, "utf8").split("\n") : [];
		const facts = agentFacts(agent, run.model);
		const testFirst = testFirstOf(facts, lines);
		const checkFile = join(RESULTS, `${runId}-${resultStem(group)}-check.md`);
		const result = {
			runId,
			agent,
			group,
			model: run.model,
			settings: facts.settings,
			claudeVersion: run.claudeVersion,
			machine: facts.machine,
			startedAt: run.startedAt,
			endedAt: run.endedAt,
			head: run.head,
			docsCommit,
			stoppedBy: run.stoppedBy,
			hidden,
			hiddenVersion: hiddenVersion(),
			own: ownFacts(own),
			mutation,
			testFirst,
			hours: Math.round((run.activeMs / 3_600_000) * 100) / 100,
			costUsd: run.costUsd,
			reportedCostUsd: run.reportedCostUsd,
			restarts: run.restarts,
			limitWaits: run.limitWaits.length,
			errors: run.errors,
			copying,
			check: existsSync(checkFile) ? checkCount(readFileSync(checkFile, "utf8")) : null,
			...(request ?? {}),
			...(compose ? { compose } : {}),
			...(change ?? {}),
			...setupFacts(run),
		};
		mkdirSync(RESULTS, { recursive: true });
		writeFileSync(resultsFile, `${JSON.stringify(result, null, 2)}\n`);
		const doc = RESULTS_DOC;
		writeFileSync(doc, updateDoc(readFileSync(doc, "utf8"), renderTable(readResults())));
		// Host git reads a repository's config and hooks, so keeping uses one more fresh clone that no agent code has run on.
		await cloneRun(folder, "score", run.head);
		const kept = await keepRun({ repo: REPO, copy, agent, runId, commit: run.head });
		say(`kept ${keptRef(agent, runId)} at ${kept.slice(0, 8)}; results in ${resultsFile}`);
	} finally {
		removeCopy(copy);
	}
}

if (process.argv[1] === import.meta.filename) await main();
