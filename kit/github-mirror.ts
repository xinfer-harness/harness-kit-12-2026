// A remote run's code lives in a private GitHub repository, one per run, in an organization that holds only trial runs
// (design 2026-12-11, section 3; plan task 2). The kit keeps a mirror of it in the run folder's remote.git, so its bars,
// CI, scoring and kept ref work as they do for a plain run. Transfers to and from GitHub run in the git box with a
// network, mounting only the mirror or the CI results. The token goes in as a header through the child's environment,
// passed to Docker by name, so it is never in a command line. Repositories are created with Sam's gh login.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { exec } from "../lib/exec.ts";
import { ciDir } from "./ci.ts";
import { assertRealDirs, boxArgs, boxedGit, boxedSh, type Mount } from "./git-box.ts";
import type { RunFolder } from "./run-folder.ts";

const NAME = /^[A-Za-z0-9][A-Za-z0-9-]*$/;

/** The run's repository: https://github.com/<org>/<agent>-<runId>. */
export function runRepoUrl(org: string, agent: string, runId: string): string {
	if (!NAME.test(org)) throw new Error(`not a GitHub organization name: ${JSON.stringify(org)}`);
	if (!NAME.test(agent) || !NAME.test(runId)) throw new Error(`bad repository name: ${agent}-${runId}`);
	return `https://github.com/${org}/${agent}-${runId}`;
}

/** The git box's arguments with the bridge network and the GitHub header, which Docker takes from the environment. */
export function netBoxArgs(mounts: Mount[], cwd: string, entrypoint: "git" | "sh", args: string[]): string[] {
	const base = boxArgs(mounts, cwd, entrypoint, args);
	const at = base.indexOf("--network");
	if (at < 0 || base[at + 1] !== "none") throw new Error("git box: expected --network none");
	const out = [...base];
	out[at + 1] = "bridge";
	const header = ["-e", "GIT_CONFIG_COUNT=1", "-e", "GIT_CONFIG_KEY_0=http.https://github.com/.extraheader", "-e", "GIT_CONFIG_VALUE_0"];
	out.splice(1, 0, ...header);
	return out;
}

/** The child's environment: the parent's, with the header that carries the token. */
export function gitHubEnv(token: string, base: NodeJS.ProcessEnv = process.env): Record<string, string> {
	const env: Record<string, string> = {};
	for (const [k, v] of Object.entries(base)) if (v !== undefined) env[k] = v;
	env.GIT_CONFIG_VALUE_0 = `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`;
	return env;
}

/** An error's text without the token or its header. */
export function redact(text: string, token: string): string {
	if (!token) return text;
	const b64 = Buffer.from(`x-access-token:${token}`).toString("base64");
	return text.split(b64).join("[header]").split(token).join("[token]");
}

/** A file:// URL, used by the live tests, is mounted so the box can reach it. */
const urlMounts = (url: string, readOnly: boolean): Mount[] => (url.startsWith("file://") ? [{ path: url.slice("file://".length), readOnly }] : []);

async function netSh(mounts: Mount[], cwd: string, script: string, values: string[], token: string): Promise<string> {
	assertRealDirs(mounts);
	const r = await exec("docker", netBoxArgs(mounts, cwd, "sh", ["-c", script, "sh", ...values]), { env: gitHubEnv(token), timeoutMs: 10 * 60_000 });
	if (r.code !== 0) throw new Error(redact(`git with GitHub failed: ${(r.stderr || r.stdout).trim().slice(-500)}`, token));
	return r.stdout.trim();
}

/** Creates the run's private repository with Sam's gh login. */
export async function createRunRepo(org: string, name: string): Promise<void> {
	if (!NAME.test(org) || !NAME.test(name)) throw new Error(`bad repository: ${org}/${name}`);
	const r = await exec("gh", ["repo", "create", `${org}/${name}`, "--private", "--disable-issues", "--disable-wiki"], { timeoutMs: 120_000 });
	if (r.code !== 0) throw new Error(`gh repo create ${org}/${name} failed: ${r.stderr.trim().slice(-300)}`);
}

/** What gh answers. */
export type Gh = (args: string[]) => Promise<{ code: number; stdout: string; stderr: string }>;
export const realGh: Gh = (args) => exec("gh", args, { timeoutMs: 120_000 });

/** Makes a plain run's private repository with Sam's gh login unless gh finds it already (task #169: a later group of
 * a plain run that started before the repositories, or `pnpm trial:github` run twice). Either way it then turns GitHub
 * Actions off for it: a workflow file in the agent's code would otherwise run on GitHub's machines, outside the
 * sandbox and with the network. A failure there stops before anything is pushed. */
