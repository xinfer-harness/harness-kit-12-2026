// Tests for bars.ts: the bars an agent can see, checked when it stops. A fake runner stands in for the container, and
// fixture folders stand in for the build.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { ExecResult } from "../lib/types.ts";
import { checkBars, failedTests, outputEnd } from "./bars.ts";

/** A build folder with one test file in each named folder, and a runner that writes the given coverage. */
function fixture(folders: string[], coverage: number | null, exitCode = 0, output = { stdout: "", stderr: "" }) {
	const dir = mkdtempSync(join(tmpdir(), "bars-"));
	for (const folder of folders) {
		mkdirSync(join(dir, "tests", folder), { recursive: true });
		writeFileSync(join(dir, "tests", folder, "a.test.ts"), 'import { test } from "node:test";\ntest("x", () => {});\n');
	}
	const calls: string[][] = [];
	const run = async (cmd: string[]): Promise<ExecResult> => {
		calls.push(cmd);
		if (coverage !== null) {
			mkdirSync(join(dir, "coverage"), { recursive: true });
			writeFileSync(join(dir, "coverage", "coverage-summary.json"), JSON.stringify({ total: { lines: { pct: coverage } } }));
		}
		return { code: exitCode, ...output };
	};
	return { dir, run, calls };
}

test("bars met", async () => {
	const { dir, run, calls } = fixture(["unit", "integration", "e2e"], 85.2);
	const bars = await checkBars(run, dir);
	assert.deepEqual(calls, [["pnpm", "test:all"]]);
	assert.deepEqual(bars, { met: true, misses: [], failed: [], outputEnd: [], coverage: 85.2, counts: { unit: 1, integration: 1, e2e: 1 } });
});

test("bars missed on coverage 79.9", async () => {
	const { dir, run } = fixture(["unit", "integration", "e2e"], 79.9);
	const bars = await checkBars(run, dir);
	assert.equal(bars.met, false);
	assert.deepEqual(bars.misses, ["line coverage 79.9% is under 80%"]);
});

test("bars missed with an empty tests/e2e", async () => {
	const { dir, run } = fixture(["unit", "integration"], 90);
	mkdirSync(join(dir, "tests", "e2e"), { recursive: true });
	writeFileSync(join(dir, "tests", "e2e", "helpers.ts"), "export const x = 1;\n");
	const bars = await checkBars(run, dir);
	assert.equal(bars.met, false);
	assert.deepEqual(bars.misses, ["tests/e2e has no tests"]);
	assert.deepEqual(bars.counts, { unit: 1, integration: 1, e2e: 0 });
});

test("bars missed when test:all fails", async () => {
	const { dir, run } = fixture(["unit", "integration", "e2e"], 90, 1);
	const bars = await checkBars(run, dir);
	assert.equal(bars.met, false);
	assert.deepEqual(bars.misses, ["pnpm test:all failed (exit 1)"]);
});

test("bars missed with no coverage summary, and an old summary doesn't count", async () => {
	const { dir, run } = fixture(["unit", "integration", "e2e"], null);
	mkdirSync(join(dir, "coverage"), { recursive: true });
	writeFileSync(join(dir, "coverage", "coverage-summary.json"), JSON.stringify({ total: { lines: { pct: 99 } } }));
	const bars = await checkBars(run, dir);
	assert.deepEqual(bars.misses, ["no coverage/coverage-summary.json after pnpm test:all"]);
	assert.equal(bars.coverage, null);
});

test("links are never followed: a loop ends, and a file outside the build isn't read", async () => {
	const { dir, run } = fixture(["unit", "integration", "e2e"], 90);
	const { symlinkSync } = await import("node:fs");
	const outside = mkdtempSync(join(tmpdir(), "bars-outside-"));
	writeFileSync(join(outside, "x.test.ts"), 'test("outside", () => {});\n');
	symlinkSync(join(dir, "tests"), join(dir, "tests", "unit", "loop"));
	symlinkSync(join(outside, "x.test.ts"), join(dir, "tests", "unit", "linked.test.ts"));
	const bars = await checkBars(run, dir);
	assert.deepEqual(bars.counts, { unit: 1, integration: 1, e2e: 1 });
});

test("a linked tests folder or coverage summary doesn't count", async () => {
	const { symlinkSync } = await import("node:fs");
	const outside = mkdtempSync(join(tmpdir(), "bars-outside-"));
	for (const kind of ["unit", "integration", "e2e"]) {
		mkdirSync(join(outside, "tests", kind), { recursive: true });
		writeFileSync(join(outside, "tests", kind, "x.test.ts"), 'test("outside", () => {});\n');
	}
	mkdirSync(join(outside, "coverage"));
	writeFileSync(join(outside, "coverage", "coverage-summary.json"), JSON.stringify({ total: { lines: { pct: 95 } } }));
	const dir = mkdtempSync(join(tmpdir(), "bars-"));
	symlinkSync(join(outside, "tests"), join(dir, "tests"));
	const run = async () => {
		symlinkSync(join(outside, "coverage"), join(dir, "coverage"));
		return { code: 0, stdout: "", stderr: "" };
	};
	const bars = await checkBars(run, dir);
	assert.deepEqual(bars.counts, { unit: 0, integration: 0, e2e: 0 });
	assert.equal(bars.coverage, null);
});

