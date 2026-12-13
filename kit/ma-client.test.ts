import assert from "node:assert/strict";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type Anthropic from "@anthropic-ai/sdk";
import { ensureSetup, maClient, followTurn, type MaApi, type MaEvent, type SessionStatus } from "./ma-client.ts";

const ev = (id: string, type = "agent.message", extra: Partial<MaEvent> = {}): MaEvent => ({ id, type, processed_at: "2026-12-11T00:00:00Z", ...extra });
const idle = (id: string, stop: string, extra: Record<string, unknown> = {}): MaEvent => ev(id, "session.status_idle", { stop_reason: { type: stop, ...extra } });

/** One stream: its events, then it ends; or it fails when opened; or it stays open until the kit closes it, as a
 * stream does with the server's heartbeats; or it fails after its events, as a dropped connection does. */
type Open = MaEvent[] | { fails: string } | { events: MaEvent[]; staysOpen: true } | { events: MaEvent[]; drops: string };

/** A fake whose streams, histories and statuses are given in order, one per call. It records every stream's signal,
 * so a test can check that the kit closed each one. */
function fake(opens: Open[], histories: MaEvent[][] = [], statuses: SessionStatus[] = []) {
	const signals: AbortSignal[] = [];
	const confirmed: string[] = [];
	const statusCalls: number[] = [];
	const afters: (string | undefined)[] = [];
	const api: MaApi = {
		async createSession() {
			return "sesn_1";
		},
		async stream(_id, signal) {
			signals.push(signal);
			const open = opens.shift() ?? [];
			if (!Array.isArray(open) && "fails" in open) throw new Error(open.fails);
			return (async function* (): AsyncIterable<MaEvent> {
				if (Array.isArray(open)) {
					yield* open;
					return;
				}
				yield* open.events;
				if ("drops" in open) throw new Error(open.drops);
				await new Promise<void>((r) => (signal.aborted ? r() : signal.addEventListener("abort", () => r(), { once: true })));
			})();
		},
		async *history(_id, after) {
			afters.push(after);
			yield* histories.shift() ?? [];
		},
		async sessionsSince() {
			return [];
		},
		async status() {
			statusCalls.push(1);
			return statuses.shift() ?? "idle";
		},
		async confirm(_id, eventId) {
			confirmed.push(eventId);
		},
		async send() {},
		async interrupt() {},
		async usage() {
			return { listCostCents: 0, activeSeconds: 0 };
		},
	};
	return { api, signals, confirmed, statusCalls, afters };
}

/** Follows one turn. A wait between opens passes at once. A timer, a sleep with a signal, passes after one turn of the
 * event loop, so events a stream already holds come first, as they would before a real minute ran out. The waits it
 * asked for are kept. */
async function follow(api: MaApi, seen = new Set<string>(), signal?: AbortSignal) {
	const got: string[] = [];
	const waits: number[] = [];
	const result = await followTurn(api, "sesn_1", seen, (e) => got.push(e.id ?? "?"), {
		sleep: async (ms, signal) => {
			waits.push(ms);
			if (signal) await new Promise((r) => setImmediate(r));
		},
		signal,
	});
	return { result, got, waits };
}

test("followTurn ends on an idle with end_turn", async () => {
	const { result, got } = await follow(fake([[ev("1"), ev("2"), idle("3", "end_turn"), ev("4")]]).api);
	assert.deepEqual(result, { stop: "end_turn", error: null });
	assert.deepEqual(got, ["1", "2", "3"]);
});

test("followTurn keeps going past an idle with requires_action", async () => {
	const { result, got } = await follow(fake([[ev("1"), idle("2", "requires_action", { event_ids: [] }), ev("3", "session.status_running"), idle("4", "end_turn")]]).api);
	assert.deepEqual(result, { stop: "end_turn", error: null });
	assert.deepEqual(got, ["1", "2", "3", "4"]);
});

test("a tool call that waits on the kit is allowed, as the agent's always_allow policy would", async () => {
	const f = fake([[idle("1", "requires_action", { event_ids: ["sevt_a", "sevt_b"] }), ev("2", "session.status_running"), idle("3", "end_turn")]]);
	const { result } = await follow(f.api);
	assert.deepEqual(f.confirmed, ["sevt_a", "sevt_b"]);
	assert.equal(result.stop, "end_turn");
});

test("a requires_action that nothing resolves, on a stream that stays open, gives requires_action", async () => {
	const opens: Open[] = Array.from({ length: 8 }, (_, n) => ({ events: n === 0 ? [idle("1", "requires_action", { event_ids: [] })] : [], staysOpen: true as const }));
	const f = fake(opens, [], ["idle", "idle", "idle", "idle", "idle"]);
	const { result, waits } = await follow(f.api);
	assert.deepEqual(result, { stop: "requires_action", error: null });
	assert.ok(waits.includes(60_000), "the kit waits a minute on an open stream before it checks the session");
	assert.ok(f.signals.every((s) => s.aborted), "every stream was closed");
});

test("a stream that ends early is opened again, and the history fills the gap without repeats", async () => {
	const f = fake([[ev("1"), ev("2")], [ev("3"), idle("4", "end_turn")]], [[], [ev("1"), ev("2"), ev("3")]]);
	const { result, got } = await follow(f.api);
	assert.deepEqual(result, { stop: "end_turn", error: null });
	assert.deepEqual(got, ["1", "2", "3", "4"]);
});

test("a stream opened again reads the history only from the last event it saw", async () => {
	const at = (s: number) => `2026-12-11T00:00:0${s}Z`;
	const f = fake([[ev("1", "agent.message", { processed_at: at(1) }), ev("2", "agent.message", { processed_at: at(2) })], [idle("3", "end_turn")]], [[], []]);
	const { got } = await follow(f.api);
	assert.deepEqual(got, ["1", "2", "3"]);
	assert.deepEqual(f.afters, [undefined, at(2)]);
});

