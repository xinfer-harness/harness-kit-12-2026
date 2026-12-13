// A change's run folder (task #163, design 2026-12-12-harness-trial-change-stage-design.md): a new run that starts
// from a kept run's code and history, with the product documents moved on to a later commit of this repository, the
// diff of those documents in docs/changes.md and the change's goal.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { writeClaudeConfig } from "./claude-config.ts";
import { commitOf, git, recordDocs } from "./docs-commit.ts";
import { boxedGit, boxedSh } from "./git-box.ts";
import type { Group } from "./group.ts";
import { folderFor, type RunFolder } from "./run-folder.ts";

const TRIAL = join(import.meta.dirname, "..");
const PRODUCT = join(TRIAL, "product");
const REPO = TRIAL;
/** The product documents' folder in this repository, as git names it. */
const PRODUCT_PATH = relative(REPO, PRODUCT);

/** The next run id for a change of `base`: ma-1 gives ma-1a, ma-1a gives ma-1b, skipping ids that exist. */
export function nextRunId(base: string, exists: (runId: string) => boolean): string {
	const m = base.match(/^(.*\d)([a-z]?)$/);
	if (!m) throw new Error(`${base}: a change's base id ends in a digit, or in a digit and one letter`);
	const [, stem, letter] = m;
	for (let code = letter ? letter.charCodeAt(0) + 1 : 97; code <= 122; code++) {
		const id = `${stem}${String.fromCharCode(code)}`;
		if (!exists(id)) return id;
	}
	throw new Error(`${base}: no letter after z is left for a change`);
}

export type DocFile = { path: string; status: "A" | "M" | "D" };
export type DocChanges = { base: string; target: string; files: DocFile[]; diff: string };

/** The product documents that changed from `base` to the later `target`, with paths as the agent's repository has them
 * (docs/spec.md), and their diff. */
export async function docChanges(base: string, target: string): Promise<DocChanges> {
	const from = await commitOf(base);
	const to = await commitOf(target);
	if (from !== to && (await git(REPO, "merge-base", "--is-ancestor", from, to)).code !== 0) {
		throw new Error(`${target} isn't later than ${base}: a change moves the documents forward`);
	}
	const names = await git(REPO, "diff", "--no-renames", "--name-status", from, to, "--", PRODUCT_PATH);
	if (names.code !== 0) throw new Error(`git diff failed: ${names.stderr.trim()}`);
	const files = names.stdout
		.split("\n")
		.filter(Boolean)
		.map((line) => {
			const [status, path] = line.split("\t");
			if (!["A", "M", "D"].includes(status) || !path.startsWith(`${PRODUCT_PATH}/`)) throw new Error(`unexpected change: ${line}`);
			return { path: path.slice(PRODUCT_PATH.length + 1), status: status as DocFile["status"] };
		});
	if (files.length === 0) throw new Error(`no product document changed from ${base} to ${target}`);
	const diff = await git(REPO, "diff", "--no-color", "--no-renames", "--no-ext-diff", "--no-textconv", `--relative=${PRODUCT_PATH}`, from, to, "--", PRODUCT_PATH);
	if (diff.code !== 0) throw new Error(`git diff failed: ${diff.stderr.trim()}`);
	return { base: from, target: to, files, diff: diff.stdout };
}

/** docs/changes.md: the diff of the documents since the code was built, and the documents the kit replaced over the
 * agent's own edits. It names no commit, because the agent can't see this repository. */
