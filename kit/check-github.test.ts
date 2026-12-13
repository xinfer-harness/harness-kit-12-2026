import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { appendLog, commentServe, lastProduction, openCheck, readLog } from "./check-github.ts";
import type { Marker } from "./check-pr.ts";

const BUILD = `c9afd636${"1".repeat(32)}`;
const ROOT = "a".repeat(40);
const REPO = "org/antigravity-ag-1";
const M: Marker = { agent: "antigravity", runId: "ag-1", group: 3, build: BUILD };
const ITEMS = ["One.", "Two."];

type Answer = { code: number; stdout: string; stderr: string };
const ok = (stdout = ""): Answer => ({ code: 0, stdout, stderr: "" });
const fail = (stderr: string): Answer => ({ code: 1, stdout: "", stderr });

/** A stand-in for gh: the first rule whose prefix matches the call answers; anything else succeeds with no output. */
function fakeGh(rules: [string[], Answer][]) {
	const calls: string[][] = [];
	const gh = async (args: string[]) => {
		calls.push(args);
		for (const [prefix, answer] of rules) if (prefix.every((part, k) => args[k] === part)) return answer;
		return ok();
	};
	return { gh, calls };
}

const has = (calls: string[][], ...prefix: string[]) => calls.some((c) => prefix.every((part, k) => c[k] === part));
const tempLog = () => join(mkdtempSync(join(tmpdir(), "checks-log-")), "log");
/** A log where the kit made production at ROOT earlier. */
const madeLog = (production = ROOT) => {
	const log = tempLog();
	appendLog(log, { at: "t0", repo: REPO, outcome: "production-made", production });
	return log;
};

/** Rules for a repository that has the build, no workflow file, no open check and no production branch yet. */
const firstCheck: [string[], Answer][] = [
	[["api", `repos/${REPO}/contents/.github/workflows?ref=${BUILD}`], fail("gh: Not Found (HTTP 404)")],
	[["pr", "list"], ok("[]")],
	[["api", `repos/${REPO}/git/ref/heads/production`], fail("gh: Not Found (HTTP 404)")],
	[["api", "--paginate", `repos/${REPO}/commits?sha=${BUILD}&per_page=100`], ok(`${BUILD}\n${"b".repeat(40)}\n${ROOT}\n`)],
	[["api", `repos/${REPO}/compare/${ROOT}...${BUILD}`], ok("ahead\n")],
	[["pr", "create"], ok("https://github.com/org/antigravity-ag-1/pull/3\n")],
];

test("no repository, no change", async () => {
	const f = fakeGh([[["repo", "view"], fail("Could not resolve to a Repository")]]);
	assert.deepEqual(await openCheck({ org: "org", marker: M, items: ITEMS, gh: f.gh, log: tempLog() }), { skipped: `no repository ${REPO}` });
	assert.equal(f.calls.length, 1);
});

test("a build GitHub doesn't have, no change", async () => {
	const f = fakeGh([[["api", `repos/${REPO}/commits/${BUILD}`], fail("gh: No commit found for SHA (HTTP 422)")]]);
	const r = await openCheck({ org: "org", marker: M, items: ITEMS, gh: f.gh, log: tempLog() });
	assert.ok("skipped" in r && r.skipped.includes("c9afd636"), JSON.stringify(r));
	assert.equal(f.calls.length, 2);
});

test("a workflow file stops it", async () => {
	const f = fakeGh([[["api", `repos/${REPO}/contents/.github/workflows?ref=${BUILD}`], ok('[{"name":"ci.yml"}]')], ...firstCheck]);
	const r = await openCheck({ org: "org", marker: M, items: ITEMS, gh: f.gh, log: tempLog() });
	assert.ok("skipped" in r && r.skipped.includes(".github/workflows"), JSON.stringify(r));
	for (const prefix of [["repo", "edit"], ["label"], ["pr", "create"], ["api", "-X", "POST"]]) assert.ok(!has(f.calls, ...prefix), prefix.join(" "));
});

test("a failed look for workflow files stops it too", async () => {
	const f = fakeGh([[["api", `repos/${REPO}/contents/.github/workflows?ref=${BUILD}`], fail("gh: Server Error (HTTP 502)")], ...firstCheck]);
	const r = await openCheck({ org: "org", marker: M, items: ITEMS, gh: f.gh, log: tempLog() });
	assert.ok("skipped" in r && r.skipped.includes(".github/workflows"), JSON.stringify(r));
	assert.ok(!has(f.calls, "pr", "create"));
});

