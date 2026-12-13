import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { AcApi, AcUsage } from "./ac-client.ts";
import { type AcDeps, runAgentCore } from "./agentcore.ts";
import { type Bars, missedBars } from "./bars.ts";
import { messages, restartMessage } from "./claude-code.ts";
import { LIMITS, type Limits, type RunFolder } from "./run-folder.ts";

const met: Bars = { met: true, misses: [], failed: [], outputEnd: [], coverage: 0.9, counts: { unit: 1, integration: 1, e2e: 1 } };
const missed = (): Bars => ({ ...missedBars("coverage 50% is under 80%"), failed: ["rules > a bomb beats a straight"] });
const unchecked = (): Bars => ({ ...missedBars("the kit couldn't read the sandbox"), unchecked: "the kit couldn't read the sandbox" });
const { instruction, continueMessage } = messages();
const HOUR = 3_600_000;
const FIVE_MINUTES = 300_000;

/** One turn of the fake: a stop reason (after a tool call and some usage, if given); a hang until the kit aborts (after
 * some usage, if given); a stream that drops after its usage; or a call that throws an AWS error by name. */
type Turn = { stop: string; tool?: boolean; usage?: Partial<AcUsage> } | { hang: true; usage?: Partial<AcUsage> } | { drop: true } | { throws: string; message?: string };

function fakeApi(turns: Turn[], metric: AcUsage | null = null) {
	const sent: { sessionId: string; text: string; system: string }[] = [];
	const stops: string[] = [];
	const events: string[] = [];
	const meta = (u: Partial<AcUsage> = {}) => ({
		metadata: { usage: { inputTokens: u.inputTokens ?? 0, outputTokens: u.outputTokens ?? 0, cacheReadInputTokens: u.cacheReadTokens ?? 0, cacheWriteInputTokens: u.cacheWriteTokens ?? 0 } },
	});
	const aborted = (signal: AbortSignal) => new Promise<void>((r) => (signal.aborted ? r() : signal.addEventListener("abort", () => r(), { once: true })));
	const api: AcApi = {
		async invoke({ sessionId, text, system, signal }) {
			sent.push({ sessionId, text, system });
			events.push(`invoke ${sessionId}`);
			const turn = turns.shift() ?? { stop: "end_turn" };
			if ("throws" in turn) throw Object.assign(new Error(turn.message ?? turn.throws), { name: turn.throws });
			return (async function* () {
				yield { messageStart: { role: "assistant" } };
				if ("drop" in turn) {
					yield meta({ inputTokens: 10 });
					throw new Error("socket hang up");
				}
				if ("hang" in turn) {
					if (turn.usage) yield meta(turn.usage);
					await aborted(signal);
					throw Object.assign(new Error("aborted"), { name: "AbortError" });
				}
				if (turn.tool) {
					yield { contentBlockStart: { contentBlockIndex: 0, start: { toolUse: { toolUseId: "t1", name: "shell" } } } };
					yield { contentBlockDelta: { contentBlockIndex: 0, delta: { toolUse: { input: '{"command":"ls"}' } } } };
					yield { contentBlockStop: { contentBlockIndex: 0 } };
				}
				if (turn.stop === "error") {
					yield { internalServerException: { message: "the model call failed" } };
					return;
				}
				yield { messageStop: { stopReason: turn.stop } };
				yield meta(turn.usage);
			})();
		},
		async command() {
			return { stdout: "", stderr: "", exitCode: 0 };
		},
		async stopSession(id) {
			stops.push(id);
			events.push(`stop ${id}`);
		},
		async profileTokens() {
			return metric;
		},
	};
	return { api, sent, stops, events };
}

function setup(turns: Turn[], o: { bars?: Bars[]; metric?: AcUsage | null; timeUp?: boolean; limits?: Limits } = {}) {
	const fake = fakeApi(turns, o.metric ?? null);
	const base = mkdtempSync(join(tmpdir(), "agentcore-"));
	const folder: RunFolder = { runId: "ac-t", group: 1, dir: base, repo: join(base, "repo"), remote: join(base, "remote.git"), config: join(base, "config"), logs: join(base, "logs") };
	let now = 0;
	const sleeps: number[] = [];
	const loads: string[] = [];
	const pulls: string[] = [];
	const told: string[] = [];
	const queue = [...(o.bars ?? [met])];
	let barsCalls = 0;
	const deps: AcDeps = {
		api: fake.api,
		system: "the instructions and the note",
		async load(id) {
			loads.push(id);
		},
		async pull(id) {
			pulls.push(id);
			fake.events.push(`pull ${id}`);
			return "a".repeat(40);
		},
		clock: { now: () => now },
		// Waits of the kit's own (errors, bars) pass at once on the fake clock. The stage's time limit, hours long,
		// waits for the turn to end, unless the test lets the time run out.
		async sleep(ms, signal) {
			if (ms > 2 * FIVE_MINUTES) {
				if (o.timeUp) {
					now += ms;
					return;
				}
				await new Promise<void>((r) => (signal?.aborted ? r() : signal?.addEventListener("abort", () => r(), { once: true })));
				return;
			}
			sleeps.push(ms);
			now += ms;
		},
		async bars() {
			barsCalls++;
			fake.events.push("bars");
			return queue.length > 1 ? (queue.shift() as Bars) : queue[0];
		},
		say: (t) => told.push(t),
	};
	const run = () => runAgentCore(folder, o.limits ?? LIMITS[1], deps);
	return { ...fake, folder, deps, run, sleeps, loads, pulls, told, barsCalls: () => barsCalls };
}

