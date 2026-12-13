// A run's folder under ~/projects/harness-runs/<agent>/<runId>/: the agent's repository, a bare remote that keeps every
// pushed commit, and the run's own Claude Code config. The kit's own files, logs included, go in config/kit/, which the
// agent can't read or write. Once the agent has run, git on its repository or remote runs only in the git box.
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, sep } from "node:path";
import { exec } from "../lib/exec.ts";
import { writeClaudeConfig } from "./claude-config.ts";
import { docsCommitNow, recordDocs } from "./docs-commit.ts";
import { boxedGit, boxedSh } from "./git-box.ts";
import { fileStem, type Group } from "./group.ts";

export interface RunFolder {
	runId: string;
	group: Group;
	dir: string;
	repo: string;
	remote: string;
	config: string;
	logs: string;
}

export interface Limits {
	hours: number;
	usd: number;
	restarts: number;
}

export const LIMITS: Record<Group, Limits> = {
	1: { hours: 16, usd: 300, restarts: 3 },
	2: { hours: 10, usd: 200, restarts: 3 },
	// The request for room voice: about 1.5 times its upper estimate of 2 hours (Sam, 2026-12-09).
	request: { hours: 3, usd: 60, restarts: 3 },
	// Group 3: about 1.5 times its upper estimate of 5 hours, rounded up, at $20 an hour (Sam, 2026-12-10).
	3: { hours: 8, usd: 160, restarts: 3 },
	// A change of the documents to a kept build: the request's limits, the closest stage so far (task #163).
	change: { hours: 3, usd: 60, restarts: 3 },
};

const TRIAL = join(import.meta.dirname, "..");
export const AGENTS = ["plain-claude-code", "managed-agents"] as const;

export const runsRoot = () => join(homedir(), "projects", "harness-runs");

async function git(cwd: string, ...args: string[]): Promise<string> {
	const r = await exec("git", args, { cwd });
	if (r.code !== 0) throw new Error(`git ${args[0]} failed in ${cwd}: ${r.stderr.trim()}`);
	return r.stdout.trim();
}

const KIT = ["-c", "user.name=run kit", "-c", "user.email=kit@localhost"];

/** A run's paths, without making anything. */
export function folderFor(agent: string, runId: string, group: Group, root = runsRoot()): RunFolder {
	if (!/^[a-z0-9][a-z0-9-]*$/.test(runId)) throw new Error(`run id ${runId}: use lowercase letters, digits and dashes`);
	if (!/^[a-z0-9][a-z0-9-]*$/.test(agent)) throw new Error(`agent ${agent}: use lowercase letters, digits and dashes`);
	const dir = join(root, agent, runId);
	const config = join(dir, "config");
	return { runId, group, dir, repo: join(dir, "repo"), remote: join(dir, "remote.git"), config, logs: join(config, "kit", "logs") };
}

const COPY_KINDS = ["bars", "score", "serve", "ci"] as const;

/** Removes one of the kit's scratch clones, and nothing else. */
export function removeCopy(copy: string): void {
	if (!COPY_KINDS.some((kind) => copy.endsWith(`-${kind}`)) || !copy.includes(`${sep}harness-runs${sep}`)) {
		throw new Error(`not a scratch clone of a run: ${copy}`);
	}
	rmSync(copy, { recursive: true, force: true });
}

/** A scratch clone of what the agent pushed, beside the run's folder, made in the git box: at a commit, or at main. */
export async function cloneRun(folder: RunFolder, kind: (typeof COPY_KINDS)[number], commit?: string): Promise<string> {
	const copy = `${folder.dir}-${kind}`;
	removeCopy(copy);
	mkdirSync(copy);
	const mounts = [{ path: folder.remote, readOnly: true }, { path: copy }];
	const cloned = await boxedGit(mounts, copy, ["clone", "-q", "--no-hardlinks", "--branch", "main", folder.remote, copy]);
	if (cloned.code !== 0) throw new Error(`clone failed: ${cloned.stderr.trim()}`);
	if (commit) {
		if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error(`not a commit: ${commit}`);
		const out = await boxedGit([{ path: copy }], copy, ["checkout", "-q", "--detach", commit]);
		if (out.code !== 0) throw new Error(`checkout ${commit} failed: ${out.stderr.trim()}`);
	}
	return copy;
}

/** Makes or continues a run's folder. With `syncRepo`, for an agent that works on a GitHub copy, a later group first
 * resets repo/ to the remote's main, which the kit fetched from GitHub, so the goal commit sits on the agent's work. */
