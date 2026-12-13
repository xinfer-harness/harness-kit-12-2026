import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { appendLog, lastProduction, readLog } from "./check-github.ts";
import type { JudgedItem } from "./check-judge.ts";
import { checkBody, type Marker, type Problem } from "./check-pr.ts";
import { type CheckPr, handleCheck, pendingChecks, SAM } from "./checks.ts";

const BUILD = `c9afd636${"1".repeat(32)}`;
const PROD = "a".repeat(40);
const REPO = "org/antigravity-ag-1";
const M: Marker = { agent: "antigravity", runId: "ag-1", group: 3, build: BUILD };
const ITEMS = ["One.", "Two.", "Three."];

/** The check's text after Sam's edits: ticks for the items in ticked, and the given notes. */
function answered(ticked: number[], notes: Record<number, string> = {}): string {
	return checkBody(M, ITEMS)
		.split("\n")
		.map((line, k, lines) => {
			const item = line.match(/^- \[ \] (\d+)\. /);
			if (item && ticked.includes(Number(item[1]))) return line.replace("- [ ]", "- [x]");
			const prev = lines[k - 1]?.match(/^- \[ \] (\d+)\. /);
			if (line === "  Note:" && prev && notes[Number(prev[1])]) return `  Note: ${notes[Number(prev[1])]}`;
			return line;
		})
		.join("\n");
}

type Issue = { title: string; body: string; state: "open" | "closed"; isPr: boolean; labels: string[]; comments: string[] };

/** An in-memory repository behind a stand-in for gh: production, issues, the check's labels, body and comments. */
type Open = { headRefName: string; baseRefName: string };
function world(
	o: { production?: string; compare?: string; issues?: Record<number, Partial<Issue>>; author?: string; editor?: string | null; failOnce?: (args: string[]) => boolean; open?: Open[] } = {},
) {
	const w = {
		production: o.production ?? PROD,
		compare: o.compare ?? "ahead",
		issues: new Map<number, Issue>(),
		next: 20,
		body: "",
		labels: new Set<string>(["sam-check"]),
		comments: [] as string[],
		deleted: [] as string[],
		patches: [] as string[][],
		calls: [] as string[][],
		failed: false,
	};
	for (const [n, i] of Object.entries(o.issues ?? {})) w.issues.set(Number(n), { title: `Issue ${n}`, body: "", state: "open", isPr: false, labels: [], comments: [], ...i });
	const ok = (stdout = "") => ({ code: 0, stdout, stderr: "" });
	const gh = async (args: string[]) => {
		w.calls.push(args);
		if (o.failOnce && !w.failed && o.failOnce(args)) {
			w.failed = true;
			return { code: 1, stdout: "", stderr: "gh: Server Error (HTTP 502)" };
		}
		const [a, b, c] = args;
		if (a === "pr" && b === "list") return ok(JSON.stringify(o.open ?? []));
		if (a === "api" && b === "graphql") return ok(JSON.stringify({ data: { repository: { pullRequest: { author: { login: o.author ?? "samswen" }, editor: o.editor ? { login: o.editor } : null } } } }));
		if (a === "api" && b === `repos/${REPO}/git/ref/heads/production`) return ok(`${w.production}\n`);
		if (a === "api" && b?.startsWith(`repos/${REPO}/compare/`)) return ok(`${w.compare}\n`);
		// gh 2.45 can't edit a pull request or an issue (it asks for Projects classic), so the kit uses the REST API.
		if ((a === "pr" || a === "issue") && b !== "create" && b !== "list")
			return { code: 1, stdout: "", stderr: "GraphQL: Projects (classic) is being deprecated (repository.pullRequest.projectCards)" };
		const read = b?.match(new RegExp(`^repos/${REPO}/issues/(\\d+)$`));
		if (a === "api" && read) {
			const i = w.issues.get(Number(read[1]));
			if (!i) return { code: 1, stdout: "", stderr: "gh: Not Found (HTTP 404)" };
			return ok(JSON.stringify({ number: Number(read[1]), title: i.title, body: i.body, state: i.state, ...(i.isPr ? { pull_request: {} } : {}) }));
		}
		const field = (name: string) => (args.find((x) => x.startsWith(`${name}=`)) as string | undefined)?.slice(name.length + 1);
		const fields = (name: string) => args.filter((x) => x.startsWith(`${name}=`)).map((x) => x.slice(name.length + 1));
		if (a === "api" && b === "-X") {
			const path = args[3];
			if (c === "PATCH" && path === `repos/${REPO}/git/refs/heads/production`) {
				w.patches.push(args);
				w.production = field("sha") as string;
				return ok();
			}
			if (c === "DELETE" && path.startsWith(`repos/${REPO}/git/refs/heads/`)) {
				w.deleted.push(path.replace(`repos/${REPO}/git/refs/heads/`, ""));
				return ok();
			}
			if (c === "PATCH" && path === `repos/${REPO}/pulls/3`) {
				w.body = field("body") as string;
				return ok();
			}
			if (c === "POST" && path === `repos/${REPO}/issues`) {
				const n = w.next++;
				w.issues.set(n, { title: field("title") as string, body: field("body") as string, state: "open", isPr: false, labels: fields("labels[]"), comments: [] });
				return ok(`${n}\n`);
			}
			const sub = path.match(new RegExp(`^repos/${REPO}/issues/(\\d+)(/comments|/labels(?:/(.+))?)?$`));
			if (sub) {
				const n = Number(sub[1]);
				if (c === "POST" && sub[2] === "/comments") {
					if (n === 3) w.comments.push(field("body") as string);
					else (w.issues.get(n) as Issue).comments.push(field("body") as string);
					return ok();
				}
				if (c === "POST" && sub[2] === "/labels" && n === 3) {
					for (const label of fields("labels[]")) w.labels.add(label);
					return ok();
				}
				if (c === "DELETE" && sub[3] && n === 3) {
					w.labels.delete(sub[3]);
					return ok();
				}
				if (c === "PATCH" && sub[2] === undefined) {
					(w.issues.get(n) as Issue).state = field("state") as "open" | "closed";
					return ok();
				}
			}
			return { code: 1, stdout: "", stderr: `unexpected ${args.join(" ")}` };
		}
		return ok();
	};
	return { w, gh };
}

