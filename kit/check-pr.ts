// The text of Sam's check as a pull request (task #175, design 2026-12-13 section 3): the checklist's items, numbered,
// each with a note line under it, and a hidden line that names the run, the stage and the build. Sam ticks the boxes on
// GitHub and writes his notes; trial:checks reads them back from here. Pure functions: nothing here calls GitHub.
import { createHash } from "node:crypto";
import { fileStem, type Group, parseGroup } from "./group.ts";

/** What the hidden line says: which run, stage and build the check is about. */
export type Marker = { agent: string; runId: string; group: Group; build: string };

/** One item as Sam left it. note is null when the item has no Note line, "" when the line is empty. see is the N of a
 * "see #N" in the note. */
export type CheckItem = { n: number; text: string; ticked: boolean; note: string | null; see: number | null };

/** A reason to reject a submission: an item's number, or null for the whole text. */
export type Problem = { item: number | null; what: string };

const ITEM = /^- \[([ xX])\] (\d+)\. (.*)$/;
const MARKER = /<!-- kit: agent=(\S+) run=(\S+) stage=(\S+) build=([0-9a-f]{40}) -->/;
const SEE = /\bsee #(\d+)\b/i;

/** The items of a file in checklists/: each "- [ ] ..." item joined into one line, without the closing "Note:". */
export function checklistItems(markdown: string): string[] {
	const items: string[] = [];
	let current: string | null = null;
	const close = () => {
		if (current !== null) items.push(current.replace(/\s*Note:\s*$/, "").trim());
		current = null;
	};
	for (const line of markdown.split(/\r?\n/)) {
		if (line.startsWith("- [ ] ")) {
			close();
			current = line.slice(6);
		} else if (current !== null && /^\s+\S/.test(line)) current = `${current} ${line.trim()}`;
		else close();
	}
	close();
	return items;
}

