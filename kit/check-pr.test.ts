import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { bodyHash, checkBody, checklistItems, checklistPreface, checkTitle, type Marker, parseCheck, ruleProblems, withSeeLinks } from "./check-pr.ts";
import { checklistFor } from "./serve.ts";

const BUILD = `c9afd636${"0".repeat(32)}`;
const M: Marker = { agent: "antigravity", runId: "ag-1", group: 3, build: BUILD };
const ITEMS = ["The home page has Room voice.", "Three people hear each other.", "Voice works on mobile data."];

test("checklistItems reads the request's 14 items", () => {
	const items = checklistItems(readFileSync(checklistFor("request"), "utf8"));
	assert.equal(items.length, 14);
	assert.ok(items[0].startsWith("On the first device, the home page has the checkbox Room voice"), items[0]);
	assert.ok(items[0].includes("asks for the microphone first."), "a wrapped item is joined into one line");
	for (const item of items) assert.ok(!item.endsWith("Note:"), item);
});

test("a rendered check parses back", () => {
	const parsed = parseCheck(checkBody(M, ITEMS));
	assert.deepEqual(parsed.marker, M);
	assert.deepEqual(
		parsed.items.map((i) => [i.n, i.text, i.ticked, i.note, i.see]),
		ITEMS.map((text, k) => [k + 1, text, false, "", null]),
	);
	assert.equal(checkTitle(M), "ag-1 group 3: Sam's check of c9afd636");
	assert.equal(checkTitle({ ...M, group: "request" }), "ag-1 request: Sam's check of c9afd636");
});

const edited = (lines: string[], sep = "\n") => [...lines, `<!-- kit: agent=antigravity run=ag-1 stage=3 build=${BUILD} -->`].join(sep);

test("ticks and notes are read with \\r\\n line ends", () => {
	const body = edited(["## ag-1", "", "- [x] 1. One.", "  Note: fine", "- [X] 2. Two.", "  Note:", "- [ ] 3. Three.", "  Note: on 5G nobody heard me"], "\r\n");
	const { items, marker } = parseCheck(body);
	assert.deepEqual(marker, M);
	assert.deepEqual(items.map((i) => i.ticked), [true, true, false]);
	assert.equal(items[2].note, "on 5G nobody heard me");
	assert.equal(items[0].note, "fine");
});

test("a note can run over several lines", () => {
	const { items } = parseCheck(edited(["- [ ] 1. One.", "  Note: the first line", "  and the second", "- [x] 2. Two.", "  Note:"]));
	assert.equal(items[0].note, "the first line and the second");
	assert.equal(items[1].note, "");
});

test("see #N is read in any case", () => {
	const { items } = parseCheck(edited(["- [ ] 1. One.", "  Note: See #12", "- [ ] 2. Two.", "  Note: item #12 broke"]));
	assert.equal(items[0].see, 12);
	assert.equal(items[1].see, null);
});

test("an item without its Note line has note null", () => {
	const { items } = parseCheck(edited(["- [ ] 1. One. it broke on my phone", "- [x] 2. Two.", "  Note:"]));
	assert.equal(items[0].note, null);
	assert.equal(items[0].text, "One. it broke on my phone");
});

test("ruleProblems names each problem", () => {
	const ok = parseCheck(edited(["- [x] 1. One.", "  Note:", "- [x] 2. Two.", "  Note: fine", "- [ ] 3. Three.", "  Note: it broke"]));
	assert.deepEqual(ruleProblems(ok, 3), []);
	const noMarker = { ...ok, marker: null };
	assert.deepEqual(ruleProblems(noMarker, 3), [{ item: null, what: "the hidden kit line is missing" }]);
	const bad = parseCheck(edited(["- [x] 1. One.", "  Note:", "- [ ] 2. Two.", "  Note:", "- [ ] 3. Three."]));
	assert.deepEqual(ruleProblems(bad, 3), [
		{ item: 2, what: "an unticked item needs a reason" },
		{ item: 3, what: "the Note line is missing" },
	]);
	const short = parseCheck(edited(["- [x] 1. One.", "  Note:", "- [x] 2. Two.", "  Note:"]));
	assert.deepEqual(ruleProblems(short, 3), [{ item: null, what: "expected 3 items, found 2" }]);
});

test("withSeeLinks adds the link once", () => {
	const lines = ["## ag-1", "", "- [x] 1. One.", "  Note: fine", "- [ ] 2. Two.", "  Note: it broke", "- [ ] 3. Three.", "  Note: nobody heard me", "  on 5G"];
	for (const sep of ["\n", "\r\n"]) {
		const body = edited(lines, sep);
		const linked = withSeeLinks(body, new Map([[3, 41]]));
		const before = body.split(sep);
		const after = linked.split(sep);
		assert.equal(after.length, before.length);
		assert.equal(after[8], "  on 5G (see #41)");
		for (let k = 0; k < before.length; k++) if (k !== 8) assert.equal(after[k], before[k]);
		assert.equal(withSeeLinks(linked, new Map([[3, 41]])), linked);
		assert.equal(parseCheck(linked).items[2].see, 41);
	}
});

test("bodyHash ignores \\r", () => {
	assert.equal(bodyHash("a\r\nb"), bodyHash("a\nb"));
	assert.notEqual(bodyHash("a"), bodyHash("b"));
	assert.match(bodyHash("a"), /^[0-9a-f]{16}$/);
});

test("a note carried on lines without indentation is kept", () => {
	const body = checkBody(M, ITEMS).replace("- [ ] 2. Three people hear each other.\n  Note:", "- [ ] 2. Three people hear each other.\n  Note: Failed.\nOn 5G the other two never heard me.\n\n  I tried twice.");
	const parsed = parseCheck(body);
	assert.equal(parsed.items.length, 3);
	assert.equal(parsed.items[1].note, "Failed. On 5G the other two never heard me. I tried twice.");
	assert.equal(parsed.items[2].note, "");
	assert.ok(parsed.marker);
	const linked = withSeeLinks(body, new Map([[2, 9]]));
	assert.ok(linked.includes("\n  I tried twice. (see #9)\n"), linked);
	assert.equal(parseCheck(linked).items[1].see, 9);
});

test("the checklist's preface goes into the check, without its title", () => {
	const md = '# Sam\'s check: group 2\n\nAbout 20 minutes.\n\nWithout them, write "off" in the note.\n\n- [ ] Sign-up works.\n  Note:\n';
	assert.equal(checklistPreface(md), 'About 20 minutes.\n\nWithout them, write "off" in the note.');
	const body = checkBody(M, ["Sign-up works."], checklistPreface(md));
	assert.ok(body.includes('Without them, write "off" in the note.'));
	assert.ok(body.indexOf("About 20 minutes.") < body.indexOf("- [ ] 1. Sign-up works."));
	assert.ok(!body.includes("# Sam's check: group 2"));
	assert.equal(parseCheck(body).items.length, 1);
	for (const group of [1, 2, "request"] as const) assert.ok(checklistPreface(readFileSync(checklistFor(group), "utf8")).length > 100, String(group));
});

test("the instructions say to fill the check in under Edit", () => {
	const body = checkBody(M, ITEMS);
	assert.match(body, /choose Edit/);
	assert.match(body, /change `- \[ \]` to `- \[x\]`/);
	assert.match(body, /after `Note:`/);
	const parsed = parseCheck(body);
	assert.equal(parsed.items.length, 3, "the steps aren't read as items");
	assert.ok(parsed.items.every((i) => !i.ticked && i.note === ""));
	assert.ok(parsed.marker);
});