export async function ensureRunRepo(org: string, name: string, gh: Gh = realGh): Promise<"made" | "there"> {
	if (!NAME.test(org) || !NAME.test(name)) throw new Error(`bad repository: ${org}/${name}`);
	let made: "made" | "there" = "there";
	if ((await gh(["repo", "view", `${org}/${name}`, "--json", "name"])).code !== 0) {
		const r = await gh(["repo", "create", `${org}/${name}`, "--private", "--disable-issues", "--disable-wiki"]);
		if (r.code !== 0) throw new Error(`gh repo create ${org}/${name} failed: ${r.stderr.trim().slice(-300)}`);
		made = "made";
	}
	const off = await gh(["api", "-X", "PUT", `repos/${org}/${name}/actions/permissions`, "-F", "enabled=false"]);
	if (off.code !== 0) throw new Error(`GitHub Actions not turned off for ${org}/${name}: ${(off.stderr || off.stdout).trim().slice(-300)}`);
	return made;
}

/** The longest description GitHub keeps for a repository. */
export const DESCRIPTION_MAX = 350;

/** Labels a failed run's repository with Sam's gh login: its description and the topic failed (task #166). */
export async function markRepoFailed(org: string, name: string, description: string, gh: Gh = realGh): Promise<void> {
	if (!NAME.test(org) || !NAME.test(name)) throw new Error(`bad repository: ${org}/${name}`);
	if (description.length > DESCRIPTION_MAX) throw new Error(`the description is longer than GitHub's ${DESCRIPTION_MAX} characters`);
	const r = await gh(["repo", "edit", `${org}/${name}`, "--description", description, "--add-topic", "failed"]);
	if (r.code !== 0) throw new Error(`gh repo edit ${org}/${name} failed: ${(r.stderr || r.stdout).trim().slice(-300)}`);
}

/** Puts a failed run's report on its repository's branch failure-report as FAILURE-REPORT.md, in one commit that
 * replaces the last, from a fresh repository, as pushCiResults does; main stays as the agent left it (task #166). */
export async function pushReport(report: string, url: string, token: string): Promise<void> {
	const work = mkdtempSync(join(tmpdir(), "report-push-"));
	try {
		const script = [
			"set -e",
			'cd "$2"',
			"git init -q -b failure-report .",
			'cp "$3/$4" FAILURE-REPORT.md',
			"git add -A",
			"git -c 'user.name=run kit' -c user.email=kit@localhost commit -q -m 'Failure report'",
			'git push -q --force "$1" failure-report:failure-report',
		].join("\n");
		await netSh([{ path: work }, { path: dirname(report), readOnly: true }, ...urlMounts(url, false)], work, script, [url, work, dirname(report), basename(report)], token);
	} finally {
		rmSync(work, { recursive: true, force: true });
	}
}

/** Pushes the mirror's main to the run's repository. */
export async function pushMain(mirror: string, url: string, token: string): Promise<void> {
	const script = 'set -e\ngit -c core.hooksPath=/dev/null push -q "$1" main:main';
	await netSh([{ path: mirror }, ...urlMounts(url, false)], mirror, script, [url], token);
}

/** Fetches the run's main into the mirror, keeps its head as refs/kit/seen/<sha>, and returns it; null when the
 * repository has no main. A force-push moves the mirror's main too, every head seen before stays kept, and `say` is
 * told: the run's private repository can't refuse a force-push on GitHub's free plan. */
export async function fetchMain(mirror: string, url: string, token: string, say?: (text: string) => void): Promise<string | null> {
	const script = [
		"set -e",
		'if [ -z "$(git ls-remote "$1" refs/heads/main)" ]; then echo none; exit 0; fi',
		"old=$(git rev-parse -q --verify refs/heads/main || true)",
		'git fetch -q --no-tags "$1" +refs/heads/main:refs/heads/main',
		"head=$(git rev-parse refs/heads/main)",
		'git update-ref "refs/kit/seen/$head" "$head"',
		'if [ -n "$old" ] && ! git merge-base --is-ancestor "$old" "$head"; then echo "forced $old"; fi',
		'echo "$head"',
	].join("\n");
	const lines = (await netSh([{ path: mirror }, ...urlMounts(url, true)], mirror, script, [url], token)).split("\n");
	const forced = lines.find((line) => line.startsWith("forced "))?.slice("forced ".length);
	if (forced) say?.(`main on GitHub was force-pushed: ${forced.slice(0, 8)} is no longer in it; the kit keeps the heads it saw under refs/kit/seen`);
	const out = lines.at(-1) ?? "";
	if (out === "none") return null;
	if (!/^[0-9a-f]{40}$/.test(out)) throw new Error(`fetchMain: unexpected output ${JSON.stringify(out.slice(0, 80))}`);
	return out;
}

/** A fetch that GitHub may not answer: up to `tries` tries a minute apart, then "unreachable". `say` is told why each
 * try failed; the error text has the token taken out already. */
export async function fetchWithRetry(fetch: () => Promise<string | null>, sleep: (ms: number) => Promise<void>, tries = 3, say?: (text: string) => void): Promise<string | null | "unreachable"> {
	for (let n = 1; ; n++) {
		try {
			return await fetch();
		} catch (error) {
			say?.(`fetching main from GitHub failed (try ${n} of ${tries}): ${String(error).slice(0, 300)}`);
			if (n >= tries) return "unreachable";
			await sleep(60_000);
		}
	}
}

