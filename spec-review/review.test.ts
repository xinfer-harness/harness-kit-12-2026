import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { buildPrompt, type Call, checkQuotes, type Finding, gitReader, review, reviewPaths } from "./review.ts";

/** A throwaway git repository with the trial's folder; never the real one. */
function tempRepo(): { repo: string; git: (...args: string[]) => string; write: (path: string, text: string) => void; done: () => void } {
	const repo = mkdtempSync(join(tmpdir(), "spec-review-"));
	const git = (...args: string[]) =>
		execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { encoding: "utf8" }).trim();
	const write = (path: string, text: string) => {
		mkdirSync(dirname(join(repo, path)), { recursive: true });
		writeFileSync(join(repo, path), text);
	};
	git("init", "-q", "-b", "main");
	return { repo, git, write, done: () => rmSync(repo, { recursive: true, force: true }) };
}

test("reviewPaths sorts rules, tests, helpers and sheets", () => {
	const at = (p: string) => `${p}`;
	const given = [
		"product/docs/spec.md",
		"request/request.md",
		"goals/group-1.md",
		"hidden/ux.hidden.ts",
		"hidden/card-name.ts",
		"hidden/cards.test.ts",
		"hidden/card-name.live.ts",
		"hidden/run-hidden.ts",
		"hidden/kit-control.ts",
		"hidden/fixtures/a.ts",
		"checklists/group-1.md",
		"kit/run.ts",
		"product/docs/old/x.md",
	].map(at);
	assert.deepEqual(reviewPaths([...given, "docs/research/README.md"]), {
		rules: ["goals/group-1.md", "product/docs/spec.md", "request/request.md"].map(at),
		tests: [at("hidden/ux.hidden.ts")],
		helpers: [at("hidden/card-name.ts")],
		sheets: [at("checklists/group-1.md")],
	});
});

test("gitReader at a commit lists only what exists", () => {
	const t = tempRepo();
	try {
		t.write(`product/docs/spec.md`, "R1 the first rule\n");
		t.write(`hidden/a.hidden.ts`, 'test("a", () => {});\n');
		t.write(`kit/run.ts`, "not read\n");
		t.git("add", "-A");
		t.git("commit", "-q", "-m", "one");
		const first = t.git("rev-parse", "HEAD");
		t.write(`product/docs/spec.md`, "R1 the first rule, changed\n");
		t.git("commit", "-q", "-am", "two");
		const second = t.git("rev-parse", "HEAD");

		const files = gitReader(t.repo, first).files();
		assert.deepEqual(
			files.map((f) => f.path),
			[`product/docs/spec.md`, `hidden/a.hidden.ts`],
		);
		assert.equal(files[0]?.text, "R1 the first rule\n");
		assert.match(gitReader(t.repo, second).diff(first), /\+R1 the first rule, changed/);
	} finally {
		t.done();
	}
});

test("the working-tree reader names untracked files in the change", () => {
	const t = tempRepo();
	try {
		t.write(`product/docs/spec.md`, "R1 the first rule\n");
		t.git("add", "-A");
		t.git("commit", "-q", "-m", "one");
		t.write(`product/docs/spec.md`, "R1 the first rule, edited\n");
		t.write(`hidden/b.hidden.ts`, 'test("b", () => {});\n');

		const reader = gitReader(t.repo);
		const diff = reader.diff("HEAD");
		assert.match(diff, /\+R1 the first rule, edited/);
		assert.match(diff, /new file, not yet added: hidden\/b\.hidden\.ts/);
		assert.ok(reader.files().some((f) => f.path === `hidden/b.hidden.ts`));
	} finally {
		t.done();
	}
});

const RULE = { path: `product/docs/spec.md`, text: "- **R13** **The turn clock:** each player gets 30 seconds per turn, a table setting.\n" };
const UX = { path: `hidden/ux.hidden.ts`, text: 'test("table: the jokers", async () => {\n\tassert.equal(name, "JOKER");\n});\n' };
const OTHER = { path: `hidden/server.hidden.ts`, text: 'assert.deepEqual(play, { seat, cards });\n' };
const finding = (over: Partial<Finding>): Finding => ({
	kind: "test stricter than its rule",
	rules: ["R13"],
	test_file: `hidden/ux.hidden.ts`,
	test_title: "table: the jokers",
	rule_quote: "each player gets 30 seconds per turn",
	test_quote: 'assert.equal(name, "JOKER");',
	problem: "p",
	fix: "change the test",
	why_sam: "",
	...over,
});

