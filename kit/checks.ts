// pnpm trial:checks [--list | --save <agent> <runId> <stage>]: handles Sam's merged checks (task #175, design
// 2026-12-13 section 4). A systemd timer runs it every 15 minutes from Sam's checkout. For each check pull request that
// is merged or closed and not yet done, in the order Sam merged them, it qualifies the submission (code, then one model
// call on the notes) and either rejects it in a comment, moves the run's production branch to the build when every box
// is ticked, or opens an issue for each unticked item. It writes only to GitHub and to its state log, never to the
// repository. --list prints every check; --save writes a done check's text to results/ for the write-up.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { appendLog, lastProduction, type LogEntry, readLog, STATE_LOG } from "./check-github.ts";
import { type JudgedItem, judgeNotes } from "./check-judge.ts";
import { bodyHash, checklistItems, type Marker, parseCheck, type Problem, ruleProblems, stageName, withSeeLinks } from "./check-pr.ts";
import { type Gh, realGh } from "./github-mirror.ts";
import { parseGroup, resultStem, type Group } from "./group.ts";
import { ENV_FILE, readHarnessEnv } from "./harness-env.ts";
import { KIT_ROOT, MAIN_CLONE } from "./root.ts";
import { checklistFor, sheetWarning } from "./serve.ts";
import { RESULTS } from "./table.ts";
import { readFileSync } from "node:fs";

/** Sam's two accounts, the organization's owners. Only their merge counts (design assumption 5). */
export const SAM = ["samswen", "xinferai"] as const;

export type CheckPr = {
	repo: string;
	number: number;
	url: string;
	body: string;
	headSha: string;
	headRef: string;
	baseRef: string;
	state: "MERGED" | "CLOSED";
	mergedAt: string | null;
	mergedBy: string | null;
	labels: string[];
};

export type Outcome = "not-sam" | "rejected" | "unchanged" | "judge-failed" | "moved" | "already-in" | "refused" | "issues" | "closed" | "no-record";

type Deps = { gh: Gh; judge: (items: JudgedItem[]) => Promise<Problem[]>; log: string; expected: (m: Marker) => number; now: () => Date };

async function must(gh: Gh, args: string[], what: string): Promise<string> {
	const r = await gh(args);
	if (r.code !== 0) throw new Error(`${what} failed: ${(r.stderr || r.stdout).trim().slice(-300)}`);
	return r.stdout.trim();
}

const short = (sha: string) => sha.slice(0, 8);

/** The rejected entry's fingerprint, when the check's last word from the kit was a rejection. */
function rejectedHash(entries: LogEntry[], repo: string, pr: number): string | null {
	for (let k = entries.length - 1; k >= 0; k--) {
		const e = entries[k];
		if (e.repo !== repo || e.pr !== pr) continue;
		if (e.outcome === "rejected") return e.hash ?? null;
		if (e.outcome !== "unchanged" && e.outcome !== "judge-failed") return null;
	}
	return null;
}

/** The kit's record of opening this check: the build and the item count. Null when it has none. */
const openedEntry = (entries: LogEntry[], repo: string, pr: number): LogEntry | null =>
	entries.findLast((e) => e.repo === repo && e.pr === pr && e.outcome === "opened" && typeof e.build === "string") ?? null;

/** The kit's last word on this check in its log, such as "rejected" or "no-record". */
const lastOutcome = (entries: LogEntry[], repo: string, pr: number): string | null => entries.findLast((e) => e.repo === repo && e.pr === pr)?.outcome ?? null;

const PEOPLE = "query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){author{login} editor{login}}}}";

/** Who opened the check, and who last edited its text (null when nobody edited it since it was opened). */
async function people(gh: Gh, repo: string, pr: number): Promise<{ author: string | null; editor: string | null }> {
	const [owner, name] = repo.split("/");
	const out = JSON.parse(await must(gh, ["api", "graphql", "-f", `query=${PEOPLE}`, "-f", `owner=${owner}`, "-f", `name=${name}`, "-F", `number=${pr}`], "reading who wrote the check")) as {
		data: { repository: { pullRequest: { author: { login: string } | null; editor: { login: string } | null } } };
	};
	const p = out.data.repository.pullRequest;
	return { author: p.author?.login ?? null, editor: p.editor?.login ?? null };
}

