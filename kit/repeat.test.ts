// Tests for repeat.ts that need no git box: the new run's id, the arguments, and the stages a repeat refuses.
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { prepareRepeat, repeatArgs, repeatRunId } from "./repeat.ts";

test("a repeat of oa-3 is oa-3r, then oa-3r2 when oa-3r exists", () => {
	assert.equal(
		repeatRunId("oa-3", () => false),
		"oa-3r",
	);
	assert.equal(
		repeatRunId("oa-3", (id) => id === "oa-3r"),
		"oa-3r2",
	);
	assert.equal(
		repeatRunId("oa-3", (id) => id === "oa-3r" || id === "oa-3r2"),
		"oa-3r3",
	);
});

test("the arguments are an agent the kit runs, a base and group 2 or 3", () => {
	assert.deepEqual(repeatArgs(["openai-agents", "oa-3", "3"]), { agent: "openai-agents", base: "oa-3", stage: 3 });
	assert.deepEqual(repeatArgs(["plain-claude-code", "cc-9", "2"]), { agent: "plain-claude-code", base: "cc-9", stage: 2 });
	assert.throws(() => repeatArgs(["openai-agents", "oa-3"]), /usage: pnpm trial:repeat <agent> <base> <2\|3>/);
	assert.throws(() => repeatArgs(["openai-agents", "oa-3", "1"]), /group 2 or group 3/);
	assert.throws(() => repeatArgs(["openai-agents", "oa-3", "request"]), /group 2 or group 3/);
	assert.throws(() => repeatArgs(["openai-agents", "oa-3", "change"]), /group 2 or group 3/);
	assert.throws(() => repeatArgs(["agentcore", "ac-1", "3"]), /plain-claude-code, managed-agents or openai-agents/);
});

test("a repeat of group 1, the request or a change is refused before anything is made", async () => {
	const root = mkdtempSync(join(tmpdir(), "runs-"));
	for (const stage of [1, "request", "change"] as const) {
		await assert.rejects(prepareRepeat({ agent: "openai-agents", base: "oa-3", runId: "oa-3r", stage }, { root }), /group 2 or group 3/);
	}
});

test("a base without a finished stage before the repeated one is refused", async () => {
	const root = mkdtempSync(join(tmpdir(), "runs-"));
	await assert.rejects(prepareRepeat({ agent: "openai-agents", base: "oa-9", runId: "oa-9r", stage: 3 }, { root }), /no finished request of openai-agents\/oa-9/);
});
