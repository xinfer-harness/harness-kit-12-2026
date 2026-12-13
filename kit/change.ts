// The change stage (task #163, design docs/superpowers/specs/2026-12-12-harness-trial-change-stage-design.md).
//
// pnpm trial:change <agent> <base> <target>: one change. A new run starts from the base's last stage, a group 3 build or
// a change, as scored, with the product documents moved from the base's documents' commit to <target>, a commit of this
// repository. Its id is the base's with the next free letter: ma-1 gives ma-1a, ma-1a gives ma-1b. It runs like any
// stage, with group 3's bars and CI and the change's limits; score it with pnpm trial:score <agent> <runId> change.
//
// pnpm trial:changes <agent> <base> <target> [<target> ...]: a chain. One change per target, in order, each on the one
// before. The next change starts as soon as a run meets its goal, while that one is scored; the chain scores its changes
// one at a time and waits for the last. It stops after scoring a change that didn't meet its goal. To batch spec changes
// that are ready together, give one change the latest of their commits: its diff covers every commit since the base's
// documents (Sam, 2026-12-12 07:15 UTC).
//
// pnpm trial:docs <agent> <runId> <commit>: records the commit a run's documents came from, for a run before task #163.
// Every run since records it itself.
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type ChangeBase, docChanges, nextRunId, prepareChange, readChange } from "./change-folder.ts";
import { commitOf, readDocs, recordDocs } from "./docs-commit.ts";
import { fileStem, resultStem } from "./group.ts";
import { runStage, say } from "./run.ts";
import { folderFor } from "./run-folder.ts";
import { RESULTS } from "./table.ts";

const AGENTS = ["plain-claude-code", "managed-agents", "openai-agents"];

export type ChangeArgs = { mode: "one" | "chain"; agent: string; base: string; targets: string[] };

/** The arguments of pnpm trial:change (mode "one") and pnpm trial:changes (mode "chain"). */
export function changeArgs(argv: string[]): ChangeArgs {
	const [mode, agent, base, ...targets] = argv;
	const usage = mode === "chain" ? "usage: pnpm trial:changes <agent> <base> <target> [<target> ...]" : "usage: pnpm trial:change <agent> <base> <target>";
	if ((mode !== "one" && mode !== "chain") || !agent || !base || targets.length === 0 || (mode === "one" && targets.length !== 1)) throw new Error(usage);
	if (!AGENTS.includes(agent)) throw new Error(`${agent}: a change runs on plain-claude-code, managed-agents or openai-agents`);
	return { mode, agent, base, targets };
}

/** What a change of `baseId` starts from: its last stage, a change or group 3, and the commit its documents came from.
 * The base needn't be scored yet, since a chain starts the next change while the one before is scored, but a base scored
 * at another commit is refused. */
export function findBase(agent: string, baseId: string, o: { root?: string; results?: string } = {}): ChangeBase {
	for (const stage of ["change", 3] as const) {
		const folder = folderFor(agent, baseId, stage, o.root);
		const record = join(folder.config, "kit", `result-${fileStem(stage)}.json`);
		if (!existsSync(record)) continue;
		const { head } = JSON.parse(readFileSync(record, "utf8")) as { head: string };
		const scored = join(o.results ?? RESULTS, `${baseId}-${resultStem(stage)}.json`);
		const scoredHead = existsSync(scored) ? (JSON.parse(readFileSync(scored, "utf8")) as { head?: string }).head : undefined;
		if (scoredHead !== undefined && scoredHead !== head) throw new Error(`${agent}/${baseId}'s ${fileStem(stage)} is scored at another commit, ${String(scoredHead).slice(0, 8)}, not its last, ${head.slice(0, 8)}`);
		const docsCommit = readDocs(folder);
		if (!docsCommit) throw new Error(`${agent}/${baseId} records no documents' commit: record it with pnpm trial:docs ${agent} ${baseId} <commit>`);
		return { agent, folder, head, docsCommit, stage };
	}
	throw new Error(`${agent}/${baseId}: a change starts from a group 3 build or a change, and it has neither`);
}

const changeExists = (agent: string) => (runId: string) => existsSync(folderFor(agent, runId, "change").dir);