const isSam = (login: string | null) => login !== null && (SAM as readonly string[]).includes(login);

const problemLine = (p: Problem) => `- ${p.item === null ? "The text" : `Item ${p.item}`}: ${p.what.replace(/\.$/, "")}.`;

/** The issue a "see #N" names, or a problem when #N isn't an issue in this repository. */
async function seeIssue(gh: Gh, repo: string, n: number): Promise<{ number: number; title: string; body: string; state: string } | null> {
	const r = await gh(["api", `repos/${repo}/issues/${n}`]);
	if (r.code !== 0) {
		if (/HTTP 404|Not Found/.test(r.stderr)) return null;
		throw new Error(`reading #${n} in ${repo} failed: ${r.stderr.trim().slice(-300)}`);
	}
	const issue = JSON.parse(r.stdout) as { number: number; title: string; body: string | null; state: string; pull_request?: unknown };
	if (issue.pull_request !== undefined) return null;
	return { number: issue.number, title: issue.title, body: issue.body ?? "", state: issue.state };
}

/** Handles one merged or closed check, as design section 4 says. Each step is safe to repeat after a failure. */
export async function handleCheck(pr: CheckPr, deps: Deps): Promise<Outcome> {
	const { gh, log } = deps;
	const { repo } = pr;
	const n = String(pr.number);
	const at = () => deps.now().toISOString();
	// gh 2.45 can't edit a pull request or an issue (its query asks for Projects classic, which GitHub refuses), so every
	// change to an existing pull request or issue goes through the REST API. -f sends each value as a plain string.
	const comment = (text: string) => must(gh, ["api", "-X", "POST", `repos/${repo}/issues/${n}/comments`, "-f", `body=${text}`], "commenting on the check");
	const label = (name: string) => must(gh, ["api", "-X", "POST", `repos/${repo}/issues/${n}/labels`, "-f", `labels[]=${name}`], `labelling the check ${name}`);
	// kit-done comes last: a failure before it leaves the check to be handled again, and every step before it is safe to
	// repeat. Branches an open check uses stay: a serve started again for the same build reuses them.
	const finish = async (outcome: Outcome, extra: Partial<LogEntry> = {}): Promise<Outcome> => {
		const open = JSON.parse(await must(gh, ["pr", "list", "--repo", repo, "--state", "open", "--limit", "200", "--json", "headRefName,baseRefName"], "listing open pull requests")) as {
			headRefName: string;
			baseRefName: string;
		}[];
		const inUse = new Set(open.flatMap((p) => [p.headRefName, p.baseRefName]));
		for (const branch of [pr.headRef, pr.baseRef]) {
			if (!/^(check|review)\/[0-9a-f]{8}$/.test(branch) || inUse.has(branch)) continue;
			const r = await gh(["api", "-X", "DELETE", `repos/${repo}/git/refs/heads/${branch}`]);
			if (r.code !== 0 && !/HTTP 404|HTTP 422|Not Found|does not exist/.test(r.stderr)) throw new Error(`deleting ${branch} failed: ${r.stderr.trim().slice(-300)}`);
		}
		appendLog(log, { at: at(), repo, pr: pr.number, outcome, ...extra });
		if (pr.labels.includes("kit-rejected")) {
			const r = await gh(["api", "-X", "DELETE", `repos/${repo}/issues/${n}/labels/kit-rejected`]);
			if (r.code !== 0 && !/HTTP 404|Not Found/.test(r.stderr)) throw new Error(`removing kit-rejected failed: ${r.stderr.trim().slice(-300)}`);
		}
		await label("kit-done");
		return outcome;
	};

	if (pr.state === "CLOSED") return finish("closed");
	if (!isSam(pr.mergedBy)) {
		await comment(`This check was merged by ${pr.mergedBy ?? "an unknown account"}. The kit acts only on a merge by ${SAM.join(" or ")}, so it changed nothing.`);
		return finish("not-sam");
	}
	// The kit opens checks with Sam's gh login. Only Sam's accounts may have written the text the kit acts on.
	const who = await people(gh, repo, pr.number);
	if (!isSam(who.author)) {
		await comment(`This check was opened by ${who.author ?? "an unknown account"}, not by the kit. The kit changed nothing.`);
		return finish("refused");
	}

	const hash = bodyHash(pr.body);
	if (rejectedHash(readLog(log), repo, pr.number) === hash) {
		appendLog(log, { at: at(), repo, pr: pr.number, outcome: "unchanged", hash });
		return "unchanged";
	}

	const parsed = parseCheck(pr.body);
	// The check must be the kit's: the build it logged when it opened the check, the hidden line and the head agree, and
	// the hidden line names this repository's run. With no record at all (a lost log), it waits, and says so once.
	const opened = openedEntry(readLog(log), repo, pr.number);
	if (parsed.marker && !opened) {
		if (lastOutcome(readLog(log), repo, pr.number) === "no-record") return "no-record";
		await comment(`The kit has no record of opening this check in its log on rag-dev, ${STATE_LOG}. It leaves the check as it is, and acts on it once the record is back.`);
		appendLog(log, { at: at(), repo, pr: pr.number, outcome: "no-record" });
		return "no-record";
	}
	if (parsed.marker && opened) {
		const m = parsed.marker;
		if (`${m.agent}-${m.runId}` !== repo.split("/")[1] || m.build !== opened.build || m.build !== pr.headSha) {
			await comment(
				`The kit opened this check for build ${short(opened.build as string)} of ${repo.split("/")[1]}. The hidden kit line names ${m.agent}-${m.runId} at ${short(m.build)}, and this pull request's head is ${short(pr.headSha)}. They must all agree, so the kit changed nothing.`,
			);
			return finish("refused");
		}
	}

	// Qualify: code first, then one model call on the notes, with the issue each "see #N" names. The item count is the
	// one the check was opened with, so a checklist changed since doesn't block it.
	const problems = ruleProblems(parsed, parsed.marker ? (opened?.items ?? deps.expected(parsed.marker)) : parsed.items.length);
	if (who.editor !== null && !isSam(who.editor)) problems.unshift({ item: null, what: `it was last edited by ${who.editor}, not by ${SAM.join(" or ")}; save it again from your account` });
	const items: JudgedItem[] = [];
	for (const item of parsed.items) {
		if (item.ticked || item.see === null) {
			items.push(item);
			continue;
		}
		const issue = await seeIssue(gh, repo, item.see);
		if (!issue) problems.push({ item: item.n, what: `#${item.see} isn't an issue in this repository` });
		items.push(issue ? { ...item, issue: { number: issue.number, title: issue.title, body: issue.body } } : item);
	}
	if (problems.length === 0) {
		try {
			problems.push(...(await deps.judge(items)));
		} catch (error) {
			appendLog(log, { at: at(), repo, pr: pr.number, outcome: "judge-failed", hash });
			console.error(`${pr.url}: the judge's call failed: ${error instanceof Error ? error.message : String(error)}`);
			return "judge-failed";
		}
	}
	if (problems.length > 0) {
		await comment(["The kit can't take this check yet:", "", ...problems.map(problemLine), "", "Edit this pull request's text and save it. The kit reads it again within 15 minutes."].join("\n"));
		await label("kit-rejected");
		appendLog(log, { at: at(), repo, pr: pr.number, outcome: "rejected", hash });
		return "rejected";
	}

	const marker = parsed.marker as Marker;
	const production = await must(gh, ["api", `repos/${repo}/git/ref/heads/production`, "--jq", ".object.sha"], "reading production");

	const unticked = parsed.items.filter((i) => !i.ticked);
	if (unticked.length === 0) {
		// A run that failed after the move finishes it now: production is at this build because the kit moved it here.
		const movedHere = readLog(log).some((e) => e.repo === repo && e.pr === pr.number && e.outcome === "production-moved" && e.production === marker.build);
		if (movedHere && production === marker.build) {
			await comment(`Every box is ticked. production is now at ${short(marker.build)}.`);
			return finish("moved", { production: marker.build });
		}
		const expected = lastProduction(readLog(log), repo);
		if (production !== expected) {
			await comment(`production is at ${short(production)}, but the kit last put it at ${expected ? short(expected) : "no commit it knows"}. Someone else moved it, so the kit changed nothing.`);
			return finish("refused");
		}
		const status = await must(gh, ["api", `repos/${repo}/compare/${production}...${marker.build}`, "--jq", ".status"], "comparing the build with production");
		if (status === "identical" || status === "behind") {
			await comment(`Every box is ticked. production already has ${short(marker.build)}, so it didn't move.`);
			return finish("already-in");
		}
		if (status !== "ahead") {
			await comment(`Every box is ticked, but ${short(marker.build)} doesn't descend from production (${status}). The kit changed nothing.`);
			return finish("refused");
		}
		await must(gh, ["api", "-X", "PATCH", `repos/${repo}/git/refs/heads/production`, "-f", `sha=${marker.build}`, "-F", "force=false"], "moving production");
		appendLog(log, { at: at(), repo, pr: pr.number, outcome: "production-moved", production: marker.build });
		await comment(`Every box is ticked. production is now at ${short(marker.build)}.`);
		return finish("moved", { production: marker.build });
	}

	// Some items failed: production stays, and each unticked item gets its issue.
	const stage = stageName(marker.group);
	const stageLabel = `stage-${String(marker.group)}`;
	await must(gh, ["label", "create", stageLabel, "--repo", repo, "--force"], `making the label ${stageLabel}`);
	let body = pr.body;
	const lines: string[] = [];
	for (const item of unticked) {
		if (item.see !== null) {
			await must(gh, ["api", "-X", "POST", `repos/${repo}/issues/${item.see}/comments`, "-f", `body=Failed again in Sam's check of ${marker.runId} ${stage}, build ${short(marker.build)}: ${pr.url}\n\nSam's note: ${item.note}`], `commenting on #${item.see}`);
			const issue = items.find((i) => i.n === item.n)?.issue;
			const state = issue ? (await seeIssue(gh, repo, issue.number))?.state : undefined;
			if (state === "closed") await must(gh, ["api", "-X", "PATCH", `repos/${repo}/issues/${item.see}`, "-f", "state=open"], `reopening #${item.see}`);
			lines.push(`- Item ${item.n}: #${item.see} (failed again)`);
			continue;
		}
		const words = item.text.length > 60 ? `${item.text.slice(0, 60).replace(/\s+\S*$/, "")}...` : item.text;
		const text = [`Sam's check of ${marker.runId} ${stage} left item ${item.n} unticked.`, "", `Item: ${item.text}`, "", `Sam's note: ${item.note}`, "", `Build: ${marker.build}`, `Check: ${pr.url}`].join("\n");
		const made = await must(
			gh,
			["api", "-X", "POST", `repos/${repo}/issues`, "-f", `title=${marker.runId} ${stage} item ${item.n}: ${words}`, "-f", `body=${text}`, "-f", "labels[]=sam-check", "-f", `labels[]=${stageLabel}`, "--jq", ".number"],
			`opening the issue for item ${item.n}`,
		);
		const issue = Number(made);
		if (!Number.isInteger(issue) || issue <= 0) throw new Error(`opening the issue for item ${item.n} gave no number: ${made.slice(-200)}`);
		body = withSeeLinks(body, new Map([[item.n, issue]]));
		await must(gh, ["api", "-X", "PATCH", `repos/${repo}/pulls/${n}`, "-f", `body=${body}`], "adding the issue's link to the check");
		lines.push(`- Item ${item.n}: #${issue}`);
	}
	await comment([`production stays at ${short(production)}. The unticked items' issues:`, "", ...lines].join("\n"));
	return finish("issues");
}