test("bars met after the first turn end the stage with the goal", async () => {
	const t = setup([{ stop: "end_turn", tool: true }]);
	const r = await t.run();
	assert.equal(r.stoppedBy, "goal");
	assert.equal(r.restarts, 0);
	assert.equal(r.errors, 0);
	assert.equal(t.loads.length, 1);
	assert.deepEqual(
		t.sent.map((s) => s.text),
		[instruction],
	);
	assert.equal(t.sent[0].system, "the instructions and the note");
	assert.deepEqual(r.sessionIds, [t.sent[0].sessionId]);
	assert.deepEqual(r.bars, [met]);
	// The commits come in before the bars are checked.
	assert.ok(t.events.indexOf(`pull ${t.sent[0].sessionId}`) < t.events.indexOf("bars"));
	const lines = readFileSync(r.log, "utf8").trim().split("\n").map((l) => JSON.parse(l));
	assert.ok(lines.some((l) => l.type === "tool_use" && l.name === "shell"));
	assert.ok(lines.some((l) => l.type === "stop" && l.stopReason === "end_turn"));
	assert.equal(r.log, join(t.folder.logs, "run-group-1.jsonl"));
});

test("a missed bar sends the restart message on the same session", async () => {
	const t = setup([{ stop: "end_turn" }, { stop: "end_turn" }], { bars: [missed(), met] });
	const r = await t.run();
	assert.equal(r.stoppedBy, "goal");
	assert.equal(r.restarts, 1);
	assert.equal(t.sent[1].text, restartMessage(continueMessage, missed()));
	assert.equal(t.sent[1].sessionId, t.sent[0].sessionId);
	assert.equal(t.loads.length, 1);
});

for (const stop of ["max_iterations_exceeded", "timeout_exceeded", "max_tokens", "max_output_tokens_exceeded"])
	test(`${stop} sends the continue message at once`, async () => {
		const t = setup([{ stop }, { stop: "end_turn" }]);
		const r = await t.run();
		assert.equal(r.stoppedBy, "goal");
		assert.equal(t.barsCalls(), 1);
		assert.deepEqual(t.sleeps, []);
		assert.equal(r.errors, 0);
		assert.equal(r.restarts, 0);
		assert.equal(t.sent[1].text, continueMessage);
		assert.equal(t.sent[1].sessionId, t.sent[0].sessionId);
	});

for (const stop of ["model_context_window_exceeded", "malformed_model_output", "malformed_tool_use", "content_filtered", "error"])
	test(`${stop} is an error: a 5-minute wait, then the continue message`, async () => {
		const t = setup([{ stop }, { stop: "end_turn" }]);
		const r = await t.run();
		assert.equal(r.stoppedBy, "goal");
		assert.equal(r.errors, 1);
		assert.equal(r.restarts, 0);
		assert.deepEqual(t.sleeps, [FIVE_MINUTES]);
		assert.equal(t.barsCalls(), 1);
		assert.equal(t.sent[1].text, continueMessage);
	});

test("a sixth error in a row stops the stage with that error", async () => {
	const t = setup(Array.from({ length: 6 }, () => ({ stop: "malformed_tool_use" })));
	await assert.rejects(t.run(), /malformed_tool_use/);
	assert.equal(t.sleeps.length, 5);
});

test("a tool call between errors starts the count again", async () => {
	const five = () => Array.from({ length: 5 }, () => ({ stop: "malformed_tool_use" }));
	// The turn with the tool call ends in an error too: it is the first of a new count, so four more make five.
	const t = setup([...five(), { stop: "malformed_tool_use", tool: true }, ...five().slice(1), { stop: "end_turn" }]);
	const r = await t.run();
	assert.equal(r.stoppedBy, "goal");
	assert.equal(r.errors, 10);
	const six = setup([...five(), { stop: "malformed_tool_use", tool: true }, ...five()]);
	await assert.rejects(six.run(), /malformed_tool_use/);
});

