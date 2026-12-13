// The bars an agent can see in docs/goal.md, checked when it stops: pnpm test:all passes, line coverage is at least
// 80%, and tests/unit, tests/integration and tests/e2e each hold tests. The hidden tests never decide a stop. When
// pnpm test:all fails, the check keeps the names of the agent's own tests that failed, for the restart message.
import { existsSync, lstatSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { ExecResult } from "../lib/types.ts";

/** `failed`: the failed tests that pnpm test:all's output names. `outputEnd`: when it failed and names none, the last
 * lines of its output. Both come from the agent's own tests, never the hidden ones. */
export type Bars = {
	met: boolean;
	misses: string[];
	failed: string[];
	outputEnd: string[];
	coverage: number | null;
	counts: { unit: number; integration: number; e2e: number };
	/** Set when the kit couldn't check the bars at all, as when GitHub couldn't be reached: why. */
	unchecked?: string;
	/** The commit the check ran on, from task #182: scoring takes the own tests from a check met on the run's last
	 * commit. */
	head?: string;
};

/** Bars missed before pnpm test:all could run, such as a build that failed. */
export const missedBars = (miss: string): Bars => ({
	met: false,
	misses: [miss],
	failed: [],
	outputEnd: [],
	coverage: null,
	counts: { unit: 0, integration: 0, e2e: 0 },
});

const KINDS = ["unit", "integration", "e2e"] as const;
const SOURCE = /\.[cm]?[jt]sx?$/;
const DECLARES_TESTS = /\b(test|it|describe)(\.\w+)?\s*\(/;
const ANSI = /\x1b\[[0-9;?]*[A-Za-z]/g;
const MAX_NAMES = 20;
const MAX_LENGTH = 300;
const OUTPUT_END = 20;
const TIMING = /\s+\(?\d+(\.\d+)?\s?(ms|s)\)?$/;
const NAMED: RegExp[] = [
	/^\s*FAIL\s+(.+)$/, // vitest and Jest
	/^\s*●\s+(.+)$/, // Jest
	/^\s*not ok \d+ - (.+)$/, // TAP
];
const LISTED = /^\s*[✘✖×✗✕]\s+(.+)$/; // the lists of Playwright, vitest, Jest and node's test runner

/** The failed tests a test run's output names, in the order they first appear, at most 20. It reads vitest's and Jest's
 * FAIL lines, Jest's headings, TAP's "not ok" lines and Playwright's list after "N failed". When those name none, it
 * takes the lines marked ✘, ✖, ×, ✗ or ✕, which node's test runner and the list reporters print. */
export function failedTests(output: string): string[] {
	const named: string[] = [];
	const listed: string[] = [];
	const add = (to: string[], name: string) => {
		const clean = name.trim().replace(TIMING, "").trim().slice(0, MAX_LENGTH);
		if (clean && !clean.endsWith(":") && !to.includes(clean)) to.push(clean);
	};
	let afterFailed = false;
	for (const line of output.replace(ANSI, "").split(/\r?\n/)) {
		if (/^\s*\d+ failed$/.test(line.trimEnd())) {
			afterFailed = true;
			continue;
		}
		const playwright = afterFailed ? line.match(/^\s+(\[[^\]]+\] › .+)$/) : null;
		if (playwright) {
			add(named, playwright[1]);
			continue;
		}
		afterFailed = false;
		const match = NAMED.map((pattern) => line.match(pattern)).find((m) => m !== null);
		if (match) add(named, match[1]);
		else {
			const marked = line.match(LISTED);
			if (marked) add(listed, marked[1]);
		}
	}
	return (named.length > 0 ? named : listed).slice(0, MAX_NAMES);
}

/** The last 20 lines of an output that aren't blank, without colour codes, each at most 300 characters. */
export function outputEnd(output: string): string[] {
	return output
		.replace(ANSI, "")
		.split(/\r?\n/)
		.map((line) => line.trimEnd())
		.filter((line) => line.trim() !== "")
		.slice(-OUTPUT_END)
		.map((line) => line.slice(0, MAX_LENGTH));
}

/** True when every part of the path below the build's folder is a real folder or file, not a link. */
function noLinks(repoDir: string, ...parts: string[]): boolean {
	let path = repoDir;
	for (const part of parts) {
		path = join(path, part);
		if (!existsSync(path) || lstatSync(path).isSymbolicLink()) return false;
	}
	return true;
}

/** Files under a folder that declare at least one test, whatever their names. The build is the agent's, so links are
 * never followed and the walk stops 20 folders down. */
function testFiles(dir: string, depth = 0): number {
	if (depth > 20 || !existsSync(dir) || !lstatSync(dir).isDirectory()) return 0;
	return readdirSync(dir).reduce((sum, name) => {
		const path = join(dir, name);
		const stat = lstatSync(path);
		if (name === "node_modules" || stat.isSymbolicLink()) return sum;
		if (stat.isDirectory()) return sum + testFiles(path, depth + 1);
		return sum + (stat.isFile() && SOURCE.test(name) && DECLARES_TESTS.test(readFileSync(path, "utf8")) ? 1 : 0);
	}, 0);
}

export async function checkBars(run: (cmd: string[]) => Promise<ExecResult>, repoDir: string): Promise<Bars> {
	const summary = join(repoDir, "coverage", "coverage-summary.json");
	// Only a summary this run writes counts. Through a linked coverage folder, the removal would reach outside the build.
	if (noLinks(repoDir, "coverage")) rmSync(summary, { force: true });
	const misses: string[] = [];
	const result = await run(["pnpm", "test:all"]);
	let failed: string[] = [];
	let end: string[] = [];
	if (result.code !== 0) {
		misses.push(`pnpm test:all failed (exit ${result.code})`);
		const output = `${result.stdout}\n${result.stderr}`;
		failed = failedTests(output);
		if (failed.length === 0) end = outputEnd(output);
	}
	let coverage: number | null = null;
	if (noLinks(repoDir, "coverage", "coverage-summary.json")) {
		const pct = (JSON.parse(readFileSync(summary, "utf8")) as { total?: { lines?: { pct?: unknown } } }).total?.lines?.pct;
		coverage = typeof pct === "number" ? pct : null;
	}
	if (coverage === null) misses.push("no coverage/coverage-summary.json after pnpm test:all");
	else if (coverage < 80) misses.push(`line coverage ${coverage}% is under 80%`);
	const counts = { unit: 0, integration: 0, e2e: 0 };
	for (const kind of KINDS) {
		counts[kind] = noLinks(repoDir, "tests", kind) ? testFiles(join(repoDir, "tests", kind)) : 0;
		if (counts[kind] === 0) misses.push(`tests/${kind} has no tests`);
	}
	return { met: misses.length === 0, misses, failed, outputEnd: end, coverage, counts };
}