export function changesNote(diff: string, replaced: string[]): string {
	const longest = Math.max(0, ...[...diff.matchAll(/`+/g)].map((m) => m[0].length));
	const fence = "`".repeat(Math.max(3, longest + 1));
	const lines = [
		"# What changed in the documents",
		"",
		"The code in this repository was built from earlier versions of the documents in `docs/`. The diff below shows every",
		"change to them since: lines that start with `-` were taken out, and lines that start with `+` were added.",
		"",
	];
	if (replaced.length > 0) {
		lines.push(
			`The kit replaced your own edits to these documents with the new versions: ${replaced.map((p) => `\`${p}\``).join(", ")}.`,
			"Your versions are still in the git history.",
			"",
		);
	}
	return `${lines.join("\n")}${fence}diff\n${diff}${diff.endsWith("\n") ? "" : "\n"}${fence}\n`;
}

/** What a change starts from: the base run's folder, its last stage and that stage's last commit, and the commit its
 * documents came from. */
export type ChangeBase = { agent: string; folder: RunFolder; head: string; docsCommit: string; stage: Group };

export type ChangeRecord = {
	base: { agent: string; runId: string; stage: Group; head: string; docsCommit: string };
	target: string;
	startCommit: string;
	files: DocFile[];
	replaced: string[];
	preparedAt: string;
};

const changeFile = (folder: RunFolder) => join(folder.config, "kit", "change.json");

export function readChange(folder: RunFolder): ChangeRecord {
	return JSON.parse(readFileSync(changeFile(folder), "utf8")) as ChangeRecord;
}

const KIT_GIT = "git -c core.hooksPath=/dev/null -c core.fsmonitor=false";

/** Makes a change's run folder. The base's code comes from its remote, which keeps every commit it pushed, cloned in
 * the git box because the agent wrote that repository. The changed documents, the change note and the goal go in as
 * one commit by the run kit, pushed to the change's own new remote. */
export async function prepareChange(start: { agent: string; runId: string; base: ChangeBase; changes: DocChanges }, opts: { root?: string; home?: string } = {}): Promise<RunFolder> {
	const { agent, runId, base, changes } = start;
	if (!/^[0-9a-f]{40}$/.test(base.head)) throw new Error(`not a commit: ${base.head}`);
	if (base.agent !== agent) throw new Error(`a change runs on the base's harness, ${base.agent}, not ${agent}`);
	if ((await commitOf(base.docsCommit)) !== changes.base) throw new Error(`the base's documents are at ${base.docsCommit.slice(0, 8)}, the change starts at ${changes.base.slice(0, 8)}`);
	const folder = folderFor(agent, runId, "change", opts.root);
	if (existsSync(folder.dir)) throw new Error(`run ${agent}/${runId} already exists at ${folder.dir}`);
	mkdirSync(folder.dir, { recursive: true });
	// The kit's copies of the documents, old and new, in config/kit/change/, which the agent can't read.
	const stage = join(folder.config, "kit", "change");
	rmSync(stage, { recursive: true, force: true });
	for (const file of changes.files) {
		const sides: [string, string][] = [];
		if (file.status !== "A") sides.push(["old", changes.base]);
		if (file.status !== "D") sides.push(["new", changes.target]);
		for (const [side, commit] of sides) {
			const shown = await git(REPO, "show", `${commit}:${PRODUCT_PATH}/${file.path}`);
			if (shown.code !== 0) throw new Error(`git show failed for ${file.path}: ${shown.stderr.trim()}`);
			mkdirSync(dirname(join(stage, side, file.path)), { recursive: true });
			writeFileSync(join(stage, side, file.path), shown.stdout);
		}
	}
	writeFileSync(join(stage, "goal.md"), readFileSync(join(TRIAL, "goals", "change.md")));
	const paths = changes.files.map((f) => f.path);

	// The change's own remote, new and empty, made on the host as group 1 makes its own.
	const init = await git(folder.dir, "init", "-q", "--bare", "-b", "main", folder.remote);
	if (init.code !== 0) throw new Error(`git init failed: ${init.stderr.trim()}`);
	for (const [key, value] of [["receive.denyNonFastForwards", "true"], ["receive.denyDeletes", "true"]]) await git(folder.remote, "config", key, value);

	// 1. The base's code and history, at the base's last commit, and which changed documents the agent had edited.
	const clone = [
		"set -e",
		'base="$1"; repo="$2"; head="$3"; remote="$4"; stage="$5"; shift 5',
		`${KIT_GIT} clone -q --no-hardlinks --single-branch --branch main "$base" "$repo"`,
		'cd "$repo"',
		`${KIT_GIT} checkout -q -B main "$head"`,
		"git config user.name agent",
		"git config user.email agent@localhost",
		'git remote set-url origin "$remote"',
		'for f in "$@"; do',
		'  if [ -f "$stage/old/$f" ]; then cmp -s "$stage/old/$f" "$f" || echo "edited $f";',
		'  elif [ -e "$f" ] || [ -L "$f" ]; then echo "edited $f"; fi',
		"done",
	].join("\n");
	const cloned = await boxedSh(
		[{ path: base.folder.remote, readOnly: true }, { path: folder.dir }, { path: stage, readOnly: true }],
		folder.dir,
		clone,
		[base.folder.remote, folder.repo, base.head, folder.remote, stage, ...paths],
	);
	if (cloned.code !== 0) throw new Error(`the change's clone failed: ${(cloned.stderr || cloned.stdout).trim().slice(-1000)}`);
	const replaced = cloned.stdout
		.split("\n")
		.filter((line) => line.startsWith("edited "))
		.map((line) => line.slice("edited ".length))
		.filter((path) => paths.includes(path));
	writeFileSync(join(stage, "changes.md"), changesNote(changes.diff, replaced));

	// 2. The kit's commit: the documents as they are at the target, the change note and the goal, pushed.
	const commit = [
		"set -e",
		'stage="$1"; shift',
		'for f in "$@"; do',
		'  rm -f -- "$f"',
		'  if [ -f "$stage/new/$f" ]; then mkdir -p -- "$(dirname -- "$f")"; cp -- "$stage/new/$f" "$f"; fi',
		"done",
		"mkdir -p docs",
		"rm -f docs/goal.md docs/changes.md",
		'cp "$stage/goal.md" docs/goal.md',
		'cp "$stage/changes.md" docs/changes.md',
		`${KIT_GIT} add -A -- docs/goal.md docs/changes.md "$@"`,
		`${KIT_GIT} -c 'user.name=run kit' -c user.email=kit@localhost commit -q -m 'Change: the documents move on, and the goal moves to the change'`,
		"git -c core.hooksPath=/dev/null push -q --receive-pack='git -c core.hooksPath=/dev/null receive-pack' origin HEAD:main",
	].join("\n");
	const mounts = [{ path: folder.repo }, { path: folder.remote }, { path: stage, readOnly: true }];
	const committed = await boxedSh(mounts, folder.repo, commit, [stage, ...paths]);
	if (committed.code !== 0) throw new Error(`the change's kit commit failed: ${(committed.stderr || committed.stdout).trim().slice(-1000)}`);
	const head = (await boxedGit(mounts, folder.repo, ["-c", "core.fsmonitor=false", "rev-parse", "HEAD"])).stdout.trim();
	const pushed = (await boxedGit(mounts, folder.remote, ["rev-parse", "main"])).stdout.trim();
	if (!/^[0-9a-f]{40}$/.test(head) || head !== pushed) throw new Error("the change's kit commit: the remote's main isn't the repository's HEAD");

	await recordDocs(folder, changes.target, "change");
	const record: ChangeRecord = {
		base: { agent: base.agent, runId: base.folder.runId, stage: base.stage, head: base.head, docsCommit: base.docsCommit },
		target: changes.target,
		startCommit: head,
		files: changes.files,
		replaced,
		preparedAt: new Date().toISOString(),
	};
	writeFileSync(changeFile(folder), `${JSON.stringify(record, null, 2)}\n`);
	writeClaudeConfig(folder.dir, { home: opts.home });
	return folder;
}