function setup(body: string, over: Partial<CheckPr> = {}, o: Parameters<typeof world>[0] = {}, judged: Problem[] | Error = [], opened: string | null = BUILD) {
	const { w, gh } = world(o);
	w.body = body;
	const log = join(mkdtempSync(join(tmpdir(), "checks-")), "log");
	appendLog(log, { at: "t0", repo: REPO, outcome: "production-made", production: PROD });
	if (opened) appendLog(log, { at: "t0", repo: REPO, pr: 3, outcome: "opened", build: opened });
	const judgeCalls: JudgedItem[][] = [];
	const judge = async (items: JudgedItem[]) => {
		judgeCalls.push(items);
		if (judged instanceof Error) throw judged;
		return judged;
	};
	const pr: CheckPr = {
		repo: REPO,
		number: 3,
		url: `https://github.com/${REPO}/pull/3`,
		body,
		headSha: BUILD,
		headRef: "check/c9afd636",
		baseRef: "review/c9afd636",
		state: "MERGED",
		mergedAt: "2026-12-13T01:00:00Z",
		mergedBy: "samswen",
		labels: ["sam-check"],
		...over,
	};
	const deps = { gh, judge, log, expected: () => ITEMS.length, now: () => new Date("2026-12-13T01:05:00Z") };
	return { w, pr, deps, log, judgeCalls };
}

test("only Sam's merge counts", async () => {
	assert.deepEqual([...SAM], ["samswen", "xinferai"]);
	const s = setup(answered([1, 2, 3]), { mergedBy: "someone" });
	assert.equal(await handleCheck(s.pr, s.deps), "not-sam");
	assert.equal(s.w.production, PROD);
	assert.ok(s.w.labels.has("kit-done"));
	assert.equal(s.w.patches.length, 0);
	const x = setup(answered([1, 2, 3]), { mergedBy: "xinferai" });
	assert.equal(await handleCheck(x.pr, x.deps), "moved");
});

test("a missing reason is rejected without a model call", async () => {
	const s = setup(answered([1, 3]));
	assert.equal(await handleCheck(s.pr, s.deps), "rejected");
	assert.equal(s.w.comments.length, 1);
	assert.match(s.w.comments[0], /item 2/i);
	assert.ok(s.w.labels.has("kit-rejected"));
	assert.ok(!s.w.labels.has("kit-done"));
	assert.equal(s.judgeCalls.length, 0);
	assert.equal(s.w.issues.size, 0);
	assert.equal(s.w.production, PROD);
});