test("an access refusal stops the stage at once", async () => {
	const t = setup([{ throws: "AccessDeniedException" }]);
	await assert.rejects(t.run(), /AccessDenied/);
	assert.deepEqual(t.sleeps, []);
});

test("a billing refusal stops the stage at once", async () => {
	const t = setup([{ throws: "ValidationException", message: "The account's billing is suspended" }]);
	await assert.rejects(t.run(), /billing/);
	assert.deepEqual(t.sleeps, []);
});

test("a throttled call waits, then sends the same message again", async () => {
	const t = setup([{ throws: "ThrottlingException" }, { stop: "end_turn" }]);
	const r = await t.run();
	assert.equal(r.errors, 1);
	assert.deepEqual(t.sleeps, [FIVE_MINUTES]);
	assert.deepEqual(
		t.sent.map((s) => s.text),
		[instruction, instruction],
	);
});

test("a dropped stream stops the session, then continues on the same id", async () => {
	const t = setup([{ drop: true }, { stop: "end_turn" }]);
	const r = await t.run();
	const id = t.sent[0].sessionId;
	assert.equal(t.sent[1].sessionId, id);
	assert.equal(t.sent[1].text, continueMessage);
	assert.ok(t.events.indexOf(`stop ${id}`) < t.events.lastIndexOf(`invoke ${id}`));
	assert.equal(r.errors, 1);
	assert.equal(r.restarts, 0);
	assert.equal(r.stoppedBy, "goal");
});

test("a gone session resumes once, then restarts from the mirror", async () => {
	const t = setup([{ throws: "ResourceNotFoundException" }, { throws: "ResourceNotFoundException" }, { stop: "end_turn" }], { bars: [missed(), met] });
	const r = await t.run();
	const [a, b] = r.sessionIds;
	assert.equal(r.sessionIds.length, 2);
	assert.notEqual(a, b);
	assert.deepEqual(t.loads, [a, b]);
	assert.deepEqual(
		t.sent.map((s) => [s.sessionId, s.text]),
		[
			[a, instruction],
			[a, instruction],
			[b, instruction],
		],
	);
	// The bars are checked on what the gone session pushed before the new one starts.
	assert.ok(t.events.indexOf(`pull ${a}`) < t.events.indexOf(`invoke ${b}`));
	assert.equal(r.restarts, 1);
	assert.equal(r.stoppedBy, "goal");
});

test("the time limit stops the session and ends with time", async () => {
	const t = setup([{ hang: true }], { timeUp: true });
	const r = await t.run();
	const id = t.sent[0].sessionId;
	assert.equal(r.stoppedBy, "time");
	assert.deepEqual(t.stops, [id]);
	assert.ok(t.events.indexOf(`stop ${id}`) < t.events.indexOf(`pull ${id}`));
	assert.equal(t.barsCalls(), 0);
	assert.ok(r.activeMs >= LIMITS[1].hours * HOUR);
});

test("the cost limit stops the stage", async () => {
	const t = setup([{ hang: true, usage: { inputTokens: 2e6 } }], { limits: { hours: 1, usd: 1, restarts: 3 } });
	const r = await t.run();
	const id = t.sent[0].sessionId;
	assert.equal(r.stoppedBy, "cost");
	assert.deepEqual(t.stops, [id]);
	assert.ok(t.events.indexOf(`stop ${id}`) < t.events.indexOf(`pull ${id}`));
	assert.equal(r.costUsd, 2);
});

test("CloudWatch's larger count sets the cost", async () => {
	const metric = { inputTokens: 3e6, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
	const t = setup([{ stop: "end_turn", usage: { inputTokens: 1e6 } }], { metric });
	const r = await t.run();
	assert.equal(r.costUsd, 3);
	assert.equal(r.reportedCostUsd, 3);
});

test("without a CloudWatch reading the stream's count is the cost", async () => {
	const t = setup([{ stop: "end_turn", usage: { inputTokens: 1e6, outputTokens: 1e6 } }]);
	const r = await t.run();
	assert.equal(r.costUsd, 4);
	assert.equal(r.reportedCostUsd, 4);
});

test("bars that can't be checked wait without a restart", async () => {
	const t = setup([{ stop: "end_turn" }], { bars: [unchecked(), unchecked(), met] });
	const r = await t.run();
	assert.equal(r.stoppedBy, "goal");
	assert.equal(r.errors, 2);
	assert.equal(r.restarts, 0);
	assert.deepEqual(t.sleeps, [FIVE_MINUTES, FIVE_MINUTES]);
	assert.equal(t.sent.length, 1);
});

test("the restart cap ends the stage", async () => {
	const t = setup([], { bars: [missed()] });
	const r = await t.run();
	assert.equal(r.stoppedBy, "restarts");
	assert.equal(r.restarts, LIMITS[1].restarts);
	assert.equal(r.bars.length, LIMITS[1].restarts + 1);
});
