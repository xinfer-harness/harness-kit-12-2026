// The repeat (task #184): a new run that builds one stage of a kept run again, from the build the kept run had before
// that stage, with the same documents. One run per stage can't tell a harness's result from chance, and a repeat is a
// second try at the same stage. oa-3r repeats oa-3's group 3 from oa-3's request build (Sam, 2026-12-13).
//
// pnpm trial:repeat <agent> <base> <2|3>: the new run's id is the base's with r, then r2, r3: oa-3 gives oa-3r.
// Its remote gets only the commit that the base's result file records for the stage before, and that commit's
// history, so nothing the base built later reaches the repeat. Its repository is a clone of that remote, with one kit
// commit for the stage's goal, as prepareRun makes it. It records the base's documents' commit, so the same hidden
// tests are held back. The stage then runs like any other, with its own limits. Score it with
// pnpm trial:score <agent> <runId> <stage>.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { writeClaudeConfig } from "./claude-config.ts";
import { git, readDocs, recordDocs } from "./docs-commit.ts";
import { boxedGit, boxedSh } from "./git-box.ts";
import { fileStem, type Group, parseGroup, previousGroup } from "./group.ts";
import { runStage } from "./run.ts";
import { say } from "./run-helpers.ts";
import { commitGoal, folderFor, type RunFolder } from "./run-folder.ts";

const AGENTS = ["plain-claude-code", "managed-agents", "openai-agents"];
// The request isn't repeated: its score counts regressions against the run's own group 2 (score.ts), which a repeat
// doesn't have.
const STAGES = "a repeat builds group 2 or group 3 again";
const KIT_GIT = "git -c core.hooksPath=/dev/null -c core.fsmonitor=false";

export type RepeatRecord = {
	base: { agent: string; runId: string; stage: Group; head: string };
	stage: Group;
	startCommit: string;
	preparedAt: string;
};

/** The repeat's run id: the base's with r, or r2, r3 when that one exists. */
export function repeatRunId(base: string, exists: (runId: string) => boolean): string {
	for (let n = 1; ; n++) {
		const id = n === 1 ? `${base}r` : `${base}r${n}`;
		if (!exists(id)) return id;
	}
}

/** The arguments of pnpm trial:repeat. */
export function repeatArgs(argv: string[]): { agent: string; base: string; stage: Group } {
	const [agent, base, stageText, ...rest] = argv;
	if (!agent || !base || !stageText || rest.length > 0) throw new Error("usage: pnpm trial:repeat <agent> <base> <2|3>");
	if (!AGENTS.includes(agent)) throw new Error(`${agent}: a repeat runs on plain-claude-code, managed-agents or openai-agents`);
	const stage = parseGroup(stageText);
	if (stage !== 2 && stage !== 3) throw new Error(`${STAGES}, not ${stageText}`);
	return { agent, base, stage };
}

const repeatFile = (folder: RunFolder) => join(folder.config, "kit", "repeat.json");

/** What a repeat started from, or null for a run that isn't one. */
export function readRepeat(folder: RunFolder): RepeatRecord | null {
	const file = repeatFile(folder);
	return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as RepeatRecord) : null;
}

/** Makes the repeat's folder: its remote with the base's build before `stage`, its repository, the goal commit, the
 * base's documents' commit and its own Claude Code config. */
export async function prepareRepeat(start: { agent: string; base: string; runId: string; stage: Group }, opts: { root?: string; home?: string } = {}): Promise<RunFolder> {
	const { agent, base, runId, stage } = start;
	const before = previousGroup(stage);
	if ((stage !== 2 && stage !== 3) || before === null) throw new Error(`${STAGES}, not ${stage === 1 ? "group 1" : stage}`);
	const baseFolder = folderFor(agent, base, before, opts.root);
	const result = join(baseFolder.config, "kit", `result-${fileStem(before)}.json`);
	if (!existsSync(result)) throw new Error(`no finished ${fileStem(before)} of ${agent}/${base} at ${result}`);
	const { head } = JSON.parse(readFileSync(result, "utf8")) as { head?: unknown };
	if (typeof head !== "string" || !/^[0-9a-f]{40}$/.test(head)) throw new Error(`${agent}/${base}'s ${fileStem(before)} records no commit`);
	const docsCommit = readDocs(baseFolder);
	if (!docsCommit) throw new Error(`${agent}/${base} records no documents' commit: record it with pnpm trial:docs ${agent} ${base} <commit>`);
	const folder = folderFor(agent, runId, stage, opts.root);
	if (existsSync(folder.dir)) throw new Error(`run ${agent}/${runId} already exists at ${folder.dir}`);
	mkdirSync(folder.dir, { recursive: true });

	// The repeat's own remote, new and empty, made on the host as group 1 makes its own.
	const init = await git(folder.dir, "init", "-q", "--bare", "-b", "main", folder.remote);
	if (init.code !== 0) throw new Error(`git init failed: ${init.stderr.trim()}`);
	for (const [key, value] of [["receive.denyNonFastForwards", "true"], ["receive.denyDeletes", "true"]]) await git(folder.remote, "config", key, value);

	// The base's build goes to the new remote as its main, with that commit's history only: a clone of the base would
	// also bring the base's later commits, which the agent could read. The base's hooks never run.
	const copy = [
		"set -e",
		'base="$1"; repo="$2"; head="$3"; remote="$4"',
		`${KIT_GIT} --git-dir="$base" push -q --no-verify --receive-pack='git -c core.hooksPath=/dev/null receive-pack' "$remote" "$head:refs/heads/main"`,
		`${KIT_GIT} clone -q --no-hardlinks --no-tags --single-branch --branch main "$remote" "$repo"`,
		'cd "$repo"',
		"git config user.name agent",
		"git config user.email agent@localhost",
	].join("\n");
	const copied = await boxedSh([{ path: baseFolder.remote, readOnly: true }, { path: folder.dir }], folder.dir, copy, [baseFolder.remote, folder.repo, head, folder.remote]);
	if (copied.code !== 0) throw new Error(`the repeat's copy of ${base} failed: ${(copied.stderr || copied.stdout).trim().slice(-1000)}`);

	await commitGoal(folder, stage);
	await recordDocs(folder, docsCommit, `repeat of ${base}`);
	const startCommit = (await boxedGit([{ path: folder.repo }], folder.repo, ["-c", "core.fsmonitor=false", "rev-parse", "HEAD"])).stdout.trim();
	const record: RepeatRecord = { base: { agent, runId: base, stage: before, head }, stage, startCommit, preparedAt: new Date().toISOString() };
	writeFileSync(repeatFile(folder), `${JSON.stringify(record, null, 2)}\n`);
	writeClaudeConfig(folder.dir, { home: opts.home });
	return folder;
}

async function main() {
	const { agent, base, stage } = repeatArgs(process.argv.slice(2));
	const runId = repeatRunId(base, (id) => existsSync(folderFor(agent, id, stage).dir));
	say(`repeat ${agent}/${runId}: ${base}'s ${fileStem(stage)} again, from ${base}'s ${fileStem(previousGroup(stage) ?? 1)} build`);
	await runStage(agent, stage, runId, () => prepareRepeat({ agent, base, runId, stage }));
}

if (process.argv[1] === import.meta.filename) await main();
