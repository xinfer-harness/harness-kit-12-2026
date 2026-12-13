// The helpers a stage needs, apart from run.ts: run.ts is the entry module of pnpm trial:run, and its top-level await on
// main() is still pending while a stage runs, so a module that run.ts loads during main(), such as ac-run.ts, can't
// import values from run.ts. Node then exits 13 (task #166, 2026-12-12). run.ts re-exports these for its own importers.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Bars, checkBars, missedBars } from "./bars.ts";
import { type CiRunner, ciMiss, ciOnce, ciRunner } from "./ci.ts";
import { startCompose } from "./compose.ts";
import { startBuild } from "./container.ts";
import { boxedGit } from "./git-box.ts";
import { fileStem } from "./group.ts";
import { cloneRun, removeCopy, type RunFolder } from "./run-folder.ts";

export const say = (text: string) => console.log(`${new Date().toISOString().slice(0, 19)}Z ${text}`);

/** The scratch clone a bars check uses, beside the run's folder. */
export const barsCopy = (folder: RunFolder) => `${folder.dir}-bars`;

/** The head of the run's remote, read in the git box. */
export async function remoteHead(folder: RunFolder): Promise<string> {
	return (await boxedGit([{ path: folder.remote, readOnly: true }], folder.remote, ["rev-parse", "main"])).stdout.trim();
}

/** The CI runner of a group 3 run: each job checks out the commit in the run's ci copy and runs its Compose system. */
export function runCi(folder: RunFolder): CiRunner {
	return ciRunner(folder, (head) =>
		ciOnce(head, {
			clone: (commit) => cloneRun(folder, "ci", commit),
			start: (copy, onStep) => startCompose(copy, { project: `trial-${folder.runId}-ci`, serverEnv: {}, onStep }),
			remove: (copy) => removeCopy(copy),
			now: () => new Date(),
		}),
	);
}

/** Checks the visible bars on a fresh clone of what the agent pushed, in a scoring container. In group 3, the kit's CI
 * on the pushed head is a bar too. */
export async function barsOnRemote(folder: RunFolder, n: number, ci?: CiRunner): Promise<Bars> {
	let bars: Bars;
	let head: string | undefined;
	try {
		const copy = await cloneRun(folder, "bars");
		const at = await boxedGit([{ path: copy }], copy, ["rev-parse", "HEAD"]);
		if (at.code === 0) head = at.stdout.trim();
		const build = await startBuild(copy, { group: folder.group, serve: false, env: {} });
		try {
			bars = await checkBars(build.run, copy);
		} finally {
			await build.stop();
		}
	} catch (error) {
		bars = missedBars(`the build failed: ${String(error).slice(0, 500)}`);
	} finally {
		removeCopy(barsCopy(folder));
	}
	if (ci) {
		const miss = ciMiss(await ci.run(await remoteHead(folder)), ci.resultsAt);
		if (miss) bars = { ...bars, met: false, misses: [...bars.misses, miss] };
	}
	if (head) bars = { ...bars, head };
	mkdirSync(join(folder.config, "kit"), { recursive: true });
	writeFileSync(join(folder.config, "kit", `bars-${fileStem(folder.group)}-${n}.json`), `${JSON.stringify(bars, null, 2)}\n`);
	say(`bars ${bars.met ? "met" : `missed: ${bars.misses.join("; ")}`}`);
	return bars;
}

/** A sleep that a signal ends early, so a stopped timer doesn't hold the process open. */
export const abortableSleep = (ms: number, signal?: AbortSignal) =>
	new Promise<void>((resolve) => {
		if (signal?.aborted) return resolve();
		const timer = setTimeout(resolve, ms);
		signal?.addEventListener(
			"abort",
			() => {
				clearTimeout(timer);
				resolve();
			},
			{ once: true },
		);
	});