// Real outputs, with machine paths replaced by /app: cc-7's group 2 under vitest in the kit's container (2026-12-10),
// cc-4's Playwright run in its own sandbox, and node's test runner on a two-test file.
const OUTPUT = (name: string) => readFileSync(join(import.meta.dirname, "test-output", name), "utf8");
const INVITES = "tests/integration/invite-emails.test.ts > invitation emails (R39)";
const SEVENTEENTH = "sends at most 16 an hour for one account; the 17th answers 429 and invites no one";

test("failedTests reads vitest's FAIL lines, with the colours taken out, before its list", () => {
	const output = `${OUTPUT("vitest.stdout.txt")}\n${OUTPUT("vitest.stderr.txt")}`;
	assert.ok(output.includes("\x1b["), "the fixture keeps vitest's colours");
	assert.deepEqual(failedTests(output), [INVITES, `${INVITES} > ${SEVENTEENTH}`]);
});

test("failedTests falls back to vitest's list, without the time it took", () => {
	assert.deepEqual(failedTests(OUTPUT("vitest.stdout.txt")), [SEVENTEENTH]);
});

test("failedTests reads Playwright's list after N failed, and stops at the next line", () => {
	const tribute = "[chromium] › tests/e2e/tribute.spec.ts:7:1 › tribute on the page: places, the cards that may go, both cards on the table (R22)";
	assert.deepEqual(failedTests(OUTPUT("playwright.txt")), [tribute]);
	// Playwright lists flaky tests after the failed ones, in the same shape. A flaky test passed on a retry.
	const flaky = OUTPUT("playwright.txt").replace("  13 passed", "  1 flaky\n    [chromium] › tests/e2e/seats.spec.ts:3:1 › seats in place \n  12 passed");
	assert.ok(flaky.includes("1 flaky"));
	assert.deepEqual(failedTests(flaky), [tribute]);
});

test("failedTests reads node's test runner once per test, and TAP's not ok lines", () => {
	assert.deepEqual(failedTests(OUTPUT("node-spec.txt")), ["seats four players at a table"]);
	assert.deepEqual(failedTests("TAP version 13\nok 1 - adds two numbers\nnot ok 2 - seats four players at a table\n"), ["seats four players at a table"]);
});

test("failedTests reads Jest's FAIL lines and headings", () => {
	// The shape of Jest's default reporter.
	const jest = " FAIL  tests/unit/deck.test.ts\n  deck\n    ✕ deals 27 cards each (3 ms)\n\n  ● deck › deals 27 cards each\n\n    expect(received).toBe(expected)\n";
	assert.deepEqual(failedTests(jest), ["tests/unit/deck.test.ts", "deck › deals 27 cards each"]);
});

test("failedTests keeps at most 20 names of at most 300 characters, and none from a passing run", () => {
	const many = Array.from({ length: 25 }, (_, i) => `not ok ${i + 1} - test ${i + 1} ${"x".repeat(400)}`).join("\n");
	const names = failedTests(many);
	assert.equal(names.length, 20);
	assert.ok(names.every((name) => name.length === 300));
	assert.deepEqual(failedTests("ok 1 - adds two numbers\n  13 passed (14.9s)\n ✓ plays a hand 595ms\n"), []);
});

test("outputEnd keeps the last 20 lines that aren't blank, without colours", () => {
	const output = `\x1b[31merror\x1b[39m TS2322\n\n${Array.from({ length: 25 }, (_, i) => `line ${i + 1}`).join("\n")}\n\n`;
	const end = outputEnd(output);
	assert.equal(end.length, 20);
	assert.equal(end[0], "line 6");
	assert.equal(end.at(-1), "line 25");
	assert.deepEqual(outputEnd("\x1b[31merror\x1b[39m TS2322\n"), ["error TS2322"]);
});

test("a failed test:all keeps the failed tests' names, or the end of its output when it names none", async () => {
	const named = fixture(["unit", "integration", "e2e"], 90, 1, { stdout: OUTPUT("vitest.stdout.txt"), stderr: OUTPUT("vitest.stderr.txt") });
	const bars = await checkBars(named.run, named.dir);
	assert.deepEqual(bars.misses, ["pnpm test:all failed (exit 1)"]);
	assert.deepEqual(bars.failed, [INVITES, `${INVITES} > ${SEVENTEENTH}`]);
	assert.deepEqual(bars.outputEnd, []);
	const unnamed = fixture(["unit", "integration", "e2e"], 90, 1, { stdout: "> tsc -p tsconfig.server.json\n", stderr: "src/server/db.ts(3,1): error TS2322\n" });
	const built = await checkBars(unnamed.run, unnamed.dir);
	assert.deepEqual(built.failed, []);
	assert.deepEqual(built.outputEnd, ["> tsc -p tsconfig.server.json", "src/server/db.ts(3,1): error TS2322"]);
	const passing = fixture(["unit", "integration", "e2e"], 70, 0, { stdout: "not ok 1 - an old line\n", stderr: "" });
	const low = await checkBars(passing.run, passing.dir);
	assert.deepEqual([low.failed, low.outputEnd], [[], []], "a passing test:all names no failed tests");
});
