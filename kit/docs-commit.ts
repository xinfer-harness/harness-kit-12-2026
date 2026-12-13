// The commit of this repository that a run's product documents came from (task #163). Every run records it in its
// config/kit/docs.json: group 1 when it starts, a change when it starts, and a run from before task #163 by hand with
// `pnpm trial:docs`. A change reads its base's, and the scoring reads it to know which hidden test files apply.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { exec } from "../lib/exec.ts";
import { KIT_ROOT } from "./root.ts";
import type { RunFolder } from "./run-folder.ts";

const PRODUCT = join(import.meta.dirname, "..", "product");
export const REPO = KIT_ROOT;

export async function git(cwd: string, ...args: string[]) {
	return exec("git", ["-c", "core.hooksPath=/dev/null", ...args], { cwd });
}

/** Old commit id to new: the ai-native commits that changed docs/research/harness-trial before the kit had a repository
 * of its own, and the kit's commit for each (task #179). Runs, results and hidden/since.json keep the old ids. */
export const LEGACY_FILE = join(KIT_ROOT, "legacy-commits.json");
let legacy: Record<string, string> | null = null;
const legacyCommits = (): Record<string, string> => (legacy ??= existsSync(LEGACY_FILE) ? (JSON.parse(readFileSync(LEGACY_FILE, "utf8")) as Record<string, string>) : {});

/** The kit commit a recorded id names: an id of this repository, or one from before the move, through
 * legacy-commits.json. Anything else is an error that names the id. */
export async function commitOf(text: string, cwd = REPO, map: Record<string, string> = legacyCommits()): Promise<string> {
	if (!/^[0-9a-f]{4,40}$/.test(text)) throw new Error(`${text}: not a commit of this repository`);
	const olds = Object.keys(map).filter((old) => old.startsWith(text));
	if (olds.length > 1) throw new Error(`${text}: names ${olds.length} commits from before the move; give more of it`);
	const id = olds.length === 1 ? (map[olds[0] ?? ""] ?? text) : text;
	const r = await git(cwd, "rev-parse", "--verify", "--quiet", `${id}^{commit}`);
	// A short id can start both an old id and a different commit of this repository: refuse rather than guess.
	if (olds.length === 1 && r.code === 0) {
		const here = await git(cwd, "rev-parse", "--verify", "--quiet", `${text}^{commit}`);
		if (here.code === 0 && here.stdout.trim() !== r.stdout.trim()) {
			throw new Error(`${text}: names a commit from before the move and a commit of this repository; give more of it`);
		}
	}
	if (r.code !== 0) throw new Error(`${text}: not a commit of this repository, nor one from before the move in legacy-commits.json`);
	return r.stdout.trim();
}

/** The commit the product documents in `dir` come from: the last commit that changed them. Documents with
 * uncommitted changes are refused, because the run couldn't say which documents it got. */
export async function docsCommitNow(dir = PRODUCT): Promise<string> {
	const status = await git(dir, "status", "--porcelain", "--untracked-files=all", "--", ".");
	if (status.code !== 0) throw new Error(`git status failed in ${dir}: ${status.stderr.trim()}`);
	if (status.stdout.trim() !== "") throw new Error(`the product documents in ${dir} have uncommitted changes: commit them first, so the run records which documents it got`);
	const last = await git(dir, "log", "-1", "--format=%H", "--", ".");
	if (last.code !== 0 || !/^[0-9a-f]{40}$/.test(last.stdout.trim())) throw new Error(`no commit of the product documents in ${dir}`);
	return last.stdout.trim();
}

const docsFile = (folder: RunFolder) => join(folder.config, "kit", "docs.json");

/** The commit a run's documents came from, or null for a run before task #163 that nobody recorded. */
export function readDocs(folder: RunFolder): string | null {
	const file = docsFile(folder);
	return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as { docsCommit: string }).docsCommit : null;
}

/** Records the commit a run's documents came from, once: at group 1, at a change's start, or by hand
 * (`pnpm trial:docs`) for a run before task #163. Recording a different commit is refused. */
export async function recordDocs(folder: RunFolder, commit: string, how = "by hand"): Promise<string> {
	const full = await commitOf(commit);
	const known = readDocs(folder);
	if (known !== null && (await commitOf(known)) !== full) throw new Error(`${folder.runId} already records its documents at ${known.slice(0, 8)}, not ${full.slice(0, 8)}`);
	if (known === null) {
		mkdirSync(join(folder.config, "kit"), { recursive: true });
		writeFileSync(docsFile(folder), `${JSON.stringify({ docsCommit: full, how, recordedAt: new Date().toISOString() }, null, 2)}\n`);
	}
	return full;
}