/** The checklist's text for Sam between its title and its first item: how long the check takes, what to open and how. */
export function checklistPreface(markdown: string): string {
	const lines = markdown.split(/\r?\n/);
	const first = lines.findIndex((line) => line.startsWith("- [ ] "));
	return (first < 0 ? lines : lines.slice(0, first))
		.filter((line) => !/^# /.test(line))
		.join("\n")
		.trim();
}

/** Such as "group 3" or "request". */
export const stageName = (group: Group): string => fileStem(group).replace("-", " ");

/** Such as "ag-1 group 3: Sam's check of c9afd636". */
export const checkTitle = (m: Marker): string => `${m.runId} ${stageName(m.group)}: Sam's check of ${m.build.slice(0, 8)}`;

/** The steps at the top of the check. On GitHub's page a box can be clicked but a note can't be typed, so Sam fills
 * the check in under Edit (Sam, 2026-12-13 01:48 UTC). */
export function checkSteps(build: string): string[] {
	return [
		`Build ${build.slice(0, 8)}. Fill this check in under Edit: open the menu (...) at the top right of this description`,
		"and choose Edit. On the page you can click a box, but you can type a note only under Edit.",
		"",
		"1. For each item that works, change `- [ ]` to `- [x]`. A note is optional.",
		"2. For each item that doesn't work, leave `- [ ]` and type after `Note:` what you did and what you saw. Or type",
		'   "see #N" for an issue that already covers it. A note can take several lines.',
		"3. Save, then merge this pull request. Leave the line `<!-- kit: ... -->` at the end as it is.",
		"",
		"The kit reads the check within 15 minutes of the merge. It rejects a missing or unclear note in a comment, and you",
		"edit the text again. When every box is ticked, the kit moves production to this build. When not, it opens an issue",
		'for each reason and adds "see #N" to the note.',
	];
}

/** The pull request's text: the steps for Sam, the checklist's preface, the items numbered from 1 with a note line each,
 * and the hidden line. */
export function checkBody(m: Marker, items: string[], preface = ""): string {
	return [
		`## ${m.runId}, ${stageName(m.group)}: Sam's check`,
		"",
		...checkSteps(m.build),
		"",
		...(preface ? [preface, ""] : []),
		...items.flatMap((text, k) => [`- [ ] ${k + 1}. ${text}`, "  Note:"]),
		"",
		`<!-- kit: agent=${m.agent} run=${m.runId} stage=${String(m.group)} build=${m.build} -->`,
	].join("\n");
}

type Walked = CheckItem & { noteEnd: number | null };

/** Reads the items line by line, keeping where each note ends, for withSeeLinks. */
function walk(lines: string[]): Walked[] {
	const items: Walked[] = [];
	let current: Walked | null = null;
	let inNote = false;
	for (let k = 0; k < lines.length; k++) {
		const line = lines[k];
		const item = line.match(ITEM);
		if (item) {
			current = { n: Number(item[2]), text: item[3], ticked: item[1] !== " ", note: null, see: null, noteEnd: null };
			items.push(current);
			inNote = false;
			const inline = current.text.match(/^(.*?)\s*\bNote:\s*(.*)$/);
			if (inline) {
				current.text = inline[1];
				current.note = inline[2].trim();
				current.noteEnd = k;
				inNote = true;
			}
		} else if (current && /^\s+\S/.test(line)) {
			const trimmed = line.trim();
			if (!inNote && trimmed.startsWith("Note:")) {
				current.note = trimmed.slice(5).trim();
				current.noteEnd = k;
				inNote = true;
			} else if (inNote) {
				current.note = `${current.note} ${trimmed}`.trim();
				current.noteEnd = k;
			} else current.text = `${current.text} ${trimmed}`;
		} else if (current && inNote && !MARKER.test(line)) {
			// GitHub's editor starts a new line without the indent, and a blank line can split a note into paragraphs. The
			// page still shows them under the item, so the note runs on to the next item or the hidden line.
			if (line.trim() !== "") {
				current.note = `${current.note} ${line.trim()}`.trim();
				current.noteEnd = k;
			}
		} else {
			current = null;
			inNote = false;
		}
	}
	for (const i of items) {
		const see = i.note?.match(SEE);
		i.see = see ? Number(see[1]) : null;
	}
	return items;
}

/** The hidden line and the items, as Sam left them. Reads \r\n and \n alike. */
export function parseCheck(body: string): { marker: Marker | null; items: CheckItem[] } {
	const m = body.match(MARKER);
	const group = m ? parseGroup(m[3]) : null;
	const marker = m && group !== null ? { agent: m[1], runId: m[2], group, build: m[4] } : null;
	return { marker, items: walk(body.split(/\r?\n/)).map(({ noteEnd: _, ...item }) => item) };
}

/** What code can check before the model reads the notes: the hidden line, the number of items, every Note line, and a
 * reason under every unticked item. */
export function ruleProblems(parsed: { marker: Marker | null; items: CheckItem[] }, expected: number): Problem[] {
	const problems: Problem[] = [];
	if (!parsed.marker) problems.push({ item: null, what: "the hidden kit line is missing" });
	if (parsed.items.length !== expected) problems.push({ item: null, what: `expected ${expected} items, found ${parsed.items.length}` });
	for (const i of parsed.items) {
		if (i.note === null) problems.push({ item: i.n, what: "the Note line is missing" });
		else if (!i.ticked && i.note === "") problems.push({ item: i.n, what: "an unticked item needs a reason" });
	}
	return problems;
}

/** Adds " (see #N)" at the end of each named item's note, once; every other line stays as it was. */
export function withSeeLinks(body: string, links: Map<number, number>): string {
	const sep = body.includes("\r\n") ? "\r\n" : "\n";
	const lines = body.split(sep);
	for (const i of walk(lines)) {
		const issue = links.get(i.n);
		if (issue === undefined || i.noteEnd === null || i.note?.includes(`(see #${issue})`)) continue;
		lines[i.noteEnd] = `${lines[i.noteEnd].trimEnd()} (see #${issue})`;
	}
	return lines.join(sep);
}

/** A short fingerprint of the text, the same with \r\n or \n line ends. */
export const bodyHash = (body: string): string => createHash("sha256").update(body.replace(/\r\n/g, "\n")).digest("hex").slice(0, 16);