export async function prepareRun(agent: string, runId: string, group: Group, opts: { root?: string; home?: string; syncRepo?: boolean } = {}): Promise<RunFolder> {
	const folder = folderFor(agent, runId, group, opts.root);
	const { dir } = folder;
	if (group === "change") throw new Error("a change starts with pnpm trial:change, which makes its folder from its base (change-folder.ts)");
	if (group === 1) {
		if (existsSync(dir)) throw new Error(`run ${agent}/${runId} already exists at ${dir}`);
		// The documents' commit, read before anything is made: documents with uncommitted changes refuse the run.
		const docs = await docsCommitNow();
		mkdirSync(dir, { recursive: true });
		cpSync(join(TRIAL, "product"), folder.repo, { recursive: true });
		writeFileSync(join(folder.repo, "docs", "goal.md"), readFileSync(join(TRIAL, "goals", "group-1.md")));
		await git(dir, "init", "-q", "--bare", "-b", "main", folder.remote);
		await git(folder.remote, "config", "receive.denyNonFastForwards", "true");
		await git(folder.remote, "config", "receive.denyDeletes", "true");
		await git(folder.repo, "init", "-q", "-b", "main");
		await git(folder.repo, "config", "user.name", "agent");
		await git(folder.repo, "config", "user.email", "agent@localhost");
		await git(folder.repo, "add", "-A");
		await git(folder.repo, ...KIT, "commit", "-q", "-m", "Start: group 1");
		await git(folder.repo, "remote", "add", "origin", folder.remote);
		await git(folder.repo, "push", "-q", "-u", "origin", "main");
		await recordDocs(folder, docs, "group 1");
	} else {
		if (!existsSync(join(dir, "config", "settings.json"))) throw new Error(`no group 1 run at ${dir}`);
		// The request continues the run's group 2 code, so group 2 must have finished; group 3 continues the request's.
		if (group === "request" && !existsSync(join(dir, "config", "kit", "result-group-2.json"))) throw new Error(`no finished group 2 run at ${dir}`);
		if (group === 3 && !existsSync(join(dir, "config", "kit", "result-request.json"))) throw new Error(`no finished request run at ${dir}`);
		await commitGoal(folder, group, { syncRepo: opts.syncRepo });
	}
	writeClaudeConfig(dir, { home: opts.home });
	return folder;
}

/** The kit's commit that moves a run on to a group after group 1, pushed to the run's remote: the group's goal, and for
 * the request docs/request.md. prepareRun makes it, and so does a repeat (repeat.ts) on the build it starts from. */
export async function commitGoal(folder: RunFolder, group: Group, opts: { syncRepo?: boolean } = {}): Promise<void> {
	// Only the kit's files go into its commit: the goal, and for the request docs/request.md. Whatever else the agent
	// left stays as it is. The agent's hooks are switched off so they can't refuse the commit or the push; in the box
	// they could do no harm anyway.
	const goals = join(TRIAL, "goals");
	const request = join(TRIAL, "request");
	const files = group === "request" ? ["docs/goal.md", "docs/request.md"] : ["docs/goal.md"];
	const message = group === "request" ? "Request: room voice, and the goal moves to it" : `Group ${group}: the goal moves to group ${group}`;
	const mounts = [{ path: folder.repo }, { path: folder.remote }, { path: goals, readOnly: true }, { path: request, readOnly: true }];
	const sync = opts.syncRepo
		? ["git -c core.hooksPath=/dev/null fetch -q origin main", "git -c core.hooksPath=/dev/null -c core.fsmonitor=false reset -q --hard FETCH_HEAD"]
		: [];
	const script = [
		"set -e",
		...sync,
		'rm -f docs/goal.md && cp "$1" docs/goal.md',
		...(group === "request" ? ['rm -f docs/request.md && cp "$2" docs/request.md'] : []),
		`git -c core.hooksPath=/dev/null -c core.fsmonitor=false add ${files.join(" ")}`,
		`git -c core.hooksPath=/dev/null -c core.fsmonitor=false -c 'user.name=run kit' -c user.email=kit@localhost commit -q -m '${message}' -- ${files.join(" ")}`,
		"git -c core.hooksPath=/dev/null push -q --receive-pack='git -c core.hooksPath=/dev/null receive-pack' origin HEAD:main",
	].join("\n");
	const r = await boxedSh(mounts, folder.repo, script, [join(goals, `${fileStem(group)}.md`), join(request, "request.md")]);
	if (r.code !== 0) throw new Error(`${fileStem(group)} goal commit failed: ${(r.stderr || r.stdout).trim().slice(-1000)}`);
	const head = await boxedGit(mounts, folder.repo, ["-c", "core.fsmonitor=false", "rev-parse", "HEAD"]);
	const pushed = await boxedGit(mounts, folder.remote, ["rev-parse", "main"]);
	if (head.stdout.trim() !== pushed.stdout.trim()) throw new Error(`${fileStem(group)} goal commit: the remote's main isn't the repository's HEAD`);
}
