import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { type Call, type JudgedItem, judgeNotes, JUDGE_MODEL } from "./check-judge.ts";

type Args = Parameters<Call>[0];

/** A stand-in for callModel that records each call and answers with the given rejects. */
function fake(rejects: { item: number; missing: string }[] = []) {
	const calls: Args[] = [];
	const call = (async (args: Args) => {
		calls.push(args);
		return { rejects };
	}) as Call;
	return { call, calls };
}

const item = (n: number, ticked: boolean, note: string | null, extra: Partial<JudgedItem> = {}): JudgedItem => ({
	n,
	text: `Item text ${n}.`,
	ticked,
	note,
	see: null,
	...extra,
});

test("no notes, no call", async () => {
	const f = fake();
	assert.deepEqual(await judgeNotes([item(1, true, ""), item(2, true, "")], f.call), []);
	assert.equal(f.calls.length, 0);
});

test("a see #N is judged with its issue", async () => {
	const f = fake();
	const issue = { number: 12, title: "Voice drops on 5G", body: "On a phone on 5G, the other two never heard me." };
	await judgeNotes([item(1, true, ""), item(2, false, "see #12", { see: 12, issue })], f.call);
	assert.equal(f.calls.length, 1);
	for (const text of ["see #12", "Voice drops on 5G", "never heard me"]) assert.ok(f.calls[0].prompt.includes(text), text);
});

test("the call gets each note and the rules", async () => {
	const f = fake();
	await judgeNotes([item(1, true, "fine"), item(3, false, "broken")], f.call);
	assert.equal(f.calls.length, 1);
	const [args] = f.calls;
	assert.equal(args.model, "claude-sonnet-5-5");
	assert.equal(JUDGE_MODEL, "claude-sonnet-5-5");
	assert.equal(args.effort, "medium");
	for (const text of ["Item 3", "unticked", "broken", "Item 1", "ticked", "fine", "Item text 3."]) assert.ok(args.prompt.includes(text), text);
	assert.equal(args.system, readFileSync(join(import.meta.dirname, "check-judge-prompt.md"), "utf8"));
});

test("unknown and repeated items are dropped", async () => {
	const f = fake([
		{ item: 3, missing: "what you saw" },
		{ item: 3, missing: "again" },
		{ item: 99, missing: "x" },
	]);
	assert.deepEqual(await judgeNotes([item(3, false, "broken")], f.call), [{ item: 3, what: "what you saw" }]);
});

test("a failed call throws", async () => {
	const call = (async () => {
		throw new Error("the service is down");
	}) as Call;
	await assert.rejects(judgeNotes([item(3, false, "broken")], call), /the service is down/);
});

test("the judge accepts off for an item the serve couldn't turn on", () => {
	const prompt = readFileSync(join(import.meta.dirname, "check-judge-prompt.md"), "utf8");
	assert.match(prompt, /"off"/);
	assert.match(prompt, /email or Turnstile/);
});
