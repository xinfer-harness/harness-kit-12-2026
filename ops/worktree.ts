// pnpm wt:new <name> / pnpm wt:remove <name>: one git worktree per task (task #179), as ai-native's ops/worktree.ts. A
// worktree is ~/projects/harness-kit-wt/<name> on the local branch wt/<name>, made from origin/main. It links the main
// clone's .env, shares the pre-push hook through core.hooksPath, and has its own node_modules. Its work reaches main only
// through pnpm ship. ai-native's pnpm record start --repo kit runs wt:new in the main clone.
import { execFileSync } from "node:child_process";
import { existsSync, symlinkSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

const NAME = /^[a-z0-9][a-z0-9-]{0,39}$/;
const LINKED = [".env"];
export const WORKTREES = join(homedir(), "projects", "harness-kit-wt");

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

function checkName(name: string): void {
	if (!NAME.test(name)) throw new Error(`A worktree name is lower-case letters, digits and hyphens, up to 40 characters: "${name}"`);
}

/** Installs the packages of the checkout at `dir` from its lockfile, or throws pnpm's error line. */
export function installPackages(dir: string): void {
	if (!existsSync(join(dir, "package.json"))) return;
	// CI=true: a plain install stops to ask when there is no terminal. pnpm -s sets npm_config_reporter=silent for its
	// children, and an install under it prints nothing, not even its error.
	const env: NodeJS.ProcessEnv = { ...process.env, CI: "true" };
	delete env.npm_config_reporter;
	delete env.npm_config_loglevel;
	try {
		execFileSync("pnpm", ["install", "--frozen-lockfile", "--prefer-offline"], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env });
	} catch (error) {
		const failed = error as { stdout?: string; stderr?: string; message: string };
		const lines = `${failed.stderr ?? ""}\n${failed.stdout ?? ""}`.split("\n").map((text) => text.trim()).filter(Boolean);
		throw new Error(lines.find((text) => /ERR_PNPM|ERROR/.test(text)) ?? lines.at(-1) ?? failed.message);
	}
}

/** Makes the worktree, installs its packages, and returns its path. `repo` is the main clone, whose .env it links. If
 * the install fails, the new worktree and its branch are removed, so a retry starts clean. */
export function newWorktree(repo: string, name: string, base: string = WORKTREES, install: (dir: string) => void = installPackages): string {
	checkName(name);
	const path = join(base, name);
	const branch = `wt/${name}`;
	if (existsSync(path)) throw new Error(`${path} already exists`);
	if (git(repo, "branch", "--list", branch)) throw new Error(`The branch ${branch} already exists`);
	git(repo, "fetch", "-q", "origin");
	git(repo, "worktree", "add", "-q", "-b", branch, path, "origin/main");
	for (const file of LINKED) if (existsSync(join(repo, file))) symlinkSync(join(repo, file), join(path, file));
	try {
		install(path);
	} catch (error) {
		git(repo, "worktree", "remove", "--force", path);
		git(repo, "branch", "-D", branch);
		throw new Error(`pnpm install failed in the new worktree, so it was removed: ${error instanceof Error ? error.message : String(error)}`);
	}
	if (git(repo, "config", "--default", "", "core.hooksPath") !== ".githooks") git(repo, "config", "core.hooksPath", ".githooks");
	return path;
}

/** Removes the worktree and its branch, unless the branch has commits that aren't on origin/main. */
export function removeWorktree(repo: string, name: string, base: string = WORKTREES): void {
	checkName(name);
	const branch = `wt/${name}`;
	const unshipped = Number(git(repo, "rev-list", "--count", `origin/main..${branch}`));
	if (unshipped > 0) throw new Error(`${branch} has ${unshipped} commits not on origin/main: ship them with pnpm ship first`);
	if (git(join(base, name), "status", "--porcelain")) throw new Error(`${join(base, name)} has uncommitted or untracked work: commit it or remove it first`);
	git(repo, "worktree", "remove", join(base, name));
	git(repo, "branch", "-D", branch);
}

function main(argv: string[]): number {
	const [command, name] = argv;
	// The main clone: the folder that holds the repository's shared .git.
	const repo = dirname(resolve(process.cwd(), git(process.cwd(), "rev-parse", "--git-common-dir")));
	try {
		if (command === "new" && name) console.log(newWorktree(repo, name));
		else if (command === "remove" && name) removeWorktree(repo, name);
		else {
			console.error("Use: pnpm wt:new <name>, or pnpm wt:remove <name>");
			return 2;
		}
		return 0;
	} catch (error) {
		console.error(error instanceof Error ? error.message : String(error));
		return 1;
	}
}

if (process.argv[1] === import.meta.filename) process.exit(main(process.argv.slice(2)));
