// The agent's CI in group 3 (design section 4, task #139). A plain run can't reach Docker, so after each push to the
// run's main the kit checks out the pushed commit, runs compose.ts on it as `docker compose up` would, and writes the
// result where the agent reads it: <runDir>-ci-results/<commit>.json and latest.json, which the environment note gives
// as $HOME-ci-results. The folder is beside the run folder, not in it: the agent's sandbox may read it but not write it,
// so the agent can't put a link there for the kit to write through (security review, 2026-12-10). One job runs at a
// time, always on the newest push. The bars check at a stop asks the same runner, so the two never start one project
// twice. A job that throws becomes a failed result, and the watcher never ends the run.
import { randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ComposeSystem, Step } from "./compose.ts";
import type { RunFolder } from "./run-folder.ts";

export type CiResult = { commit: string; at: string; ok: boolean; steps: Step[] };

export type CiDeps = {
	/** A fresh checkout of the commit, as cloneRun gives it. */
	clone(head: string): Promise<string>;
	start(copy: string, onStep: (step: Step) => void): Promise<ComposeSystem>;
	remove(copy: string): void;
	now(): Date;
};

export const ciDir = (folder: Pick<RunFolder, "dir">) => `${folder.dir}-ci-results`;

/** Writes the result as the commit's file and as latest.json, each in one rename, so the agent never reads half. A
 * new temporary name each time, opened only if nothing has it, and a folder that must not be a link. */
export function writeCiResult(folder: Pick<RunFolder, "dir">, result: CiResult): void {
	const dir = ciDir(folder);
	mkdirSync(dir, { recursive: true });
	if (lstatSync(dir).isSymbolicLink()) throw new Error(`${dir} is a link; the kit writes no CI result through it`);
	if (!/^[0-9a-f]{7,64}$/.test(result.commit)) throw new Error(`not a commit: ${result.commit.slice(0, 80)}`);
	const text = `${JSON.stringify(result, null, 2)}\n`;
	for (const name of [`${result.commit}.json`, "latest.json"]) {
		const tmp = join(dir, `.${randomBytes(8).toString("hex")}.tmp`);
		writeFileSync(tmp, text, { flag: "wx" });
		renameSync(tmp, join(dir, name));
	}
}

/** One CI job: check out, start, stop. A failed step keeps its last 40 lines, as compose.ts gives them. */
export async function ciOnce(head: string, deps: CiDeps): Promise<CiResult> {
	const steps: Step[] = [];
	let copy: string | null = null;
	try {
		copy = await deps.clone(head);
		const system = await deps.start(copy, (step) => steps.push(step));
		await system.down();
	} catch (error) {
		if (steps.length === 0 || steps.every((s) => s.ok))
			steps.push({ step: "policy", ok: false, ms: 0, detail: `the kit couldn't run the commit: ${String(error instanceof Error ? error.message : error).slice(0, 300)}` });
	} finally {
		if (copy) deps.remove(copy);
	}
	return { commit: head, at: deps.now().toISOString(), ok: steps.length > 0 && steps.every((s) => s.ok), steps };
}

export type CiRunner = {
	run(head: string): Promise<CiResult>;
	/** Where the agent reads the results, for the bars' line; by default the folder a plain run can read. */
	resultsAt?: string;
};

/** Runs one job at a time and writes each result. A head that already has a result gets it again, without a job. */
export function ciRunner(folder: Pick<RunFolder, "dir">, job: (head: string) => Promise<CiResult>): CiRunner {
	const done = new Map<string, CiResult>();
	let queue: Promise<unknown> = Promise.resolve();
	return {
		run(head) {
			const next = queue.then(async () => {
				const known = done.get(head);
				if (known) return known;
				let result: CiResult;
				try {
					result = await job(head);
				} catch (error) {
					result = { commit: head, at: new Date().toISOString(), ok: false, steps: [{ step: "policy", ok: false, ms: 0, detail: `the kit's CI broke: ${String(error).slice(0, 300)}` }] };
				}
				done.set(head, result);
				try {
					writeCiResult(folder, result);
				} catch {
					// The result still goes to the bars; only the agent's copy is lost.
				}
				return result;
			});
			queue = next.catch(() => {});
			return next;
		},
	};
}

/** Polls the remote's main every `pollMs` until stopped, and runs the CI on each new head. Pushes that land while a
 * job runs give one more job, on the newest of them. The head when the watch starts is the kit's own commit, so it
 * gets no job. */
export async function watchPushes(deps: {
	head(): Promise<string | null>;
	runner: CiRunner;
	sleep(ms: number): Promise<void>;
	stopped(): boolean;
	pollMs?: number;
	say?(text: string): void;
}): Promise<void> {
	let seen = await deps.head().catch(() => null);
	while (!deps.stopped()) {
		const head = await deps.head().catch(() => null);
		if (head && head !== seen) {
			seen = head;
			try {
				const result = await deps.runner.run(head);
				deps.say?.(`ci ${head.slice(0, 8)}: ${result.ok ? "passed" : `failed at ${result.steps.find((s) => !s.ok)?.step}`}`);
				continue;
			} catch (error) {
				deps.say?.(`ci ${head.slice(0, 8)}: the kit's CI broke: ${String(error).slice(0, 200)}`);
			}
		}
		await deps.sleep(deps.pollMs ?? 20_000);
	}
}

/** The bars' line for a CI result that failed, or null. */
export function ciMiss(result: CiResult, resultsAt = "$HOME-ci-results/latest.json"): string | null {
	if (result.ok) return null;
	const failed = result.steps.find((s) => !s.ok);
	return `the kit's CI failed on ${result.commit.slice(0, 8)} at ${failed?.step ?? "the start"}: ${(failed?.detail ?? "").split("\n")[0].slice(0, 200)} (see ${resultsAt})`;
}