test("an unclear reason is rejected by the judge", async () => {
	const s = setup(answered([1, 3], { 2: "broken" }), {}, {}, [{ item: 2, what: "say what you saw" }]);
	assert.equal(await handleCheck(s.pr, s.deps), "rejected");
	assert.match(s.w.comments[0], /say what you saw/);
	assert.equal(s.w.issues.size, 0);
});

test("an unchanged rejected text costs no call", async () => {
	const body = answered([1, 3], { 2: "broken" });
	const s = setup(body, {}, {}, [{ item: 2, what: "say what you saw" }]);
	assert.equal(await handleCheck(s.pr, s.deps), "rejected");
	assert.equal(await handleCheck({ ...s.pr, labels: ["sam-check", "kit-rejected"] }, s.deps), "unchanged");
	assert.equal(s.judgeCalls.length, 1);
	assert.equal(s.w.comments.length, 1);
	const edited = answered([1, 3], { 2: "On my phone, the other two never heard me." });
	await handleCheck({ ...s.pr, body: edited, labels: ["sam-check", "kit-rejected"] }, s.deps);
	assert.equal(s.judgeCalls.length, 2);
});

test("a failed judge leaves it", async () => {
	const s = setup(answered([1, 3], { 2: "broken" }), {}, {}, new Error("down"));
	assert.equal(await handleCheck(s.pr, s.deps), "judge-failed");
	assert.equal(s.w.comments.length, 0);
	assert.deepEqual([...s.w.labels], ["sam-check"]);
	assert.equal(readLog(s.log).at(-1)?.outcome, "judge-failed");
});

test("all ticked moves production forward", async () => {
	const s = setup(answered([1, 2, 3]));
	assert.equal(await handleCheck(s.pr, s.deps), "moved");
	assert.equal(s.w.patches.length, 1);
	assert.ok(s.w.patches[0].includes(`repos/${REPO}/git/refs/heads/production`));
	assert.ok(s.w.patches[0].includes("force=false"));
	assert.equal(s.w.production, BUILD);
	const last = readLog(s.log).at(-1);
	assert.equal(last?.outcome, "moved");
	assert.equal(last?.production, BUILD);
	assert.ok(s.w.labels.has("kit-done"));
	assert.deepEqual(s.w.deleted.sort(), ["check/c9afd636", "review/c9afd636"]);
	assert.match(s.w.comments[0], /c9afd636/);
});

test("production moved by someone else is refused", async () => {
	const s = setup(answered([1, 2, 3]), {}, { production: "e".repeat(40) });
	assert.equal(await handleCheck(s.pr, s.deps), "refused");
	assert.equal(s.w.patches.length, 0);
	assert.match(s.w.comments[0], /production/);
});

test("an edited hidden line is refused", async () => {
	const s = setup(answered([1, 2, 3]), { headSha: "f".repeat(40) });
	assert.equal(await handleCheck(s.pr, s.deps), "refused");
	assert.equal(s.w.patches.length, 0);
});

test("an older build is already in", async () => {
	const s = setup(answered([1, 2, 3]), {}, { compare: "behind" });
	assert.equal(await handleCheck(s.pr, s.deps), "already-in");
	assert.equal(s.w.patches.length, 0);
	assert.ok(s.w.labels.has("kit-done"));
});

test("unticked items open issues and link them", async () => {
	const s = setup(answered([1], { 2: "Room volume at 0 still played sound on my laptop.", 3: "On 5G the other two never heard me." }));
	assert.equal(await handleCheck(s.pr, s.deps), "issues");
	assert.equal(s.w.issues.size, 2);
	const [n2, n3] = [...s.w.issues.keys()];
	for (const i of s.w.issues.values()) assert.deepEqual(i.labels, ["sam-check", "stage-3"]);
	assert.match((s.w.issues.get(n2) as Issue).title, /^ag-1 group 3 item 2: /);
	assert.match((s.w.issues.get(n2) as Issue).body, /Room volume at 0/);
	assert.match((s.w.issues.get(n2) as Issue).body, /pull\/3/);
	assert.match(s.w.body, new RegExp(`laptop\\. \\(see #${n2}\\)`));
	assert.match(s.w.body, new RegExp(`heard me\\. \\(see #${n3}\\)`));
	assert.equal(s.w.production, PROD);
	assert.ok(s.w.labels.has("kit-done"));
	assert.equal(s.judgeCalls.length, 1);
});

