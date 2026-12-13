// pnpm spec:review [--all] [--since <commit>] [--at <commit>] [--out <file>]
// One fresh model call checks a change to the harness trial's spec against its rules, hidden tests and check sheets:
// gaps, conflicts, tests stricter or looser than their rule, and untested rules. It only advises
// (ai-native's docs/superpowers/specs/2026-12-12-spec-review-design.md). Paths are from the kit repository's root.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { callModel } from "../lib/model.ts";

export interface SourceFile {
	path: string;
	text: string;
}

const RULES = [/^product\/docs\/[^/]+\.md$/, /^request\/[^/]+\.md$/, /^goals\/[^/]+\.md$/];
const TESTS = /^hidden\/[^/]+\.hidden\.ts$/;
const HELPERS = /^hidden\/[^/]+\.ts$/;
const NOT_HELPERS = [/\.test\.ts$/, /\.live\.ts$/, /\.hidden\.ts$/, /^hidden\/run-hidden\.ts$/, /^hidden\/kit-control\.ts$/];
const SHEETS = /^checklists\/[^/]+\.md$/;

/** Sorts repo-relative paths into what the review reads; anything else is left out. */
export function reviewPaths(paths: string[]): { rules: string[]; tests: string[]; helpers: string[]; sheets: string[] } {
	const out = { rules: [] as string[], tests: [] as string[], helpers: [] as string[], sheets: [] as string[] };
	for (const path of paths) {
		if (RULES.some((r) => r.test(path))) out.rules.push(path);
		else if (TESTS.test(path)) out.tests.push(path);
		else if (HELPERS.test(path) && !NOT_HELPERS.some((r) => r.test(path))) out.helpers.push(path);
		else if (SHEETS.test(path)) out.sheets.push(path);
	}
	for (const list of Object.values(out)) list.sort();
	return out;
}

/** The same files as reviewPaths, as git pathspecs, so a diff also shows files that were deleted. */
const PATHSPECS = [
	`:(glob)product/docs/*.md`,
	`:(glob)request/*.md`,
	`:(glob)goals/*.md`,
	`:(glob)hidden/*.ts`,
	`:(glob)checklists/*.md`,
	`:(exclude,glob)hidden/*.test.ts`,
	`:(exclude,glob)hidden/*.live.ts`,
	`:(exclude)hidden/run-hidden.ts`,
	`:(exclude)hidden/kit-control.ts`,
];

export interface Reader {
	/** Rules, then tests, then helpers, then check sheets. */
	files(): SourceFile[];
	diff(since: string): string;
	/** The commit read, or "the working tree". */
	label: string;
}

function inOrder(paths: string[]): string[] {
	const sorted = reviewPaths(paths);
	return [...sorted.rules, ...sorted.tests, ...sorted.helpers, ...sorted.sheets];
}