test("an open check is reused", async () => {
	const f = fakeGh([[["pr", "list"], ok('[{"number":7,"url":"https://github.com/org/antigravity-ag-1/pull/7"}]')], ...firstCheck]);
	const reuseLog = tempLog();
	appendLog(reuseLog, { at: "t0", repo: REPO, pr: 7, outcome: "opened", build: BUILD, items: 5 });
	assert.deepEqual(await openCheck({ org: "org", marker: M, items: ITEMS, gh: f.gh, log: reuseLog }), {
		url: "https://github.com/org/antigravity-ag-1/pull/7",
		number: 7,
		made: false,
	});
	assert.ok(!has(f.calls, "pr", "create"));
	// A restarted serve comments on the reused check, which fires an event: Actions goes off first here too, and the
	// check branch is put back at the build if something moved it.
	const off = f.calls.findIndex((c) => c.join(" ") === `api -X PUT repos/${REPO}/actions/permissions -F enabled=false`);
	const list0 = f.calls.findIndex((c) => c[0] === "pr" && c[1] === "list");
	assert.ok(off >= 0 && off < list0, "Actions off before the reuse");
	assert.ok(f.calls.some((c) => c[2] === "POST" && c.includes("ref=refs/heads/check/c9afd636") && c.includes(`sha=${BUILD}`)), "check branch checked");
	const list = f.calls.find((c) => c[0] === "pr" && c[1] === "list") as string[];
	for (const part of ["--repo", REPO, "--head", "check/c9afd636", "--state", "open"]) assert.ok(list.includes(part), part);
	assert.equal(readLog(reuseLog).at(-1)?.items, 5, "a reused check keeps the count it was opened with");
});

test("a first check makes production at the first commit", async () => {
	const f = fakeGh(firstCheck);
	const log = tempLog();
	assert.deepEqual(await openCheck({ org: "org", marker: M, items: ITEMS, preface: "Use three devices.", gh: f.gh, log }), {
		url: "https://github.com/org/antigravity-ag-1/pull/3",
		number: 3,
		made: true,
	});
	assert.ok(has(f.calls, "repo", "edit", REPO, "--enable-issues"));
	for (const label of ["sam-check", "kit-done", "kit-rejected"]) assert.ok(has(f.calls, "label", "create", label, "--repo", REPO, "--force"), label);
	const posts = f.calls.filter((c) => c[1] === "-X" && c[2] === "POST").map((c) => [c[3], c[5], c[7]]);
	assert.deepEqual(posts, [
		[`repos/${REPO}/git/refs`, "ref=refs/heads/production", `sha=${ROOT}`],
		[`repos/${REPO}/git/refs`, "ref=refs/heads/check/c9afd636", `sha=${BUILD}`],
		[`repos/${REPO}/git/refs`, "ref=refs/heads/review/c9afd636", `sha=${ROOT}`],
	]);
	const create = f.calls.find((c) => c[0] === "pr" && c[1] === "create") as string[];
	const arg = (name: string) => create[create.indexOf(name) + 1];
	assert.equal(arg("--repo"), REPO);
	assert.equal(arg("--head"), "check/c9afd636");
	assert.equal(arg("--base"), "review/c9afd636");
	assert.equal(arg("--title"), "ag-1 group 3: Sam's check of c9afd636");
	assert.equal(arg("--label"), "sam-check");
	assert.ok(arg("--body").includes("- [ ] 2. Two."));
	assert.ok(arg("--body").includes("Use three devices."));
	const entries = readLog(log);
	assert.deepEqual(entries.map((e) => [e.outcome, e.pr ?? null, e.production ?? null, e.build ?? null]), [
		["production-made", null, ROOT, null],
		["opened", 3, null, BUILD],
	]);
	assert.equal(entries[1].items, 2);
	assert.equal(lastProduction(entries, REPO), ROOT);
});

test("production the kit made is used as it is", async () => {
	const prod = "c".repeat(40);
	const f = fakeGh([
		[["api", `repos/${REPO}/git/ref/heads/production`], ok(`${prod}\n`)],
		[["api", `repos/${REPO}/compare/${prod}...${BUILD}`], ok("ahead\n")],
		...firstCheck,
	]);
	const log = madeLog(prod);
	await openCheck({ org: "org", marker: M, items: ITEMS, gh: f.gh, log });
	const posts = f.calls.filter((c) => c[1] === "-X" && c[2] === "POST").map((c) => c[5]);
	assert.deepEqual(posts, ["ref=refs/heads/check/c9afd636", "ref=refs/heads/review/c9afd636"]);
	assert.deepEqual(readLog(log).map((e) => e.outcome), ["production-made", "opened"]);
});

test("production the kit has no record of gives the sheet", async () => {
	const f = fakeGh([
		[["api", `repos/${REPO}/git/ref/heads/production`], ok(`${"c".repeat(40)}\n`)],
		[["api", `repos/${REPO}/compare/${"c".repeat(40)}...${BUILD}`], ok("ahead\n")],
		...firstCheck,
	]);
	const r = await openCheck({ org: "org", marker: M, items: ITEMS, gh: f.gh, log: tempLog() });
	assert.ok("skipped" in r && r.skipped.includes("production"), JSON.stringify(r));
	assert.ok(!f.calls.some((c) => c[2] === "POST" || c[2] === "PATCH"));
	assert.ok(!has(f.calls, "pr", "create"));
});

test("production that appears while the kit makes it isn't moved", async () => {
	const f = fakeGh([[["api", "-X", "POST", `repos/${REPO}/git/refs`, "-f", "ref=refs/heads/production"], fail("gh: Reference already exists (HTTP 422)")], ...firstCheck]);
	const r = await openCheck({ org: "org", marker: M, items: ITEMS, gh: f.gh, log: tempLog() });
	assert.ok("skipped" in r && r.skipped.includes("production"), JSON.stringify(r));
	assert.ok(!f.calls.some((c) => c[2] === "PATCH"));
	assert.ok(!has(f.calls, "pr", "create"));
});

