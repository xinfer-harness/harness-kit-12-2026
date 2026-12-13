// pnpm ship: how a change lands on the kit's main (task #179, ai-native's
// docs/superpowers/specs/2026-12-13-harness-kit-repository-design.md, section 10). Run it in a task's worktree, on Sam's
// word. It refuses a task whose last commit has no passing done check in ai-native's done log, runs pnpm check, pushes
// the branch to main by fast-forward, and moves the main clone, from which the timer and the serve run, to the new main.
//
// It never rebases. A run records the commit its documents came from, which may be one of the branch's commits, and
// scoring needs that commit on main. When main has moved, merge it into the branch and run pnpm done again.
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { exec as realExec } from "../lib/exec.ts";
import type { Exec } from "../lib/types.ts";
import { MAIN_CLONE } from "../kit/root.ts";

/** Set on ship's own push, which the pre-push hook lets through to main. */
export const SHIP_ENV = "HARNESS_KIT_SHIP";
/** Where ai-native's pnpm done logs its runs, one file per task. */
export const DONE_DIR = join(homedir(), ".claude", "record-log", "ai-native", "done");
export const KIT_CLONE = MAIN_CLONE;

export interface ShipDeps {
	exec: Exec;
	/** The task's worktree. */
	cwd: string;
	/** The main clone, moved to the new main after the push. */
	clone: string;
	doneDir: string;
	log(line: string): void;
}

const short = (sha: string) => sha.slice(0, 7);

/** The task in a worktree's branch name, wt/<n>-<slug>; null for any other branch. */
export function taskOf(branch: string): number | null {
	const found = /^wt\/([1-9]\d*)-/.exec(branch);
	return found ? Number(found[1]) : null;
}

/** The last line of task <n>'s done log: the run pnpm ship goes by. Null when there is none, or it can't be read. */
export function lastDone(dir: string, n: number): { commit: string; result: string } | null {
	const file = join(dir, `${n}.jsonl`);
	if (!existsSync(file)) return null;
	const last = readFileSync(file, "utf8").split("\n").filter((line) => line.trim()).at(-1);
	try {
		const entry = JSON.parse(last ?? "") as { commit?: unknown; result?: unknown };
		return typeof entry.commit === "string" && typeof entry.result === "string" ? { commit: entry.commit, result: entry.result } : null;
	} catch {
		return null;
	}
}

/** 0 shipped; 1 refused, or a check or the push failed. */
export async function ship(deps: ShipDeps): Promise<number> {
	const git = (dir: string, args: string[], env?: NodeJS.ProcessEnv) => deps.exec("git", ["-C", dir, ...args], env ? { env } : undefined);
	const out = async (dir: string, args: string[]) => (await git(dir, args)).stdout.trim();
	const branch = await out(deps.cwd, ["branch", "--show-current"]);
	const n = taskOf(branch);
	if (n === null) {
		deps.log(`${branch || "A detached HEAD"} isn't a task's branch. Run pnpm ship in the task's worktree, on its branch wt/<n>-<slug>.`);
		return 1;
	}
	if (await out(deps.cwd, ["status", "--porcelain"])) {
		deps.log("Commit or remove your changes first: pnpm ship pushes commits only.");
		return 1;
	}
	const head = await out(deps.cwd, ["rev-parse", "HEAD"]);
	const last = lastDone(deps.doneDir, n);
	if (last === null || last.result !== "pass" || last.commit !== head) {
		const older = last && last.commit !== head ? ` Its last done check was on ${short(last.commit)}.` : "";
		deps.log(`Task #${n}'s last commit, ${short(head)}, has no passing done check. Run pnpm done. Only on Sam's word: pnpm done --sam "<his words>".${older}`);
		return 1;
	}
	if ((await git(deps.cwd, ["fetch", "-q", "origin"])).code !== 0) {
		deps.log("git fetch failed, so ship can't tell where main is. Try again.");
		return 1;
	}
	if ((await git(deps.cwd, ["merge-base", "--is-ancestor", "origin/main", "HEAD"])).code !== 0) {
		deps.log("main has moved since this branch left it: run git merge origin/main, then pnpm done again. pnpm ship never rebases, so the commits a run may have recorded stay on main.");
		return 1;
	}
	deps.log("Running pnpm check.");
	const check = await deps.exec("pnpm", ["-s", "check"], { cwd: deps.cwd });
	if (check.code !== 0) {
		deps.log(`pnpm check failed:\n${`${check.stdout}\n${check.stderr}`.trim().split("\n").slice(-15).join("\n")}`);
		return 1;
	}
	const pushed = await git(deps.cwd, ["push", "-q", "origin", "HEAD:refs/heads/main"], { ...process.env, [SHIP_ENV]: "1" });
	if (pushed.code !== 0) {
		deps.log(`The push failed: ${pushed.stderr.trim()}`);
		return 1;
	}
	deps.log(`Shipped task #${n}: ${short(head)} is on main.`);
	deps.log(await follow(deps, head));
	return 0;
}

/** Moves the main clone to the shipped commit by fast-forward, when it is on main and clean; else says why not. */
async function follow(deps: ShipDeps, head: string): Promise<string> {
	const out = async (args: string[]) => (await deps.exec("git", ["-C", deps.clone, ...args])).stdout.trim();
	const leftAs = (why: string) => `The main clone ${deps.clone} was left as it is: ${why}. The timer and the serve run from it, so bring it to main by hand.`;
	if ((await out(["branch", "--show-current"])) !== "main") return leftAs("it isn't on main");
	if (await out(["status", "--porcelain", "--untracked-files=no"])) return leftAs("it has uncommitted changes");
	const before = await out(["rev-parse", "HEAD"]);
	const fetched = await deps.exec("git", ["-C", deps.clone, "fetch", "-q", "origin"]);
	if (fetched.code !== 0) return leftAs(`its fetch failed: ${fetched.stderr.trim()}`);
	const merged = await deps.exec("git", ["-C", deps.clone, "merge", "-q", "--ff-only", "origin/main"]);
	if (merged.code !== 0) return leftAs(`it can't fast-forward to main: ${merged.stderr.trim()}`);
	// main may have moved on since the push: say the commit the clone is on, and check it has the shipped one.
	const now = await out(["rev-parse", "HEAD"]);
	if ((await deps.exec("git", ["-C", deps.clone, "merge-base", "--is-ancestor", head, now])).code !== 0) {
		return `The main clone is on ${short(now)}, which doesn't have ${short(head)}: bring it to main by hand.`;
	}
	const lockChanged = (await deps.exec("git", ["-C", deps.clone, "diff", "--quiet", before, now, "--", "pnpm-lock.yaml"])).code !== 0;
	if (lockChanged) {
		const installed = await deps.exec("pnpm", ["install", "--frozen-lockfile", "--prefer-offline"], { cwd: deps.clone, env: { ...process.env, CI: "true" } });
		if (installed.code !== 0) return `The main clone is on ${short(now)}, but its pnpm install failed: run it there by hand.`;
	}
	return `The main clone is on ${short(now)}${now === head ? "" : `, which has ${short(head)}`}${lockChanged ? ", with its packages installed" : ""}.`;
}

if (process.argv[1] === import.meta.filename) {
	process.exit(await ship({ exec: realExec, cwd: process.cwd(), clone: KIT_CLONE, doneDir: DONE_DIR, log: (line) => console.log(line) }));
}
