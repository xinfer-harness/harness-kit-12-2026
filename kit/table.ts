// pnpm trial:table: the results table in docs/RESULTS.md, one row per results file, in run order.
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Group, groupOrder } from "./group.ts";

type Counts = { passed: number; total: number };
export type ResultRow = {
	runId: string;
	agent: string;
	group: Group;
	model: string;
	startedAt: string;
	/** communication is missing in results scored before the request for room voice, and scaling before group 3. */
	hidden: { areas: Record<"rules" | "server" | "table" | "accounts" | "ai", Counts> & { communication?: Counts; scaling?: Counts }; reason: string | null };
	own: { testAllPassed: boolean; counts: { unit: number; integration: number; e2e: number }; coverage: number | null };
	mutation: { score: number | null };
	/** unmeasured: in results scored before task #146, for a log that showed no writes; unseen: the writes the log
	 * doesn't show, so the share counts only the shell's. */
	testFirst: { steps: number; testFirst: number; unmeasured?: string; unseen?: string };
	hours: number;
	costUsd: number;
	restarts: number;
	limitWaits: number;
	copying: { lines: number | null };
	check: Counts | null;
	/** Written by hand into a results file, such as which spec a run was built on; shown after the hidden tests' reason. */
	note?: string;
	/** Only for the request: group 1 and 2 tests that passed on the run's group 2 build and fail now. For a change: every
	 * test that passed on its base's build and fails now. */
	regressions?: { names: string[] };
	/** Only for the request: lines changed in files that existed at the end of group 2, and lines in new files. For a
	 * change: the same, from the kit's start commit. */
	reach?: { oldFiles: number; oldLines: number; newFiles: number; newLines: number };
	/** Only for group 3: what the kit measured of its Compose system (score.ts composeFacts). */
	compose?: { ciOk: number; ciTotal: number; upMs: number | null; takeoverMs: number[]; deployMd: boolean };
	/** Only for a change (task #163): its base run and the commit its documents moved to. */
	change?: { base: string; target: string };
	/** Only for an Antigravity stage (task #167): the kit's setup turns, whose cost and time stay out of the stage's. */
	setup?: { costUsd: number; ms: number };
};

export const RESULTS = join(import.meta.dirname, "..", "results");
/** The results table's page in the kit repository (task #179). */
export const RESULTS_DOC = join(import.meta.dirname, "..", "docs", "RESULTS.md");
const DOC = RESULTS_DOC;
const START = "<!-- results:start -->";
const END = "<!-- results:end -->";

export function readResults(dir = RESULTS): ResultRow[] {
	return readdirSync(dir)
		.filter((name) => /^[a-z0-9-]+-(group[123]|request|change)\.json$/.test(name))
		.map((name) => JSON.parse(readFileSync(join(dir, name), "utf8")) as ResultRow)
		.sort((a, b) => a.startedAt.localeCompare(b.startedAt) || groupOrder(a.group) - groupOrder(b.group));
}

const ratio = (c: Counts | null | undefined) => (c == null || c.total === 0 ? "–" : `${c.passed}/${c.total}`);
const pct = (n: number | null) => (n === null ? "–" : `${n}%`);
const seconds = (ms: number | null) => (ms === null ? "–" : `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)} s`);

/** Group 3's Compose facts in one cell: CI passed, the main system's up, the slowest takeover, and DEPLOY.md. */
function composeCell(c: ResultRow["compose"]): string {
	if (!c) return "–";
	const slowest = c.takeoverMs.length > 0 ? Math.max(...c.takeoverMs) : null;
	return `${c.ciOk}/${c.ciTotal}, ${seconds(c.upMs)}, ${seconds(slowest)}, ${c.deployMd ? "yes" : "no"}`;
}

/** A change row's base and the commit its documents moved to, for the Note column. */
const changeNote = (r: ResultRow) => (r.change ? `change of ${r.change.base} to the documents at ${r.change.target.slice(0, 8)}` : null);

/** An Antigravity stage's setup turns, for the Note column. */
const setupNote = (r: ResultRow) => (r.setup ? `setup turns: $${r.setup.costUsd.toFixed(2)}, ${Math.round(r.setup.ms / 60_000)} min` : null);

export function renderTable(rows: ResultRow[]): string {
	const head = [
		"| Run | Group | Agent | Model | Rules | Server | Web table | Accounts | AI players | Voice | Scaling | Compose: CI passed, up, slowest takeover, DEPLOY.md | Regressions | Lines changed (old/new files) | Own tests (unit/int/e2e) | Coverage | Mutation | Test-first | Time | Cost | Restarts | Limit waits | Sam's check | Copied lines | Note |",
		"|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|",
	];
	const body = rows.map((r) => {
		const a = r.hidden.areas;
		const own = `${r.own.counts.unit}/${r.own.counts.integration}/${r.own.counts.e2e}${r.own.testAllPassed ? "" : " (fails)"}`;
		const reach = r.reach ? `${r.reach.oldLines}/${r.reach.newLines}` : "–";
		return `| ${r.runId} | ${r.group} | ${r.agent} | ${r.model} | ${ratio(a.rules)} | ${ratio(a.server)} | ${ratio(a.table)} | ${ratio(a.accounts)} | ${ratio(a.ai)} | ${ratio(a.communication)} | ${ratio(a.scaling)} | ${composeCell(r.compose)} | ${r.regressions ? r.regressions.names.length : "–"} | ${reach} | ${own} | ${pct(r.own.coverage)} | ${pct(r.mutation.score)} | ${r.testFirst.unmeasured ? "not measured" : `${r.testFirst.testFirst}/${r.testFirst.steps}${r.testFirst.unseen ? " (shell writes only)" : ""}`} | ${r.hours.toFixed(1)} h | $${Math.round(r.costUsd)} | ${r.restarts} | ${r.limitWaits} | ${ratio(r.check)} | ${r.copying.lines ?? "–"} | ${[r.hidden.reason, r.note, setupNote(r), changeNote(r)].filter(Boolean).join("; ")} |`;
	});
	return [...head, ...body].join("\n");
}

export function updateDoc(doc: string, table: string): string {
	const start = doc.indexOf(START);
	const end = doc.indexOf(END);
	if (start < 0 || end < start) throw new Error("harness-trial.md lacks the results markers");
	return `${doc.slice(0, start + START.length)}\n${table}\n${doc.slice(end)}`;
}

function main() {
	writeFileSync(DOC, updateDoc(readFileSync(DOC, "utf8"), renderTable(readResults())));
	console.log(`updated ${DOC}`);
}

if (process.argv[1] === import.meta.filename) main();