test("history events with processed_at null are skipped", async () => {
	const f = fake([[], [idle("9", "end_turn")]], [[], [ev("5", "user.message", { processed_at: null }), ev("6")]], ["running"]);
	const { got } = await follow(f.api);
	assert.deepEqual(got, ["6", "9"]);
});

test("a terminated status ends the turn", async () => {
	const { result } = await follow(fake([[ev("1"), ev("2", "session.status_terminated")]]).api);
	assert.deepEqual(result, { stop: "terminated", error: null });
});

test("budget_reached and retries_exhausted end the turn with their reason", async () => {
	assert.equal((await follow(fake([[idle("1", "budget_reached")]]).api)).result.stop, "budget_reached");
	assert.equal((await follow(fake([[idle("1", "retries_exhausted")]]).api)).result.stop, "retries_exhausted");
});

test("the turn's last session error comes back with its stop", async () => {
	const error = ev("1", "session.error", { error: { type: "tool_use_limit_reached_error", message: "100 rounds" } });
	const { result } = await follow(fake([[error, idle("2", "retries_exhausted")]]).api);
	assert.deepEqual(result, { stop: "retries_exhausted", error: "tool_use_limit_reached_error" });
});

test("events seen in an earlier turn aren't handed on again", async () => {
	const f = fake([[ev("1"), idle("2", "end_turn")], [ev("1"), idle("2", "end_turn"), ev("3"), idle("4", "end_turn")]]);
	const seen = new Set<string>();
	const first = await follow(f.api, seen);
	const second = await follow(f.api, seen);
	assert.equal(second.result.stop, "end_turn");
	assert.deepEqual([...first.got, ...second.got], ["1", "2", "3", "4"]);
});

test("quiet streams while the session is still running don't end the turn", async () => {
	const f = fake([[], [], [], [], [], [], [idle("9", "end_turn")]], [], ["running", "running", "running", "rescheduling", "running", "running"]);
	const { result, waits } = await follow(f.api);
	assert.equal(result.stop, "end_turn");
	assert.equal(f.statusCalls.length, 6);
	assert.ok(waits.length === 6 && waits.every((ms) => ms >= 1000 && ms <= 30_000), "it waits between quiet opens, at most 30 seconds");
});

test("a session that stays idle with no new idle event ends the turn after five checks", async () => {
	const f = fake([[], [], [], [], [], []], [], ["idle", "idle", "idle", "idle", "idle"]);
	assert.deepEqual((await follow(f.api)).result, { stop: "end_turn", error: null });
	assert.equal(f.statusCalls.length, 5);
});

test("a stream that drops after new events is opened again at once, however often", async () => {
	const opens: Open[] = Array.from({ length: 8 }, (_, n) => ({ events: [ev(`w${n}`)], drops: "terminated: other side closed" }));
	const f = fake([...opens, [idle("9", "end_turn")]]);
	const { result, waits } = await follow(f.api);
	assert.equal(result.stop, "end_turn");
	assert.deepEqual(waits, [], "no wait after a drop that brought events");
});

test("six opens in a row that fail with nothing new give the error to the caller", async () => {
	const f = fake(Array.from({ length: 6 }, () => ({ fails: "Could not resolve host: api.anthropic.com" })));
	await assert.rejects(follow(f.api), /Could not resolve host/);
	assert.equal(f.signals.length, 6);
});

test("the stream is closed when the stop is in the history", async () => {
	const f = fake([{ events: [], staysOpen: true }], [[idle("1", "end_turn")]]);
	const { result } = await follow(f.api);
	assert.equal(result.stop, "end_turn");
	assert.ok(f.signals[0].aborted, "the open stream was closed");
});

test("the caller's signal ends the follow and closes the stream", async () => {
	const f = fake([{ events: [ev("1")], staysOpen: true }]);
	const stop = new AbortController();
	const following = follow(f.api, new Set(), stop.signal);
	await new Promise((r) => setImmediate(r));
	stop.abort();
	await assert.rejects(following, /stopped/);
	assert.ok(f.signals[0].aborted);
});

test("a failed agent create deletes the environment it made, and writes no setup file", async () => {
	const deleted: string[] = [];
	const client = {
		beta: {
			environments: {
				create: async () => ({ id: "env_9" }),
				delete: async (id: string) => {
					deleted.push(id);
				},
			},
			agents: {
				create: async () => {
					throw new Error("529 overloaded");
				},
			},
		},
	};
	const file = join(mkdtempSync(join(tmpdir(), "ma-setup-")), "setup.json");
	await assert.rejects(ensureSetup("key", file, client as unknown as Anthropic), /529 overloaded/);
	assert.deepEqual(deleted, ["env_9"]);
	assert.equal(existsSync(file), false);
});

test("the client ignores ANTHROPIC_BASE_URL and ANTHROPIC_LOG, so no request body holding the GitHub token is logged or sent elsewhere", () => {
	const before = { url: process.env.ANTHROPIC_BASE_URL, log: process.env.ANTHROPIC_LOG };
	process.env.ANTHROPIC_BASE_URL = "https://proxy.example";
	process.env.ANTHROPIC_LOG = "debug";
	try {
		const client = maClient("sk-test");
		assert.equal(client.baseURL, "https://api.anthropic.com");
		assert.equal(client.logLevel, "warn");
	} finally {
		for (const [name, value] of [["ANTHROPIC_BASE_URL", before.url], ["ANTHROPIC_LOG", before.log]] as const) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
	}
});