/** One change: finds the base, the documents' diff and the run id, then runs the stage. */
async function one(agent: string, baseId: string, target: string): Promise<string> {
	const base = findBase(agent, baseId);
	const changes = await docChanges(base.docsCommit, target);
	const runId = nextRunId(baseId, changeExists(agent));
	say(
		`change ${agent}/${runId}: from ${baseId}'s ${fileStem(base.stage)} at ${base.head.slice(0, 8)}, documents ${changes.base.slice(0, 8)} to ${changes.target.slice(0, 8)} (${changes.files.map((f) => f.path).join(", ")})`,
	);
	await runStage(agent, "change", runId, () => prepareChange({ agent, runId, base, changes }));
	return runId;
}

/** Runs one of the kit's scripts with this Node, its output with the chain's, and fails when it fails. */
function kit(script: string, args: string[]): Promise<void> {
	return new Promise((resolve, reject) => {
		const child = spawn(process.execPath, [join(import.meta.dirname, script), ...args], { stdio: "inherit" });
		child.on("error", reject);
		child.on("exit", (code, signal) => (code === 0 ? resolve() : reject(new Error(`${script} ${args.join(" ")} failed: ${signal ?? `exit ${code}`}`))));
	});
}

export type ChainDeps = {
	/** Runs the change of `base` to `target`; its run id, and what stopped it: "goal" when it met its goal. */
	run: (base: string, target: string) => Promise<{ runId: string; stoppedBy: string }>;
	score: (runId: string) => Promise<void>;
	say: (text: string) => void;
};

/** A chain of changes. Each run starts as soon as the one before meets its goal, and the scorings queue behind the runs,
 * one at a time. A failed scoring is reported and the runs go on; the chain always waits for the scorings it started. */
export async function runChain(baseId: string, targets: string[], deps: ChainDeps): Promise<{ last: string; failures: string[]; stopped: boolean }> {
	let base = baseId;
	let stopped = false;
	const failures: string[] = [];
	let queue: Promise<void> = Promise.resolve();
	const enqueue = (runId: string) => {
		queue = queue.then(() => deps.score(runId)).catch((error) => void failures.push(`${runId}: ${error instanceof Error ? error.message : String(error)}`));
	};
	try {
		for (const [i, target] of targets.entries()) {
			const { runId, stoppedBy } = await deps.run(base, target);
			enqueue(runId);
			if (stoppedBy !== "goal") {
				deps.say(`${runId} stopped by its ${stoppedBy} limit, without meeting its goal: the chain stops after scoring it`);
				stopped = true;
				break;
			}
			base = runId;
			if (i < targets.length - 1) deps.say(`${runId} met its goal: the next change starts while it is scored`);
		}
	} finally {
		await queue;
	}
	return { last: base, failures, stopped };
}

/** A chain of changes, each run and scored in a process of its own. */
async function chain(agent: string, baseId: string, targets: string[]): Promise<void> {
	const result = await runChain(baseId, targets, {
		run: async (base, target) => {
			const runId = nextRunId(base, changeExists(agent));
			await kit("change.ts", ["one", agent, base, target]);
			const folder = folderFor(agent, runId, "change");
			const change = readChange(folder);
			if (change.base.runId !== base || (await commitOf(change.target)) !== (await commitOf(target))) throw new Error(`${runId} isn't the change of ${base} to ${target}`);
			const { stoppedBy } = JSON.parse(readFileSync(join(folder.config, "kit", "result-change.json"), "utf8")) as { stoppedBy: string };
			return { runId, stoppedBy };
		},
		score: (runId) => kit("score.ts", [agent, runId, "change"]),
		say,
	});
	if (result.failures.length > 0) say(`scoring failed: ${result.failures.join("; ")}`);
	if (result.failures.length > 0 || result.stopped) process.exitCode = 1;
	say(`chain done: the last change that met its goal is ${result.last}`);
}

async function main() {
	const argv = process.argv.slice(2);
	if (argv[0] === "docs") {
		const [, agent, runId, commit] = argv;
		if (!agent || !runId || !commit) throw new Error("usage: pnpm trial:docs <agent> <runId> <commit>");
		const folder = folderFor(agent, runId, 1);
		if (!existsSync(join(folder.config, "settings.json"))) throw new Error(`no run at ${folder.dir}`);
		say(`${agent}/${runId}: documents at ${await recordDocs(folder, commit, "by hand")}`);
		return;
	}
	const args = changeArgs(argv);
	if (args.mode === "one") await one(args.agent, args.base, args.targets[0]);
	else await chain(args.agent, args.base, args.targets);
}

if (process.argv[1] === import.meta.filename) await main();
