// Opening Sam's check as a pull request in the run's repository (task #175, design 2026-12-13 sections 2, 3 and 5),
// and the state log that trial:checks keeps. Everything goes through Sam's gh login and GitHub's API: no clone, and no
// agent code runs. GitHub Actions goes off in the repository before the kit changes anything there, since its
// branches, labels, issues and comments fire GitHub's events. A build with a workflow file still gets no pull request.
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { checkBody, checkTitle, type Marker } from "./check-pr.ts";
import { type Gh, realGh } from "./github-mirror.ts";

/** One line of trial:checks' state log. production is set when the kit made or moved production; hash on a rejection;
 * build and items when the kit opened a check, so trial:checks acts only on the build the kit opened it for and counts
 * the items the check had then. */
export type LogEntry = { at: string; repo: string; pr?: number; outcome: string; production?: string; hash?: string; build?: string; items?: number };

/** The state log, outside the repository, so Sam's checkout stays clean. */
export const STATE_LOG = join(homedir(), ".local", "state", "ai-native", "harness-checks", "log");

export function readLog(file: string): LogEntry[] {
	if (!existsSync(file)) return [];
	return readFileSync(file, "utf8")
		.split("\n")
		.filter((line) => line.trim() !== "")
		.map((line) => JSON.parse(line) as LogEntry);
}

export function appendLog(file: string, entry: LogEntry): void {
	mkdirSync(dirname(file), { recursive: true });
	appendFileSync(file, `${JSON.stringify(entry)}\n`);
}

/** Where the kit last put the repository's production branch, or null when it never did. */
export function lastProduction(entries: LogEntry[], repo: string): string | null {
	for (let k = entries.length - 1; k >= 0; k--) if (entries[k].repo === repo && entries[k].production) return entries[k].production as string;
	return null;
}

export type Opened = { url: string; number: number; made: boolean };

/** The pull request's labels. Issues get sam-check and stage-<stage>. */
export const LABELS = ["sam-check", "kit-done", "kit-rejected"] as const;

const NAME = /^[A-Za-z0-9][A-Za-z0-9-]*$/;
const SHA = /^[0-9a-f]{40}$/;

export const repoOf = (org: string, m: Marker): string => {
	const name = `${m.agent}-${m.runId}`;
	if (!NAME.test(org) || !NAME.test(name)) throw new Error(`bad repository: ${org}/${name}`);
	return `${org}/${name}`;
};

const notFound = (stderr: string) => /HTTP 404|Not Found/.test(stderr);
const exists = (stderr: string) => /already exists/i.test(stderr);

async function must(gh: Gh, args: string[], what: string): Promise<string> {
	const r = await gh(args);
	if (r.code !== 0) throw new Error(`${what} failed: ${(r.stderr || r.stdout).trim().slice(-300)}`);
	return r.stdout.trim();
}

/** Makes a branch at sha. A branch already there from an earlier try is checked, and moved back to sha when it points
 * elsewhere: the kit's branches are its own, and a hosted agent's token can move any branch. */
async function makeBranch(gh: Gh, repo: string, branch: string, sha: string): Promise<void> {
	const r = await gh(["api", "-X", "POST", `repos/${repo}/git/refs`, "-f", `ref=refs/heads/${branch}`, "-f", `sha=${sha}`]);
	if (r.code === 0) return;
	if (!exists(r.stderr)) throw new Error(`making ${branch} in ${repo} failed: ${r.stderr.trim().slice(-300)}`);
	const now = await must(gh, ["api", `repos/${repo}/git/ref/heads/${branch}`, "--jq", ".object.sha"], `reading ${branch} in ${repo}`);
	if (now === sha) return;
	await must(gh, ["api", "-X", "PATCH", `repos/${repo}/git/refs/heads/${branch}`, "-f", `sha=${sha}`, "-F", "force=true"], `moving ${branch} back in ${repo}`);
}

/** production's head, made at the build's first commit when the repository has none yet. A production the kit has no
 * record of putting there, or one that appears while the kit makes it, gives a reason to skip: trial:checks would
 * refuse every check against it, and the kit never moves production backwards. */
async function productionHead(gh: Gh, repo: string, build: string, log: string): Promise<string | { skipped: string }> {
	const r = await gh(["api", `repos/${repo}/git/ref/heads/production`, "--jq", ".object.sha"]);
	if (r.code === 0) {
		const sha = r.stdout.trim();
		if (lastProduction(readLog(log), repo) !== sha) return { skipped: `production is at ${sha.slice(0, 8)}, and the kit has no record of putting it there` };
		return sha;
	}
	if (!notFound(r.stderr)) throw new Error(`reading production in ${repo} failed: ${r.stderr.trim().slice(-300)}`);
	const shas = (await must(gh, ["api", "--paginate", `repos/${repo}/commits?sha=${build}&per_page=100`, "--jq", ".[].sha"], `listing ${repo}'s commits`))
		.split("\n")
		.filter((line) => SHA.test(line.trim()));
	const root = shas.at(-1)?.trim();
	if (!root) throw new Error(`${repo} has no commits before ${build.slice(0, 8)}`);
	const made = await gh(["api", "-X", "POST", `repos/${repo}/git/refs`, "-f", "ref=refs/heads/production", "-f", `sha=${root}`]);
	if (made.code !== 0) {
		if (exists(made.stderr)) return { skipped: "production appeared while the kit was making it" };
		throw new Error(`making production in ${repo} failed: ${made.stderr.trim().slice(-300)}`);
	}
	appendLog(log, { at: new Date().toISOString(), repo, outcome: "production-made", production: root });
	return root;
}