test("a build already in production, or off its line, opens no check", async () => {
	for (const status of ["identical", "behind", "diverged"]) {
		const f = fakeGh([[["api", `repos/${REPO}/compare/${ROOT}...${BUILD}`], ok(`${status}\n`)], ...firstCheck]);
		const r = await openCheck({ org: "org", marker: M, items: ITEMS, gh: f.gh, log: tempLog() });
		assert.ok("skipped" in r, status);
		assert.ok(!has(f.calls, "pr", "create"), status);
	}
});

test("branches left from an earlier try are reused", async () => {
	const f = fakeGh([
		[["api", "-X", "POST", `repos/${REPO}/git/refs`], fail("gh: Reference already exists (HTTP 422)")],
		[["api", `repos/${REPO}/git/ref/heads/production`], ok(`${ROOT}\n`)],
		[["api", `repos/${REPO}/git/ref/heads/check/c9afd636`], ok(`${BUILD}\n`)],
		[["api", `repos/${REPO}/git/ref/heads/review/c9afd636`], ok(`${ROOT}\n`)],
		...firstCheck,
	]);
	const r = await openCheck({ org: "org", marker: M, items: ITEMS, gh: f.gh, log: madeLog() });
	assert.equal("number" in r && r.number, 3);
	assert.ok(!f.calls.some((c) => c[2] === "PATCH"), "branches at the right commits are left alone");
});

test("GitHub Actions is turned off before anything changes, and a failure stops the check", async () => {
	const f = fakeGh(firstCheck);
	await openCheck({ org: "org", marker: M, items: ITEMS, gh: f.gh, log: tempLog() });
	const off = f.calls.findIndex((c) => c.join(" ") === `api -X PUT repos/${REPO}/actions/permissions -F enabled=false`);
	const firstChange = f.calls.findIndex((c) => (c[0] === "repo" && c[1] === "edit") || c[0] === "label" || (c[1] === "-X" && c[2] !== "PUT") || (c[0] === "pr" && c[1] === "create"));
	assert.ok(off >= 0, "Actions turned off");
	assert.ok(off < firstChange, "before the first change");
	const g = fakeGh([[["api", "-X", "PUT", `repos/${REPO}/actions/permissions`], fail("gh: Must have admin rights (HTTP 403)")], ...firstCheck]);
	await assert.rejects(openCheck({ org: "org", marker: M, items: ITEMS, gh: g.gh, log: tempLog() }), /GitHub Actions/);
	assert.ok(!has(g.calls, "repo", "edit"));
	assert.ok(!has(g.calls, "pr", "create"));
});

test("a branch left pointing elsewhere is moved back to the right commit", async () => {
	const elsewhere = "d".repeat(40);
	const f = fakeGh([
		[["api", "-X", "POST", `repos/${REPO}/git/refs`], fail("gh: Reference already exists (HTTP 422)")],
		[["api", `repos/${REPO}/git/ref/heads/production`], ok(`${ROOT}\n`)],
		[["api", `repos/${REPO}/git/ref/heads/check/c9afd636`], ok(`${elsewhere}\n`)],
		[["api", `repos/${REPO}/git/ref/heads/review/c9afd636`], ok(`${ROOT}\n`)],
		...firstCheck,
	]);
	await openCheck({ org: "org", marker: M, items: ITEMS, gh: f.gh, log: madeLog() });
	const patches = f.calls.filter((c) => c[1] === "-X" && c[2] === "PATCH");
	assert.deepEqual(
		patches.map((c) => [c[3], c[5], c[7]]),
		[[`repos/${REPO}/git/refs/heads/check/c9afd636`, `sha=${BUILD}`, "force=true"]],
	);
});

test("commentServe posts the lines", async () => {
	const f = fakeGh([]);
	await commentServe({ org: "org", marker: M, number: 3, lines: ["Address: https://example.test", "North: a@example.com"], gh: f.gh });
	assert.equal(f.calls.length, 1);
	const [c] = f.calls;
	assert.deepEqual(c.slice(0, 4), ["api", "-X", "POST", `repos/${REPO}/issues/3/comments`]);
	assert.ok(c.includes("body=Address: https://example.test\nNorth: a@example.com"));
});

test("the log keeps entries in order", () => {
	const log = tempLog();
	assert.deepEqual(readLog(log), []);
	appendLog(log, { at: "t1", repo: REPO, outcome: "production-made", production: ROOT });
	appendLog(log, { at: "t2", repo: "org/other", outcome: "moved", production: "d".repeat(40) });
	appendLog(log, { at: "t3", repo: REPO, pr: 3, outcome: "moved", production: BUILD });
	appendLog(log, { at: "t4", repo: REPO, pr: 4, outcome: "rejected", hash: "h" });
	assert.equal(lastProduction(readLog(log), REPO), BUILD);
	assert.equal(lastProduction(readLog(log), "org/none"), null);
});