/** Runs calls of fn one at a time, in the order they came: each starts once the one before it has ended, failed or not.
 * The CI watcher and the bars both fetch into the mirror, and two git fetches at once can fail on its ref lock. */
export function oneAtATime<A extends unknown[], T>(fn: (...args: A) => Promise<T>): (...args: A) => Promise<T> {
	let last: Promise<unknown> = Promise.resolve();
	return (...args) => {
		const next = last.then(() => fn(...args));
		last = next.catch(() => {});
		return next;
	};
}

/** Pushes every file of the run's CI results folder as one commit on the branch ci-results, replacing the last. */
export async function pushCiResults(folder: Pick<RunFolder, "dir">, url: string, token: string): Promise<void> {
	const work = mkdtempSync(join(tmpdir(), "ci-push-"));
	try {
		const results = ciDir(folder);
		const script = [
			"set -e",
			'cd "$2"',
			"git init -q -b ci-results .",
			'for f in "$3"/*.json; do [ -f "$f" ] && cp "$f" .; done',
			"git add -A",
			"git -c 'user.name=run kit' -c user.email=kit@localhost commit -q --allow-empty -m 'CI results'",
			'git push -q --force "$1" ci-results:ci-results',
		].join("\n");
		await netSh([{ path: work }, { path: results, readOnly: true }, ...urlMounts(url, false)], work, script, [url, work, results], token);
	} finally {
		rmSync(work, { recursive: true, force: true });
	}
}

/**
 * Pushes a plain run's main to its repository (task #169, design 2026-12-12-harness-trial-plain-runs-on-github). The
 * sandbox can write the run's remote.git, its config and hooks included, so git never runs there with the token: in
 * the box with no network, a fresh bare repository in a temporary folder fetches the remote's main, and that fresh
 * repository, whose config git wrote, pushes it with the token. Returns the head pushed.
 */
export async function pushFromRemote(remote: string, url: string, token: string): Promise<string> {
	const mounts = remoteMounts(remote);
	const fresh = mkdtempSync(join(tmpdir(), "run-push-"));
	try {
		const script = ["set -e", 'git init -q --bare -b main "$2"', 'cd "$2"', 'git fetch -q --no-tags "$1" +refs/heads/main:refs/heads/main', "git rev-parse main"].join("\n");
		const r = await boxedSh([...mounts, { path: fresh }], fresh, script, [remote, fresh]);
		if (r.code !== 0) throw new Error(`fetching the run's main failed: ${(r.stderr || r.stdout).trim().slice(-300)}`);
		const head = r.stdout.trim().split("\n").at(-1) ?? "";
		if (!/^[0-9a-f]{40}$/.test(head)) throw new Error(`pushFromRemote: unexpected head ${JSON.stringify(head.slice(0, 80))}`);
		await pushMain(fresh, url, token);
		return head;
	} finally {
		rmSync(fresh, { recursive: true, force: true });
	}
}

/**
 * The box's mounts for reading a plain run's remote: its run folder, read-only, never remote.git itself. The sandbox
 * can write the run folder, so the agent could swap remote.git for a link between the kit's check and Docker's mount,
 * and Docker would mount the link's target from the host. Inside the box a link resolves among the box's own mounts,
 * and the run folder itself can't be swapped: the sandbox can't write the folder that holds it.
 */
export function remoteMounts(remote: string): Mount[] {
	if (basename(remote) !== "remote.git") throw new Error(`not a run's remote.git: ${remote}`);
	return [{ path: dirname(remote), readOnly: true }];
}

/** The head of a plain run's main, read in the box through its run folder (remoteMounts). */
export async function headOf(remote: string): Promise<string> {
	const r = await boxedGit(remoteMounts(remote), dirname(remote), ["-C", remote, "rev-parse", "main"]);
	const head = r.stdout.trim();
	if (r.code !== 0 || !/^[0-9a-f]{40}$/.test(head)) throw new Error(`reading the run's main failed: ${(r.stderr || r.stdout).trim().slice(-300)}`);
	return head;
}

/** While a plain run goes on: looks at its remote's head every `pollMs` and pushes when it changed since the last push
 * that worked. A failed look or push is said, and tried again at the next look. */
export async function mirrorPushes(o: {
	head: () => Promise<string>;
	push: () => Promise<unknown>;
	sleep: (ms: number) => Promise<void>;
	stopped: () => boolean;
	pollMs?: number;
	say: (text: string) => void;
}): Promise<void> {
	let pushed = "";
	while (!o.stopped()) {
		try {
			const head = await o.head();
			if (head !== pushed) {
				await o.push();
				pushed = head;
			}
		} catch (error) {
			o.say(`not pushed to GitHub: ${String(error).slice(0, 300)}`);
		}
		if (o.stopped()) break;
		await o.sleep(o.pollMs ?? 60_000);
	}
}
