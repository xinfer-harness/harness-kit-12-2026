// pnpm trial:show <agent>/<runId>: fetches a kept run's ref from origin and unpacks its files into
// ~/projects/harness-runs/<agent>/<runId>-view/ for reading. It makes no worktree and no branch.
import { existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exec } from "../lib/exec.ts";
import { KIT_ROOT } from "./root.ts";
import { runsRoot } from "./run-folder.ts";

export const keptRef = (agent: string, runId: string) => {
	if (!/^[a-z0-9][a-z0-9-]*$/.test(agent) || !/^[a-z0-9][a-z0-9-]*$/.test(runId)) throw new Error(`bad run name ${agent}/${runId}`);
	return `refs/harness-runs/${agent}/${runId}`;
};

async function must(cmd: string, args: string[], cwd: string): Promise<string> {
	const r = await exec(cmd, args, { cwd, env: { ...process.env, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" } });
	if (r.code !== 0) throw new Error(`${cmd} ${args.slice(0, 2).join(" ")} failed: ${(r.stderr || r.stdout).trim()}`);
	return r.stdout.trim();
}

export async function showRun(o: { repo: string; agent: string; runId: string; root?: string; remote?: string }): Promise<string> {
	const ref = keptRef(o.agent, o.runId);
	const view = join(o.root ?? runsRoot(), o.agent, `${o.runId}-view`);
	if (existsSync(view)) throw new Error(`already unpacked at ${view}: delete that folder to unpack again`);
	await must("git", ["fetch", "-q", "--no-tags", o.remote ?? "origin", `+${ref}:${ref}`], o.repo);
	const tar = join(mkdtempSync(join(tmpdir(), "trial-show-")), "run.tar");
	await must("git", ["archive", "--format=tar", "-o", tar, ref], o.repo);
	mkdirSync(view, { recursive: true });
	await must("tar", ["-xf", tar, "-C", view], o.repo);
	return view;
}

async function main() {
	const [name] = process.argv.slice(2);
	const [agent, runId] = (name ?? "").split("/");
	if (!agent || !runId) throw new Error("usage: pnpm trial:show <agent>/<runId>");
	const repo = KIT_ROOT;
	console.log(await showRun({ repo, agent, runId }));
}

if (process.argv[1] === import.meta.filename) await main();