/** Reads the review's files at a commit, or on the working tree when at is left out. */
export function gitReader(repo: string, at?: string): Reader {
	const git = (args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
	if (at !== undefined) {
		return {
			label: at,
			files: () =>
				inOrder(git(["ls-tree", "-r", "--name-only", at, "--", "."]).split("\n").filter(Boolean)).map((path) => ({
					path,
					text: git(["show", `${at}:${path}`]),
				})),
			diff: (since) => git(["diff", since, at, "--", ...PATHSPECS]),
		};
	}
	const untracked = () => inOrder(git(["ls-files", "--others", "--exclude-standard", "--", "."]).split("\n").filter(Boolean));
	return {
		label: "the working tree",
		files: () =>
			inOrder(git(["ls-files", "--cached", "--others", "--exclude-standard", "--", "."]).split("\n").filter(Boolean))
				.filter((path) => existsSync(join(repo, path)))
				.map((path) => ({ path, text: readFileSync(join(repo, path), "utf8") })),
		diff: (since) => {
			const added = untracked().map((path) => `new file, not yet added: ${path}`);
			return [git(["diff", since, "--", ...PATHSPECS]), ...added].filter(Boolean).join("\n");
		},
	};
}

/** Where a task branch left main: the default start of the change. */
export function mergeBase(repo: string): string {
	return execFileSync("git", ["-C", repo, "merge-base", "HEAD", "origin/main"], { encoding: "utf8" }).trim();
}

export type Kind = "gap" | "conflict" | "test stricter than its rule" | "test looser than its rule" | "untested rule";
export const KINDS: Kind[] = ["gap", "conflict", "test stricter than its rule", "test looser than its rule", "untested rule"];
export type Fix = "change the test" | "change the rule" | "ask Sam";

export interface Finding {
	kind: Kind;
	rules: string[];
	test_file: string;
	test_title: string;
	rule_quote: string;
	test_quote: string;
	problem: string;
	fix: Fix;
	why_sam: string;
}

const text = { type: "string" };
export const REVIEW_SCHEMA: Record<string, unknown> = {
	type: "object",
	properties: {
		findings: {
			type: "array",
			items: {
				type: "object",
				properties: {
					kind: { type: "string", enum: KINDS },
					rules: { type: "array", items: text },
					test_file: text,
					test_title: text,
					rule_quote: text,
					test_quote: text,
					problem: text,
					fix: { type: "string", enum: ["change the test", "change the rule", "ask Sam"] },
					why_sam: text,
				},
				required: ["kind", "rules", "test_file", "test_title", "rule_quote", "test_quote", "problem", "fix", "why_sam"],
				additionalProperties: false,
			},
		},
	},
	required: ["findings"],
	additionalProperties: false,
};

/** The call's prompt: every file under its path, then the change, or the order to review everything. */
export function buildPrompt(files: SourceFile[], diff: string | null, since: string | null): string {
	const parts = files.map((f) => `=== FILE: ${f.path} ===\n${f.text}`);
	if (diff === null) {
		parts.push("=== WHAT TO REVIEW ===\nReview every rule and every test: there is no single change this time.");
	} else {
		parts.push(`=== THE CHANGE (git diff ${since}) ===\n${diff}`);
		parts.push("=== WHAT TO REVIEW ===\nReview what the change adds or alters, and the rules and tests it touches.");
	}
	return parts.join("\n\n");
}

export interface Checked extends Finding {
	quoteFound: boolean;
}

const flat = (s: string) => s.replace(/\s+/g, " ").trim();

/** Code, not the model, checks that each quote is in the files the finding names. */
export function checkQuotes(findings: Finding[], files: SourceFile[]): Checked[] {
	const sorted = reviewPaths(files.map((f) => f.path));
	const textOf = new Map(files.map((f) => [f.path, flat(f.text)]));
	const ruleTexts = sorted.rules.map((p) => textOf.get(p) ?? "");
	// A "test" quote may come from a hidden test, a helper, or a check sheet item a person ticks.
	const testPaths = [...sorted.tests, ...sorted.helpers, ...sorted.sheets];
	const named = (file: string) => testPaths.filter((p) => p === file || p.endsWith(`/${file}`));
	return findings.map((finding) => {
		const rule = flat(finding.rule_quote);
		const test = flat(finding.test_quote);
		const ruleOk = rule === "" || ruleTexts.some((t) => t.includes(rule));
		const where = finding.test_file ? named(finding.test_file) : testPaths;
		const testOk = test === "" || where.some((p) => (textOf.get(p) ?? "").includes(test));
		return { ...finding, quoteFound: ruleOk && testOk };
	});
}

/** The model call, injected so tests never make a real one. */
export type Call = (system: string, prompt: string) => Promise<{ findings: Finding[] }>;

const REVIEW_MODEL = "claude-opus-5-5";
const REVIEW_TIMEOUT_MS = 15 * 60_000;
const PROMPT_FILE = new URL("./review-prompt.md", import.meta.url);

function oneFinding(f: Checked, n: number): string {
	const where = [f.rules.join(", "), f.test_file ? `${basename(f.test_file)}${f.test_title ? `: "${f.test_title}"` : ""}` : ""].filter(Boolean).join(" in ");
	const lines = [`### ${n}. ${where || "(no rule or test named)"}`, "", f.problem, ""];
	if (f.rule_quote) lines.push(`- Rule: "${f.rule_quote}"`);
	if (f.test_quote) lines.push(`- Test: \`${f.test_quote}\``);
	lines.push(`- Fix: ${f.fix}${f.fix === "ask Sam" && f.why_sam ? `, because ${f.why_sam}` : ""}`);
	if (!f.quoteFound) lines.push("- **quote not found** in the files it names: check this finding by hand.");
	return lines.join("\n");
}

/** Markdown, grouped by kind in a fixed order; the call's time and the input's size, never a cost. */
export function renderReport(checked: Checked[], meta: { label: string; since: string | null; inputChars: number; seconds: number }): string {
	const missing = checked.filter((f) => !f.quoteFound).length;
	const scope = meta.since === null ? "every rule and every test" : `the change since ${meta.since}`;
	const out = [`# Spec review of ${meta.label}`, "", `Reviewed ${scope}. ${checked.length} findings.`];
	if (missing) out.push(`${missing} of them quote words the files don't have.`);
	let n = 0;
	for (const kind of KINDS) {
		const ofKind = checked.filter((f) => f.kind === kind);
		if (!ofKind.length) continue;
		out.push("", `## ${kind}`);
		for (const f of ofKind) out.push("", oneFinding(f, ++n));
	}
	out.push("", `Read ${meta.inputChars.toLocaleString("en-US")} characters in ${meta.seconds} seconds.`);
	return `${out.join("\n")}\n`;
}

function isCommit(repo: string, ref: string): boolean {
	try {
		execFileSync("git", ["-C", repo, "rev-parse", "--verify", "--quiet", `${ref}^{commit}`], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
}

/** Reads, calls once, checks the quotes and renders. Exit codes: 0 the call worked, 1 it failed, 2 bad arguments. */
export async function review(
	opts: { repo: string; at?: string; since?: string; all: boolean },
	call: Call,
	now: () => number = Date.now,
): Promise<{ report: string; code: number }> {
	for (const ref of [opts.at, opts.all ? undefined : opts.since]) {
		if (ref !== undefined && !isCommit(opts.repo, ref)) return { report: `Unknown commit: ${ref}\n`, code: 2 };
	}
	const reader = gitReader(opts.repo, opts.at);
	let since: string | null = null;
	let diff: string | null = null;
	if (!opts.all) {
		try {
			since = opts.since ?? mergeBase(opts.repo);
		} catch {
			return { report: "Can't find where this branch left origin/main. Give --since <commit>, or --all.\n", code: 2 };
		}
		diff = reader.diff(since);
		if (!diff.trim()) {
			return { report: `No change to review in ${reader.label} since ${since}. Give --since <commit>, or --all.\n`, code: 0 };
		}
	}
	const files = reader.files();
	const inputChars = files.reduce((sum, f) => sum + f.text.length, 0) + (diff?.length ?? 0);
	const started = now();
	let answer: { findings: Finding[] };
	try {
		answer = await call(readFileSync(PROMPT_FILE, "utf8"), buildPrompt(files, diff, since));
	} catch (error) {
		return { report: `The review's model call failed: ${error instanceof Error ? error.message : String(error)}\n`, code: 1 };
	}
	const seconds = Math.round((now() - started) / 1000);
	return { report: renderReport(checkQuotes(answer.findings, files), { label: reader.label, since, inputChars, seconds }), code: 0 };
}

async function main(argv: string[]): Promise<number> {
	const known = new Set(["--all", "--since", "--at", "--out"]);
	const value = (flag: string) => {
		const at = argv.indexOf(flag);
		return at === -1 ? undefined : argv[at + 1];
	};
	const bad = argv.filter((a, i) => a.startsWith("--") && !known.has(a) && !["--since", "--at", "--out"].includes(argv[i - 1] ?? ""));
	if (bad.length || ["--since", "--at", "--out"].some((f) => argv.includes(f) && !value(f))) {
		console.error("Usage: pnpm spec:review [--all] [--since <commit>] [--at <commit>] [--out <file>]");
		return 2;
	}
	const repo = execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();
	const call: Call = (system, prompt) =>
		callModel<{ findings: Finding[] }>({ model: REVIEW_MODEL, effort: "high", system, prompt, schema: REVIEW_SCHEMA, timeoutMs: REVIEW_TIMEOUT_MS });
	const { report, code } = await review({ repo, at: value("--at"), since: value("--since"), all: argv.includes("--all") }, call);
	process.stdout.write(report);
	const out = value("--out");
	if (out) writeFileSync(out, report);
	return code;
}

if (process.argv[1] === import.meta.filename) process.exit(await main(process.argv.slice(2)));
