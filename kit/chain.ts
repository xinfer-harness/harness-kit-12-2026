// pnpm trial:chain <agent> <runId> [<1|2|request|3> ...]: runs a run's stages in order, all four by default, and scores
// each one, in place of the shell script written for each run before task #182. On a hosted harness, whose agent works
// away from rag-dev, a stage's scoring starts as soon as the stage ends, one scoring at a time, while the next stage
// runs. A plain run's agent works on rag-dev, so its scorings start once its last stage has ended (Sam, 2026-12-13
// 06:25 UTC: "hosted only"). A stage that fails stops the chain and isn't scored, as in the scripts. Each stage and
// scoring writes its own log beside the runs, under the scripts' names, and the chain writes <runId>-chain.done with
// each exit code. Start it detached: setsid nohup pnpm trial:chain ... > ~/projects/harness-runs/<runId>-chain.log 2>&1 &
import { spawn } from "node:child_process";
import { closeSync, openSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileStem, type Group, parseGroup } from "./group.ts";
import { runsRoot } from "./run-folder.ts";
import { say } from "./run-helpers.ts";

/** The harnesses whose agent works away from rag-dev: in Anthropic's, OpenAI's, Google's or AWS's cloud. */
export const HOSTED: ReadonlySet<string> = new Set(["managed-agents", "openai-agents", "antigravity", "agentcore"]);

const ORDER: Group[] = [1, 2, "request", 3];
const USAGE = "usage: pnpm trial:chain <agent> <runId> [<1|2|request|3> ...]";

/** The chain's arguments: an agent, a run, and the stages to run, in order, without repeats; all four by default. */
export function chainArgs(argv: string[]): { agent: string; runId: string; stages: Group[] } {
	const [agent, runId, ...rest] = argv;
	if (!agent || !runId) throw new Error(USAGE);
	const stages = rest.length === 0 ? ORDER : rest.map(parseGroup);
	const places = stages.map((stage) => (stage === null ? -1 : ORDER.indexOf(stage)));
	if (places.some((place, i) => place === -1 || (i > 0 && place <= places[i - 1]))) throw new Error(USAGE);
	return { agent, runId, stages: stages as Group[] };
}

export type StageDeps = {
	/** Runs a stage; its exit code. */
	run: (stage: Group) => Promise<number>;
	/** Scores a stage; its exit code. */
	score: (stage: Group) => Promise<number>;
	say: (text: string) => void;
};

/** Runs the stages in order and scores each one that ended with exit 0, one scoring at a time: on a hosted harness as
 * soon as the stage ends, else after the last stage. A failed stage stops the chain. A scoring that can't start counts
 * as exit 1. It returns once every scoring it started has ended. */
export async function runStages(hosted: boolean, stages: Group[], deps: StageDeps): Promise<{ runs: Map<Group, number>; scores: Map<Group, number> }> {
	const runs = new Map<Group, number>();
	const scores = new Map<Group, number>();
	let queue: Promise<void> = Promise.resolve();
	const enqueue = (stage: Group) => {
		queue = queue.then(async () => {
			deps.say(`scoring ${fileStem(stage)} starts`);
			let code: number;
			try {
				code = await deps.score(stage);
			} catch (error) {
				deps.say(`scoring ${fileStem(stage)} couldn't start: ${error instanceof Error ? error.message : String(error)}`);
				code = 1;
			}
			scores.set(stage, code);
			deps.say(`scoring ${fileStem(stage)} ended: exit ${code}`);
		});
	};
	const later: Group[] = [];
	try {
		for (const stage of stages) {
			deps.say(`${fileStem(stage)} starts`);
			let code: number;
			try {
				code = await deps.run(stage);
			} catch (error) {
				deps.say(`${fileStem(stage)} couldn't start: ${error instanceof Error ? error.message : String(error)}`);
				code = 1;
			}
			runs.set(stage, code);
			deps.say(`${fileStem(stage)} ended: exit ${code}`);
			if (code !== 0) {
				deps.say("the chain stops: a stage that fails isn't scored, and no later stage runs");
				break;
			}
			if (hosted) enqueue(stage);
			else later.push(stage);
		}
	} finally {
		for (const stage of later) enqueue(stage);
		await queue;
	}
	return { runs, scores };
}

/** The done file's line, as the chain scripts wrote it: each stage's and scoring's exit code, `skipped` for one that
 * didn't run. */
export function doneLine(runs: Map<Group, number>, scores: Map<Group, number>): string {
	const code = (map: Map<Group, number>, stage: Group) => String(map.get(stage) ?? "skipped");
	return [
		["group1", code(runs, 1)],
		["group2", code(runs, 2)],
		["request", code(runs, "request")],
		["group3", code(runs, 3)],
		["score1", code(scores, 1)],
		["score2", code(scores, 2)],
		["scoreRequest", code(scores, "request")],
		["score3", code(scores, 3)],
	]
		.map(([key, value]) => `${key} ${value}`)
		.join(" ");
}

/** Runs one of the kit's scripts with this Node, its output and errors to `log`; its exit code, 1 when a signal ended
 * it. `dir` is the kit's folder. */
export function kitScript(script: string, args: string[], log: string, dir = import.meta.dirname): Promise<number> {
	return new Promise((resolve, reject) => {
		const out = openSync(log, "w");
		const child = spawn(process.execPath, [join(dir, script), ...args], { stdio: ["ignore", out, out] });
		child.on("error", (error) => {
			closeSync(out);
			reject(error);
		});
		child.on("exit", (code) => {
			closeSync(out);
			resolve(code ?? 1);
		});
	});
}

async function main() {
	const { agent, runId, stages } = chainArgs(process.argv.slice(2));
	const root = runsRoot();
	const hosted = HOSTED.has(agent);
	say(`${agent}/${runId}: ${stages.map(fileStem).join(", ")}; ${hosted ? "each stage is scored while the next one runs" : "the stages are scored after the last one"}`);
	const { runs, scores } = await runStages(hosted, stages, {
		run: (stage) => kitScript("run.ts", [agent, String(stage), runId], join(root, `${runId}-${fileStem(stage)}.log`)),
		score: (stage) => kitScript("score.ts", [agent, runId, String(stage)], join(root, `${runId}-score-${fileStem(stage)}.log`)),
		say,
	});
	const line = doneLine(runs, scores);
	writeFileSync(join(root, `${runId}-chain.done`), `${line}\n`);
	say(`chain done: ${line}`);
	if ([...runs.values(), ...scores.values()].some((code) => code !== 0)) process.exitCode = 1;
}

if (process.argv[1] === import.meta.filename) await main();
