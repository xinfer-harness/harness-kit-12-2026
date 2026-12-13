// The model's half of qualifying Sam's check (task #175, design 2026-12-13 section 4 step 2): one call reads every
// note, with the issue a "see #N" names, and rejects the items whose notes can't be understood. Code has already
// rejected missing notes (check-pr.ts ruleProblems). The call is injected, so tests never make a real one.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { callModel } from "../lib/model.ts";
import type { CheckItem, Problem } from "./check-pr.ts";

export const JUDGE_MODEL = "claude-sonnet-5-5";
const JUDGE_TIMEOUT_MS = 3 * 60_000;
const PROMPT_FILE = join(import.meta.dirname, "check-judge-prompt.md");

export type Call = typeof callModel;

/** An item, with the issue its "see #N" names (Sam, 00:43 UTC: the issue is appended for the judge). */
export type JudgedItem = CheckItem & { issue?: { number: number; title: string; body: string } };

const SCHEMA = {
	type: "object",
	properties: {
		rejects: {
			type: "array",
			items: {
				type: "object",
				properties: { item: { type: "integer" }, missing: { type: "string" } },
				required: ["item", "missing"],
				additionalProperties: false,
			},
		},
	},
	required: ["rejects"],
	additionalProperties: false,
};

const toJudge = (i: JudgedItem): boolean => (i.note !== null && i.note !== "") || i.issue !== undefined;

function itemText(i: JudgedItem): string {
	const lines = [`Item ${i.n}, ${i.ticked ? "ticked" : "unticked"}: ${i.text}`, `Note: ${i.note ?? ""}`];
	if (i.issue) lines.push(`Issue #${i.issue.number}: ${i.issue.title}`, i.issue.body);
	return lines.join("\n");
}

/** The items whose notes the model can't understand, each with one sentence on what is missing. No call when there is
 * no note to judge. A failed call throws, and the caller tries again later. */
export async function judgeNotes(items: JudgedItem[], call: Call = callModel): Promise<Problem[]> {
	const judged = items.filter(toJudge);
	if (judged.length === 0) return [];
	const reply = await call<{ rejects: { item: number; missing: string }[] }>({
		model: JUDGE_MODEL,
		effort: "medium",
		system: readFileSync(PROMPT_FILE, "utf8"),
		prompt: `Sam's notes, one item per block:\n\n${judged.map(itemText).join("\n\n")}`,
		schema: SCHEMA,
		timeoutMs: JUDGE_TIMEOUT_MS,
	});
	const known = new Set(judged.map((i) => i.n));
	const problems: Problem[] = [];
	for (const r of reply.rejects) {
		if (!known.has(r.item) || problems.some((p) => p.item === r.item)) continue;
		problems.push({ item: r.item, what: r.missing });
	}
	return problems;
}