/** Opens the check's pull request from check/<8> into review/<8>, or finds the one already open, or says why the run
 * gets the Markdown sheet instead. Nothing changes on GitHub before the three reasons to skip are ruled out. */
export async function openCheck(o: { org: string; marker: Marker; items: string[]; preface?: string; gh?: Gh; log?: string }): Promise<Opened | { skipped: string }> {
	const gh = o.gh ?? realGh;
	const log = o.log ?? STATE_LOG;
	const { build } = o.marker;
	if (!SHA.test(build)) throw new Error(`bad build commit: ${build}`);
	const repo = repoOf(o.org, o.marker);
	const short = build.slice(0, 8);
	if ((await gh(["repo", "view", repo, "--json", "name"])).code !== 0) return { skipped: `no repository ${repo}` };
	if ((await gh(["api", `repos/${repo}/commits/${build}`, "--jq", ".sha"])).code !== 0) return { skipped: `the build ${short} isn't in ${repo}` };
	const workflows = await gh(["api", `repos/${repo}/contents/.github/workflows?ref=${build}`]);
	if (workflows.code === 0) return { skipped: "the build has .github/workflows, which GitHub would run" };
	if (!notFound(workflows.stderr)) return { skipped: `couldn't look for .github/workflows: ${workflows.stderr.trim().slice(-200)}` };

	// Labels, issues, comments and branches fire GitHub's events, which run workflows from main's head too, not only from
	// the build. So Actions goes off first, as ensureRunRepo does for plain runs, and a failure stops the check. A reused
	// check gets a comment from the serve, so this comes before the reuse too.
	await must(gh, ["api", "-X", "PUT", `repos/${repo}/actions/permissions`, "-F", "enabled=false"], `turning GitHub Actions off in ${repo}`);
	const open = JSON.parse(await must(gh, ["pr", "list", "--repo", repo, "--head", `check/${short}`, "--state", "open", "--json", "number,url"], "listing open checks")) as { number: number; url: string }[];
	if (open.length > 0) {
		await makeBranch(gh, repo, `check/${short}`, build);
		// The open check keeps the item count it was opened with, even if the checklist changed since.
		const before = readLog(log).findLast((e) => e.repo === repo && e.pr === open[0].number && e.outcome === "opened");
		appendLog(log, { at: new Date().toISOString(), repo, pr: open[0].number, outcome: "opened", build, items: before?.items ?? o.items.length });
		return { url: open[0].url, number: open[0].number, made: false };
	}

	await must(gh, ["repo", "edit", repo, "--enable-issues"], `turning issues on in ${repo}`);
	for (const label of LABELS) await must(gh, ["label", "create", label, "--repo", repo, "--force"], `making the label ${label}`);
	const production = await productionHead(gh, repo, build, log);
	if (typeof production !== "string") return production;
	const status = (await must(gh, ["api", `repos/${repo}/compare/${production}...${build}`, "--jq", ".status"], "comparing the build with production")).trim();
	if (status === "identical" || status === "behind") return { skipped: `the build ${short} is already in production` };
	if (status !== "ahead") return { skipped: `the build ${short} doesn't descend from production (${status})` };
	await makeBranch(gh, repo, `check/${short}`, build);
	await makeBranch(gh, repo, `review/${short}`, production);
	const url = await must(
		gh,
		["pr", "create", "--repo", repo, "--head", `check/${short}`, "--base", `review/${short}`, "--title", checkTitle(o.marker), "--body", checkBody(o.marker, o.items, o.preface), "--label", "sam-check"],
		"opening the check",
	);
	const number = Number(url.split("/").at(-1));
	if (!Number.isInteger(number)) throw new Error(`gh pr create gave no pull request: ${url.slice(-200)}`);
	appendLog(log, { at: new Date().toISOString(), repo, pr: number, outcome: "opened", build, items: o.items.length });
	return { url, number, made: true };
}

/** A comment on the check with what Sam needs to test the served build: its address, test accounts and stop time. */
export async function commentServe(o: { org: string; marker: Marker; number: number; lines: string[]; gh?: Gh }): Promise<void> {
	const gh = o.gh ?? realGh;
	// Through the REST API: gh 2.45's pr commands that change a pull request fail on GitHub's retired Projects classic.
	await must(gh, ["api", "-X", "POST", `repos/${repoOf(o.org, o.marker)}/issues/${o.number}/comments`, "-f", `body=${o.lines.join("\n")}`], "commenting on the check");
}