test("a see #N comments and reopens", async () => {
	const s = setup(answered([1, 3], { 2: "see #7" }), {}, { issues: { 7: { state: "closed", title: "Voice drops on 5G", body: "On 5G the others never heard me." } } });
	assert.equal(await handleCheck(s.pr, s.deps), "issues");
	assert.equal(s.w.issues.size, 1);
	const seven = s.w.issues.get(7) as Issue;
	assert.equal(seven.state, "open");
	assert.equal(seven.comments.length, 1);
	assert.match(seven.comments[0], /c9afd636/);
});

test("see #N on a pull request is rejected", async () => {
	const s = setup(answered([1, 3], { 2: "see #7" }), {}, { issues: { 7: { isPr: true } } });
	assert.equal(await handleCheck(s.pr, s.deps), "rejected");
	assert.match(s.w.comments[0], /#7/);
	assert.equal(s.judgeCalls.length, 0);
});

test("see #N's issue goes to the judge", async () => {
	const s = setup(answered([1, 3], { 2: "see #7" }), {}, { issues: { 7: { title: "Voice drops on 5G" } } });
	await handleCheck(s.pr, s.deps);
	const two = s.judgeCalls[0].find((i) => i.n === 2);
	assert.equal(two?.issue?.title, "Voice drops on 5G");
	assert.equal(two?.issue?.number, 7);
});

test("a repeat after a failure opens no second issue", async () => {
	const s = setup(answered([1], { 2: "Room volume at 0 still played sound. (see #5)", 3: "On 5G the other two never heard me." }), {}, { issues: { 5: { title: "Room volume", body: "x" } } });
	assert.equal(await handleCheck(s.pr, s.deps), "issues");
	assert.equal(s.w.issues.size, 2, "only item 3 got a new issue");
	assert.equal((s.w.issues.get(5) as Issue).comments.length, 1);
});

test("a closed check has its branches deleted", async () => {
	const s = setup(answered([]), { state: "CLOSED", mergedAt: null, mergedBy: null });
	assert.equal(await handleCheck(s.pr, s.deps), "closed");
	assert.deepEqual(s.w.deleted.sort(), ["check/c9afd636", "review/c9afd636"]);
	assert.ok(s.w.labels.has("kit-done"));
	assert.equal(s.w.comments.length, 0);
});

test("merged checks are handled in merge order", async () => {
	const pr = (number: number, state: string, mergedAt: string | null, labels: string[]) => ({
		number,
		url: `u${number}`,
		body: "",
		headRefOid: BUILD,
		headRefName: "check/x",
		baseRefName: "review/x",
		state,
		mergedAt,
		mergedBy: mergedAt ? { login: "samswen" } : null,
		labels: labels.map((name) => ({ name })),
	});
	const gh = async (args: string[]) => {
		if (args[0] === "repo" && args[1] === "list") return { code: 0, stdout: "antigravity-ag-1\n", stderr: "" };
		if (args[0] === "pr" && args[1] === "list")
			return {
				code: 0,
				stdout: JSON.stringify([
					pr(5, "MERGED", "2026-12-13T02:00:00Z", ["sam-check"]),
					pr(4, "MERGED", "2026-12-13T01:00:00Z", ["sam-check"]),
					pr(6, "MERGED", "2026-12-13T00:30:00Z", ["sam-check", "kit-done"]),
					pr(7, "OPEN", null, ["sam-check"]),
					pr(8, "CLOSED", null, ["sam-check"]),
				]),
				stderr: "",
			};
		return { code: 1, stdout: "", stderr: "unexpected" };
	};
	const pending = await pendingChecks("org", gh);
	assert.deepEqual(pending.map((p) => p.number), [8, 4, 5]);
	assert.equal(pending[1].repo, REPO);
	assert.equal(pending[1].mergedBy, "samswen");
	assert.equal(pending[1].headRef, "check/x");
});

test("--save takes the last done check of the stage", async () => {
	const { latestDone } = await import("./checks.ts");
	const pr = (number: number, mergedAt: string, group: string, labels = ["sam-check", "kit-done"]): CheckPr => ({
		repo: REPO,
		number,
		url: `u${number}`,
		body: checkBody({ ...M, group: group === "3" ? 3 : "request" }, ITEMS),
		headSha: BUILD,
		headRef: "check/c9afd636",
		baseRef: "review/c9afd636",
		state: "MERGED",
		mergedAt,
		mergedBy: "samswen",
		labels,
	});
	const prs = [pr(4, "2026-12-13T01:00:00Z", "3"), pr(6, "2026-12-13T03:00:00Z", "3", ["sam-check", "kit-rejected"]), pr(5, "2026-12-13T02:00:00Z", "3"), pr(7, "2026-12-13T04:00:00Z", "request")];
	assert.equal(latestDone(prs, 3)?.number, 5);
	assert.equal(latestDone(prs, "request")?.number, 7);
	assert.equal(latestDone(prs, 1), null);
});

test("a text last edited by someone else is rejected, and Sam's own edit clears it", async () => {
	const s = setup(answered([1, 2, 3]), {}, { editor: "mallory" });
	assert.equal(await handleCheck(s.pr, s.deps), "rejected");
	assert.match(s.w.comments[0], /mallory/);
	assert.equal(s.judgeCalls.length, 0);
	assert.equal(s.w.patches.length, 0);
	const t = setup(answered([1, 2, 3]), {}, { editor: "xinferai" });
	assert.equal(await handleCheck(t.pr, t.deps), "moved");
});

test("a check the kit didn't open, or for another build or run, is refused", async () => {
	const other = setup(answered([1, 2, 3]), {}, {}, [], "f".repeat(40));
	assert.equal(await handleCheck(other.pr, other.deps), "refused");
	assert.equal(other.w.patches.length, 0);
	const wrongRun = setup(answered([1, 2, 3]).replace("run=ag-1", "run=ag-2"));
	assert.equal(await handleCheck(wrongRun.pr, wrongRun.deps), "refused");
	assert.equal(wrongRun.w.patches.length, 0);
	const notKit = setup(answered([1, 2, 3]), {}, { author: "mallory" });
	assert.equal(await handleCheck(notKit.pr, notKit.deps), "refused");
	assert.equal(notKit.w.patches.length, 0);
});

test("a check with no record in the log waits, and says so once", async () => {
	const s = setup(answered([1, 2, 3]), {}, {}, [], null);
	assert.equal(await handleCheck(s.pr, s.deps), "no-record");
	assert.equal(s.w.comments.length, 1);
	assert.match(s.w.comments[0], /no record/);
	assert.ok(!s.w.labels.has("kit-done"));
	assert.equal(s.w.deleted.length, 0);
	assert.equal(s.judgeCalls.length, 0);
	assert.equal(await handleCheck(s.pr, s.deps), "no-record");
	assert.equal(s.w.comments.length, 1, "said once");
	assert.equal(s.w.patches.length, 0);
});

test("a failure after production moved is finished on the next run", async () => {
	const s = setup(answered([1, 2, 3]), {}, { failOnce: (a) => a[2] === "POST" && a[3] === `repos/${REPO}/issues/3/comments` });
	await assert.rejects(handleCheck(s.pr, s.deps));
	assert.equal(s.w.production, BUILD);
	assert.equal(lastProduction(readLog(s.log), REPO), BUILD, "the move is logged at once");
	assert.ok(!s.w.labels.has("kit-done"));
	assert.equal(await handleCheck(s.pr, s.deps), "moved");
	assert.equal(s.w.patches.length, 1, "production moved once");
	assert.ok(s.w.labels.has("kit-done"));
	assert.deepEqual(s.w.deleted.sort(), ["check/c9afd636", "review/c9afd636"]);
	// A failed branch delete leaves the check to be finished, not labelled done.
	const t = setup(answered([1, 2, 3]), {}, { failOnce: (a) => a[2] === "DELETE" });
	await assert.rejects(handleCheck(t.pr, t.deps));
	assert.ok(!t.w.labels.has("kit-done"));
	assert.equal(await handleCheck(t.pr, t.deps), "moved");
	assert.ok(t.w.labels.has("kit-done"));
});

test("a closed check leaves the branches an open check uses", async () => {
	const s = setup(answered([]), { state: "CLOSED", mergedAt: null, mergedBy: null }, { open: [{ headRefName: "check/c9afd636", baseRefName: "review/c9afd636" }] });
	assert.equal(await handleCheck(s.pr, s.deps), "closed");
	assert.deepEqual(s.w.deleted, []);
	assert.ok(s.w.labels.has("kit-done"));
});

test("a check opened before its checklist changed keeps its own count", async () => {
	const s = setup(answered([1, 2, 3]), {}, {}, [], null);
	appendLog(s.log, { at: "t0", repo: REPO, pr: 3, outcome: "opened", build: BUILD, items: 3 });
	s.deps.expected = () => 4;
	assert.equal(await handleCheck(s.pr, s.deps), "moved");
});
