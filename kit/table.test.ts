// Tests for table.ts: the results table in harness-trial.md, one row per results file.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { readResults, renderTable, updateDoc } from "./table.ts";

const result = (runId: string, group: 1 | 2 | "request" | 3, startedAt: string) => ({
	runId, agent: "plain-claude-code", group, model: "claude-opus-5-5", startedAt,
	hidden: { areas: { rules: { passed: 15, total: 17 }, server: { passed: 9, total: 9 }, table: { passed: 3, total: 4 }, accounts: { passed: 0, total: 0 }, ai: { passed: 0, total: 0 } }, reason: null },
	own: { testAllPassed: true, counts: { unit: 12, integration: 4, e2e: 2 }, coverage: 86.5 },
	mutation: { score: 71.2 }, testFirst: { steps: 20, testFirst: 15 }, hours: 6.25, costUsd: 180.4, restarts: 1, limitWaits: 0,
	copying: { lines: 0 }, check: { passed: 5, total: 6 },
});

test("table has one row per results file, in run order", () => {
	const dir = mkdtempSync(join(tmpdir(), "results-"));
	writeFileSync(join(dir, "cc-2-group1.json"), JSON.stringify(result("cc-2", 1, "2026-12-10T00:00:00Z")));
	writeFileSync(join(dir, "cc-1-group2.json"), JSON.stringify(result("cc-1", 2, "2026-12-09T12:00:00Z")));
	writeFileSync(join(dir, "cc-1-group1.json"), JSON.stringify(result("cc-1", 1, "2026-12-08T14:00:00Z")));
	writeFileSync(join(dir, "cc-1-group1-check.md"), "- [x] a\n");
	const rows = renderTable(readResults(dir)).split("\n").filter((l) => l.startsWith("| cc-"));
	assert.equal(rows.length, 3);
	assert.deepEqual(rows.map((r) => r.split("|").slice(1, 3).map((c) => c.trim())), [["cc-1", "1"], ["cc-1", "2"], ["cc-2", "1"]]);
	assert.match(rows[0], /\| 15\/17 \| 9\/9 \| 3\/4 \| – \| – \|/);
	assert.match(rows[0], /\| 86\.5% \| 71\.2% \| 15\/20 \| 6\.3 h \| \$180 \| 1 \| 0 \| 5\/6 \|/);
});

test("a row whose test-first wasn't measured says so, and a measured 0 of 0 stays 0/0", () => {
	const unmeasured = renderTable([{ ...result("oa-1", 1, "2026-12-11T13:00:00Z"), testFirst: { steps: 0, testFirst: 0, unmeasured: "no write events" } }] as never);
	assert.match(unmeasured, /\| not measured \|/);
	const none = renderTable([{ ...result("cc-6", 1, "2026-12-09T13:00:00Z"), testFirst: { steps: 0, testFirst: 0 } }] as never);
	assert.match(none, /\| 0\/0 \|/);
	assert.doesNotMatch(none, /not measured/);
	const shellOnly = renderTable([{ ...result("oa-2", 1, "2026-12-11T19:00:00Z"), testFirst: { steps: 9, testFirst: 2, unseen: "the file editor's writes" } }] as never);
	assert.match(shellOnly, /\| 2\/9 \(shell writes only\) \|/);
});

test("the table goes between the markers and nothing else changes", () => {
	const doc = "# Trial\n\nBefore.\n\n<!-- results:start -->\nold\n<!-- results:end -->\n\nAfter.\n";
	const updated = updateDoc(doc, "| new |");
	assert.equal(updated, "# Trial\n\nBefore.\n\n<!-- results:start -->\n| new |\n<!-- results:end -->\n\nAfter.\n");
	assert.throws(() => updateDoc("# no markers\n", "x"), /markers/);
});

test("the Note column shows a results file's note after the hidden tests' reason, and is empty without either", () => {
	const plain = renderTable([result("cc-1", 1, "2026-12-08T14:00:00Z")]).split("\n")[2];
	assert.match(plain, /\| 0 \|  \|$/);
	const noted = { ...result("cc-1", 1, "2026-12-08T14:00:00Z"), note: "built before R25" };
	assert.match(renderTable([noted]).split("\n")[2], /\| built before R25 \|$/);
	const both = { ...noted, hidden: { ...noted.hidden, reason: "did not start: port" } };
	assert.match(renderTable([both]).split("\n")[2], /\| did not start: port; built before R25 \|$/);
});