test("buildPrompt names every file and the change", () => {
	const withChange = buildPrompt([RULE, UX], "+R13 changed", "abc123");
	assert.ok(withChange.includes(`=== FILE: ${RULE.path} ===`));
	assert.ok(withChange.includes(`=== FILE: ${UX.path} ===`));
	assert.ok(withChange.includes("=== THE CHANGE (git diff abc123) ==="));
	assert.ok(withChange.includes("+R13 changed"));
	const all = buildPrompt([RULE, UX], null, null);
	assert.ok(all.includes("Review every rule and every test"));
	assert.ok(!all.includes("=== THE CHANGE"));
});

test("checkQuotes ignores whitespace", () => {
	const [checked] = checkQuotes([finding({ rule_quote: "each player\n   gets 30 seconds" })], [RULE, UX]);
	assert.equal(checked?.quoteFound, true);
});

test("checkQuotes looks up the test quote in the named file", () => {
	const [checked] = checkQuotes([finding({ test_quote: "assert.deepEqual(play, { seat, cards });" })], [RULE, UX, OTHER]);
	assert.equal(checked?.quoteFound, false);
});

test("checkQuotes accepts a base name", () => {
	const [checked] = checkQuotes([finding({ test_file: "ux.hidden.ts" })], [RULE, UX]);
	assert.equal(checked?.quoteFound, true);
});

test("checkQuotes lets an empty quote pass", () => {
	const [checked] = checkQuotes([finding({ kind: "untested rule", test_file: "", test_title: "", test_quote: "" })], [RULE, UX]);
	assert.equal(checked?.quoteFound, true);
});

test("checkQuotes finds a quote from a named check sheet", () => {
	const SHEET = { path: `checklists/group-2.md`, text: "- [ ] A wrong code is refused,\n  with a message. Note:\n" };
	const [checked] = checkQuotes([finding({ test_file: "group-2.md", test_title: "", test_quote: "A wrong code is refused, with a message." })], [RULE, UX, SHEET]);
	assert.equal(checked?.quoteFound, true);
});

test("checkQuotes looks for the rule quote in rule files only", () => {
	const [checked] = checkQuotes([finding({ rule_quote: 'assert.equal(name, "JOKER");' })], [RULE, UX]);
	assert.equal(checked?.quoteFound, false);
});

/** A temp repo with one rule and one hidden test, committed. */
function trialRepo() {
	const t = tempRepo();
	t.write(RULE.path, RULE.text);
	t.write(UX.path, UX.text);
	t.git("add", "-A");
	t.git("commit", "-q", "-m", "one");
	return t;
}

const never: Call = async () => {
	throw new Error("the call must not happen");
};

test("no change means no call", async () => {
	const t = trialRepo();
	try {
		const out = await review({ repo: t.repo, all: false, since: "HEAD" }, never);
		assert.equal(out.code, 0);
		assert.match(out.report, /No change to review/);
	} finally {
		t.done();
	}
});

test("the report groups findings by kind and marks missing quotes", async () => {
	const t = trialRepo();
	try {
		const call: Call = async () => ({
			findings: [
				finding({ kind: "test stricter than its rule", test_quote: "assert.equal(made, up);" }),
				finding({ kind: "gap", test_quote: "" }),
			],
		});
		const clock = [1_000, 43_000];
		const out = await review({ repo: t.repo, all: true }, call, () => clock.shift() ?? 0);
		assert.equal(out.code, 0);
		const gap = out.report.indexOf("## gap");
		const stricter = out.report.indexOf("## test stricter than its rule");
		assert.ok(gap !== -1 && stricter > gap, out.report);
		assert.equal(out.report.split("quote not found").length - 1, 1);
		const chars = RULE.text.length + UX.text.length;
		assert.match(out.report, new RegExp(`${chars.toLocaleString("en-US")} characters`));
		assert.match(out.report, /42 seconds/);
		assert.ok(!out.report.includes("$"));
	} finally {
		t.done();
	}
});

test("a failed call exits 1", async () => {
	const t = trialRepo();
	try {
		const out = await review({ repo: t.repo, all: true }, async () => {
			throw new Error("the model timed out");
		});
		assert.equal(out.code, 1);
		assert.match(out.report, /the model timed out/);
	} finally {
		t.done();
	}
});

test("--all sends no change section", async () => {
	const t = trialRepo();
	try {
		let sent = "";
		await review({ repo: t.repo, all: true }, async (_system, prompt) => {
			sent = prompt;
			return { findings: [] };
		});
		assert.ok(sent.includes("Review every rule and every test"));
		assert.ok(!sent.includes("=== THE CHANGE"));
	} finally {
		t.done();
	}
});

test("an unknown commit exits 2", async () => {
	const t = trialRepo();
	try {
		const out = await review({ repo: t.repo, at: "nope", all: true }, never);
		assert.equal(out.code, 2);
		assert.match(out.report, /nope/);
	} finally {
		t.done();
	}
});