type ListedPr = {
	number: number;
	url: string;
	body: string;
	headRefOid: string;
	headRefName: string;
	baseRefName: string;
	state: string;
	mergedAt: string | null;
	mergedBy: { login: string } | null;
	labels: { name: string }[];
	title?: string;
};

const PR_FIELDS = "number,url,body,headRefOid,headRefName,baseRefName,state,mergedAt,mergedBy,labels,title";

async function repoChecks(org: string, gh: Gh): Promise<{ repo: string; prs: ListedPr[] }[]> {
	const names = (await must(gh, ["repo", "list", org, "--limit", "500", "--json", "name", "--jq", ".[].name"], `listing ${org}'s repositories`)).split("\n").filter(Boolean);
	const out: { repo: string; prs: ListedPr[] }[] = [];
	for (const name of names) {
		const repo = `${org}/${name}`;
		const prs = JSON.parse(await must(gh, ["pr", "list", "--repo", repo, "--state", "all", "--label", "sam-check", "--limit", "200", "--json", PR_FIELDS], `listing ${repo}'s checks`)) as ListedPr[];
		out.push({ repo, prs });
	}
	return out;
}

const toCheckPr = (repo: string, p: ListedPr): CheckPr => ({
	repo,
	number: p.number,
	url: p.url,
	body: p.body,
	headSha: p.headRefOid,
	headRef: p.headRefName,
	baseRef: p.baseRefName,
	state: p.state === "MERGED" ? "MERGED" : "CLOSED",
	mergedAt: p.mergedAt,
	mergedBy: p.mergedBy?.login ?? null,
	labels: p.labels.map((l) => l.name),
});