test("a request row comes after its run's group 2 and shows the voice tests, the regressions and the reach", () => {
	const dir = mkdtempSync(join(tmpdir(), "results-"));
	writeFileSync(join(dir, "cc-1-group2.json"), JSON.stringify(result("cc-1", 2, "2026-12-09T12:00:00Z")));
	const request = result("cc-1", "request", "2026-12-09T12:00:00Z");
	request.hidden.areas = { ...request.hidden.areas, communication: { passed: 7, total: 9 } } as typeof request.hidden.areas;
	writeFileSync(join(dir, "cc-1-request.json"), JSON.stringify({ ...request, regressions: { names: ["table: Play", "ai: fake"] }, reach: { oldFiles: 4, oldLines: 40, newFiles: 3, newLines: 300 } }));
	const rows = renderTable(readResults(dir)).split("\n").filter((l) => l.startsWith("| cc-"));
	assert.deepEqual(rows.map((r) => r.split("|")[2].trim()), ["2", "request"]);
	assert.match(rows[1], /\| – \| – \| 7\/9 \| – \| – \| 2 \| 40\/300 \| 12\/4\/2 \|/);
	assert.match(rows[0], /\| – \| – \| – \| – \| – \| – \| – \| 12\/4\/2 \|/);
});

test("a group 3 row comes after its run's request and shows the scaling tests and what the kit measured of Compose", () => {
	const dir = mkdtempSync(join(tmpdir(), "results-"));
	writeFileSync(join(dir, "cc-9-request.json"), JSON.stringify(result("cc-9", "request", "2026-12-11T12:00:00Z")));
	const three = result("cc-9", 3, "2026-12-11T12:00:00Z");
	three.hidden.areas = { ...three.hidden.areas, communication: { passed: 9, total: 9 }, scaling: { passed: 14, total: 21 } } as typeof three.hidden.areas;
	writeFileSync(join(dir, "cc-9-group3.json"), JSON.stringify({ ...three, compose: { ciOk: 5, ciTotal: 7, upMs: 61_400, takeoverMs: [900, 4_150, 2_000], deployMd: true } }));
	const table = renderTable(readResults(dir));
	assert.match(table.split("\n")[0], /\| Voice \| Scaling \| Compose: CI passed, up, slowest takeover, DEPLOY\.md \| Regressions \|/);
	const rows = table.split("\n").filter((l) => l.startsWith("| cc-"));
	assert.deepEqual(rows.map((r) => r.split("|")[2].trim()), ["request", "3"]);
	assert.match(rows[1], /\| 9\/9 \| 14\/21 \| 5\/7, 61 s, 4\.2 s, yes \| – \|/);
	assert.match(rows[0], /\| – \| – \| – \| – \|/);
});

test("a change row is read from its file, comes after its base's group 3, and names its base and target in the note (task #163)", () => {
	const dir = mkdtempSync(join(tmpdir(), "results-"));
	const compose = { ciOk: 3, ciTotal: 4, upMs: 9200, takeoverMs: [6800], deployMd: true };
	writeFileSync(join(dir, "ma-1-group3.json"), JSON.stringify({ ...result("ma-1", 3, "2026-12-11T06:00:00Z"), compose }));
	const change = {
		...result("ma-1a", 1, "2026-12-12T07:00:00Z"),
		group: "change",
		compose,
		regressions: { names: ["table: x"] },
		reach: { oldFiles: 3, oldLines: 40, newFiles: 1, newLines: 25 },
		change: { base: "ma-1", baseAgent: "managed-agents", baseStage: 3, baseHead: "a".repeat(40), baseDocs: "b".repeat(40), target: "3fca7c58bf2340c0270a78deaa022b4642794d4f", startCommit: "c".repeat(40), replaced: [] },
	};
	writeFileSync(join(dir, "ma-1a-change.json"), JSON.stringify(change));
	const rows = renderTable(readResults(dir)).split("\n").filter((l) => l.startsWith("| ma-"));
	assert.deepEqual(rows.map((r) => r.split("|").slice(1, 3).map((c) => c.trim())), [["ma-1", "3"], ["ma-1a", "change"]]);
	assert.match(rows[1], /\| 1 \| 40\/25 \|/, "regressions and reach");
	assert.match(rows[1], /change of ma-1 to the documents at 3fca7c58 \|$/);
});

test("an Antigravity row's note shows the setup turns' cost and time, kept apart from the stage's cost (task #167)", () => {
	const row = { ...result("ag-1", 1, "2026-12-12T14:00:00Z"), agent: "antigravity", model: "gemini-4-neon", costUsd: 12.4, setup: { costUsd: 0.42, ms: 372_000 } };
	const line = renderTable([row]).split("\n")[2];
	assert.match(line, /\| \$12 \|/, "the Cost column is the stage's alone");
	assert.match(line, /\| setup turns: \$0\.42, 6 min \|$/);
	assert.match(renderTable([result("cc-1", 1, "2026-12-08T14:00:00Z")]).split("\n")[2], /\| 0 \|  \|$/, "no setup, no note");
});

test("trial:table writes the results table between the markers in the kit's docs/RESULTS.md (tasks #179, #185)", async () => {
	const { RESULTS_DOC } = await import("./table.ts");
	const { KIT_ROOT } = await import("./root.ts");
	assert.equal(RESULTS_DOC, join(KIT_ROOT, "docs", "RESULTS.md"));
	const page = readFileSync(RESULTS_DOC, "utf8");
	assert.equal(updateDoc(page, renderTable(readResults())), page, "RESULTS.md holds the table of today's results files");
});
