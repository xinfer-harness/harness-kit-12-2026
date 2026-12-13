// The whole check cycle on GitHub (task #175, plan task 6), on a scratch repository of the trial's organization,
// kit-check-selftest, made once and reused: openCheck opens a check, Sam's gh login ticks it and merges it, and
// handleCheck handles it with the real gh. A judge that accepts every note stands in for the model. Run it with
// pnpm test-live, or node --test kit/checks.live.ts. It needs HARNESS_GITHUB_ORG in
// .env and Sam's gh login, and it leaves the scratch repository with its production branch and closed issues.
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { openCheck, readLog } from "./check-github.ts";
import type { Marker } from "./check-pr.ts";
import { handleCheck, pendingChecks } from "./checks.ts";
import { ensureRunRepo, realGh } from "./github-mirror.ts";
import { ENV_FILE, readHarnessEnv } from "./harness-env.ts";

const org = readHarnessEnv(ENV_FILE, ["HARNESS_GITHUB_ORG"]).HARNESS_GITHUB_ORG;
const NAME = "kit-check-selftest";
const REPO = `${org}/${NAME}`;
const ITEMS = ["The page opens.", "Start leads to the table."];

async function gh(args: string[]): Promise<string> {
	const r = await realGh(args);
	if (r.code !== 0) throw new Error(`gh ${args.slice(0, 3).join(" ")} failed: ${(r.stderr || r.stdout).trim().slice(-300)}`);
	return r.stdout.trim();
}

/** A new commit on main, made through the contents API, and its sha. */
async function commit(label: string): Promise<string> {
	const path = `notes/${Date.now()}-${label}.txt`;
	// The commit comes from the reply: reading main right after can still give the old head.
	return gh(["api", "-X", "PUT", `repos/${REPO}/contents/${path}`, "-f", `message=Self-test ${label}`, "-f", `content=${Buffer.from(`${label}\n`).toString("base64")}`, "--jq", ".commit.sha"]);
}

async function branches(): Promise<string[]> {
	return (await gh(["api", "--paginate", `repos/${REPO}/branches?per_page=100`, "--jq", ".[].name"])).split("\n").filter(Boolean);
}

/** Ticks the given items and writes notes, as Sam would on GitHub, then merges. */
async function answerAndMerge(number: number, ticked: number[], notes: Record<number, string>): Promise<void> {
	const body = await gh(["pr", "view", String(number), "--repo", REPO, "--json", "body", "--jq", ".body"]);
	const lines = body.split("\n");
	const edited = lines.map((line, k) => {
		const item = line.match(/^- \[ \] (\d+)\. /);
		if (item && ticked.includes(Number(item[1]))) return line.replace("- [ ]", "- [x]");
		const prev = lines[k - 1]?.match(/^- \[[ x]\] (\d+)\. /);
		if (line === "  Note:" && prev && notes[Number(prev[1])]) return `  Note: ${notes[Number(prev[1])]}`;
		return line;
	});
	// gh 2.45's pr edit fails on GitHub's retired Projects classic, so the self-test edits and merges through REST.
	await gh(["api", "-X", "PATCH", `repos/${REPO}/pulls/${number}`, "-f", `body=${edited.join("\n")}`]);
	await gh(["api", "-X", "PUT", `repos/${REPO}/pulls/${number}/merge`, "-f", "merge_method=merge"]);
}

async function pending(number: number) {
	for (let tries = 0; tries < 10; tries++) {
		const found = (await pendingChecks(org, realGh)).find((p) => p.repo === REPO && p.number === number);
		if (found) return found;
		await new Promise((done) => setTimeout(done, 3000));
	}
	throw new Error(`#${number} never showed as pending`);
}

test("a check cycle on GitHub: all ticked moves production, an unticked item opens an issue", { timeout: 10 * 60_000 }, async () => {
	await ensureRunRepo(org, NAME);
	const has = await realGh(["api", `repos/${REPO}/commits/main`, "--jq", ".sha"]);
	if (has.code !== 0) await commit("first");
	// Start clean: production and the kit's branches are made again from scratch.
	for (const branch of await branches()) if (branch === "production" || /^(check|review)\//.test(branch)) await gh(["api", "-X", "DELETE", `repos/${REPO}/git/refs/heads/${branch}`]);
	const log = join(mkdtempSync(join(tmpdir(), "checks-live-")), "log");
	const deps = { gh: realGh, judge: async () => [], log, expected: () => ITEMS.length, now: () => new Date() };

	const build1 = await commit("build-1");
	const m1: Marker = { agent: "kit", runId: "check-selftest", group: 1, build: build1 };
	const o1 = await openCheck({ org, marker: m1, items: ITEMS, log });
	assert.ok("number" in o1 && o1.made, JSON.stringify(o1));
	const actions = await gh(["api", `repos/${REPO}/actions/permissions`, "--jq", ".enabled"]);
	assert.equal(actions, "false");
	await answerAndMerge(o1.number, [1, 2], {});
	assert.equal(await handleCheck(await pending(o1.number), deps), "moved");
	assert.equal(await gh(["api", `repos/${REPO}/git/ref/heads/production`, "--jq", ".object.sha"]), build1);
	const left = await branches();
	assert.ok(!left.includes(`check/${build1.slice(0, 8)}`) && !left.includes(`review/${build1.slice(0, 8)}`), left.join(","));

	const build2 = await commit("build-2");
	const m2: Marker = { ...m1, build: build2 };
	const o2 = await openCheck({ org, marker: m2, items: ITEMS, log });
	assert.ok("number" in o2 && o2.made, JSON.stringify(o2));
	await answerAndMerge(o2.number, [1], { 2: "I pressed Start and nothing happened; I expected the table page." });
	assert.equal(await handleCheck(await pending(o2.number), deps), "issues");
	assert.equal(await gh(["api", `repos/${REPO}/git/ref/heads/production`, "--jq", ".object.sha"]), build1, "production stays");
	const body = await gh(["pr", "view", String(o2.number), "--repo", REPO, "--json", "body", "--jq", ".body"]);
	const see = body.match(/\(see #(\d+)\)/);
	assert.ok(see, "the note links its issue");
	const issue = JSON.parse(await gh(["api", `repos/${REPO}/issues/${(see as RegExpMatchArray)[1]}`])) as { state: string; labels: { name: string }[]; body: string };
	assert.equal(issue.state, "open");
	assert.deepEqual(issue.labels.map((l) => l.name).sort(), ["sam-check", "stage-1"]);
	assert.match(issue.body, /nothing happened/);
	const labels = await gh(["pr", "view", String(o2.number), "--repo", REPO, "--json", "labels", "--jq", "[.labels[].name] | join(\",\")"]);
	assert.ok(labels.includes("kit-done"), labels);
	assert.deepEqual(readLog(log).map((e) => e.outcome), ["production-made", "opened", "production-moved", "moved", "opened", "issues"]);

	await gh(["api", "-X", "PATCH", `repos/${REPO}/issues/${(see as RegExpMatchArray)[1]}`, "-f", "state=closed"]);
});
