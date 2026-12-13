// pnpm trial:github <agent> <runId>: gives a kept plain run its private repository in the organization, as a new plain
// run gets at the start of each stage (task #169, design 2026-12-12-harness-trial-plain-runs-on-github, section 4). It
// makes the repository if it isn't there, pushes main with its full history from a fresh repository, never from the
// run's own remote.git, and pushes the CI results if the run has any. It is safe to run again: main stays as it is, and
// the branch ci-results gets the same files in a new commit.
//
// An AgentCore run never had a repository: the kit kept its code in the mirror (task #166, option A), so it gets one
// the same way. With --failed <report> --why "<reason>", the report goes to the branch failure-report as
// FAILURE-REPORT.md, and the repository gets the description "Failed: <reason> ..." and the topic failed.
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { ciDir } from "./ci.ts";
import { DESCRIPTION_MAX, ensureRunRepo, markRepoFailed, pushCiResults, pushFromRemote, pushReport, runRepoUrl } from "./github-mirror.ts";
import { plainGitHubKeys, say } from "./run.ts";
import { folderFor, type RunFolder, runsRoot } from "./run-folder.ts";

export interface ToGitHubDeps {
	root: string;
	ensure: (org: string, name: string) => Promise<"made" | "there">;
	push: (remote: string, url: string, token: string) => Promise<string>;
	pushCi: (folder: Pick<RunFolder, "dir">, url: string, token: string) => Promise<void>;
	report: (file: string, url: string, token: string) => Promise<void>;
	markFailed: (org: string, name: string, description: string) => Promise<void>;
	say: (text: string) => void;
}

/** The runs whose repository the kit didn't make at their start. */
const WITHOUT_REPOSITORY = ["plain-claude-code", "agentcore"];

export async function toGitHub(agent: string, runId: string, keys: { token: string; org: string }, deps: ToGitHubDeps, failed?: { report: string; why: string }) {
	if (!WITHOUT_REPOSITORY.includes(agent)) throw new Error(`${agent} runs already have their repository in the organization: the kit made it at their start`);
	// The group doesn't change a run's paths.
	const folder = folderFor(agent, runId, 1, deps.root);
	if (!existsSync(folder.remote)) throw new Error(`no run at ${folder.dir}`);
	const description = failed ? `Failed: ${failed.why.trim()} The report is FAILURE-REPORT.md on the branch failure-report.` : null;
	if (failed && !failed.why.trim()) throw new Error("give the reason the run failed with --why");
	if (failed && !existsSync(failed.report)) throw new Error(`no report at ${failed.report}`);
	if (description && description.length > DESCRIPTION_MAX) throw new Error(`the description is longer than GitHub's ${DESCRIPTION_MAX} characters: shorten --why`);
	const repoUrl = runRepoUrl(keys.org, agent, runId);
	const made = await deps.ensure(keys.org, `${agent}-${runId}`);
	deps.say(`${repoUrl}: ${made === "made" ? "made" : "already there"}`);
	const head = await deps.push(folder.remote, repoUrl, keys.token);
	deps.say(`main ${head.slice(0, 8)} pushed`);
	const ci = existsSync(ciDir(folder));
	if (ci) {
		await deps.pushCi(folder, repoUrl, keys.token);
		deps.say("CI results pushed to the branch ci-results");
	}
	if (failed && description) {
		await deps.report(failed.report, repoUrl, keys.token);
		deps.say("the report pushed to the branch failure-report");
		await deps.markFailed(keys.org, `${agent}-${runId}`, description);
		deps.say("labelled failed");
	}
	return { repoUrl, head, made, ci };
}

async function main() {
	const { values, positionals } = parseArgs({ allowPositionals: true, options: { failed: { type: "string" }, why: { type: "string" } } });
	const [agent, runId] = positionals;
	if (!agent || !runId || (values.failed === undefined) !== (values.why === undefined))
		throw new Error('usage: pnpm trial:github <plain-claude-code|agentcore> <runId> [--failed <report.md> --why "<reason>"]');
	const failed = values.failed !== undefined && values.why !== undefined ? { report: resolve(values.failed), why: values.why } : undefined;
	await toGitHub(agent, runId, plainGitHubKeys(), { root: runsRoot(), ensure: ensureRunRepo, push: pushFromRemote, pushCi: pushCiResults, report: pushReport, markFailed: (o, n, d) => markRepoFailed(o, n, d), say }, failed);
}

if (process.argv[1] === import.meta.filename) await main();