/** The checks to handle: closed ones first, then merged ones in the order Sam merged them; none already done. */
export async function pendingChecks(org: string, gh: Gh): Promise<CheckPr[]> {
	const all = (await repoChecks(org, gh)).flatMap(({ repo, prs }) =>
		prs.filter((p) => p.state !== "OPEN" && !p.labels.some((l) => l.name === "kit-done")).map((p) => toCheckPr(repo, p)),
	);
	const key = (p: CheckPr) => (p.state === "CLOSED" ? "" : (p.mergedAt ?? ""));
	return all.sort((a, b) => key(a).localeCompare(key(b)));
}

/** The text of the last done check of a run's stage, for --save. */
export function latestDone(prs: CheckPr[], group: Group): CheckPr | null {
	const done = prs.filter((p) => p.state === "MERGED" && p.labels.includes("kit-done") && parseCheck(p.body).marker?.group === group);
	return done.sort((a, b) => (a.mergedAt ?? "").localeCompare(b.mergedAt ?? "")).at(-1) ?? null;
}

const expectedItems = (m: Marker) => checklistItems(readFileSync(checklistFor(m.group), "utf8")).length;

async function main() {
	const args = process.argv.slice(2);
	const org = readHarnessEnv(ENV_FILE, ["HARNESS_GITHUB_ORG"]).HARNESS_GITHUB_ORG;
	if (args[0] === "--list") {
		for (const { prs } of await repoChecks(org, realGh)) {
			for (const p of prs) {
				const items = parseCheck(p.body).items;
				const issues = items.flatMap((i) => (i.see === null ? [] : [`#${i.see}`]));
				console.log(`${p.title ?? ""} | ${p.state.toLowerCase()} | ticked ${items.filter((i) => i.ticked).length}/${items.length} | ${p.labels.map((l) => l.name).join(",")} | issues ${issues.join(" ") || "none"} | ${p.url}`);
			}
		}
		return;
	}
	if (args[0] === "--save") {
		const [, agent, runId, stage] = args;
		const group = parseGroup(stage);
		if (!agent || !runId || group === null) throw new Error("usage: pnpm trial:checks --save <agent> <runId> <1|2|request|3|change>");
		const repo = `${org}/${agent}-${runId}`;
		const listed = JSON.parse(await must(realGh, ["pr", "list", "--repo", repo, "--state", "merged", "--label", "sam-check", "--limit", "200", "--json", PR_FIELDS], `listing ${repo}'s checks`)) as ListedPr[];
		const pr = latestDone(listed.map((p) => toCheckPr(repo, p)), group);
		if (!pr) throw new Error(`${repo} has no done check of ${stageName(group)}`);
		const file = join(RESULTS, `${runId}-${resultStem(group)}-check.md`);
		writeFileSync(file, `${pr.body.replace(/\r\n/g, "\n").trimEnd()}\n`);
		console.log(`Wrote ${file} from ${pr.url}`);
		const warning = sheetWarning(KIT_ROOT, MAIN_CLONE);
		if (warning) console.log(warning);
		return;
	}
	const deps: Deps = { gh: realGh, judge: (items) => judgeNotes(items), log: STATE_LOG, expected: expectedItems, now: () => new Date() };
	for (const pr of await pendingChecks(org, realGh)) {
		try {
			console.log(`${pr.url}: ${await handleCheck(pr, deps)}`);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			appendLog(STATE_LOG, { at: new Date().toISOString(), repo: pr.repo, pr: pr.number, outcome: "error" });
			console.error(`${pr.url}: ${message}`);
			process.exitCode = 1;
		}
	}
}

if (process.argv[1] === import.meta.filename) await main();
