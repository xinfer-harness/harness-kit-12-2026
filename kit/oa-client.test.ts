import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureOaSetup, followOaTurn, listCostCents, type OaApi, type OaEvent, type OaItem, type OaStatus, openAiEnvRefusal, realOaApi } from "./oa-client.ts";

const item = (id: string, type = "agent_message", status = "completed"): OaItem => ({ id, type, turn_id: "turn_1", status });
/** An item that finished: item.done carries it with its output. */
const added = (id: string): OaEvent => ({ type: "agent.session.turn.item.done", item: item(id), turn_id: "turn_1" });
const created = (turn = "turn_1"): OaEvent => ({ type: "agent.session.turn.created", turn_id: turn });
const ended = (kind: "completed" | "failed" | "cancelled", turn = "turn_1"): OaEvent => ({ type: `agent.session.turn.${kind}`, turn_id: turn });

/** One stream: its events, then it ends; or its events, then it drops with an error. */
type Open = OaEvent[] | { events: OaEvent[]; drops: string };

/** A fake whose streams, item lists and statuses are given in order, one per call. It keeps every stream's signal. */
function fake(opens: Open[], lists: OaItem[][] = [], statuses: OaStatus[] = []) {
	const signals: AbortSignal[] = [];
	let statusCalls = 0;
	const api: OaApi = {
		async createSession() {
			return "sess_1";
		},
		async stream(_id, signal) {
			signals.push(signal);
			const open = opens.shift() ?? [];
			return (async function* () {
				if (Array.isArray(open)) {
					yield* open;
					return;
				}
				yield* open.events;
				throw new Error(open.drops);
			})();
		},
		async status() {
			statusCalls++;
			return statuses.shift() ?? { status: "idle", error: null };
		},
		async *items() {
			yield* lists.shift() ?? [];
		},
		async send() {},
		async cancel() {},
		async usage() {
			return { inputTokens: 0, cachedTokens: 0, outputTokens: 0, consumedCents: null };
		},
	};
	return { api, signals, statusCalls: () => statusCalls };
}

async function follow(api: OaApi, signal?: AbortSignal) {
	const got: string[] = [];
	const waits: number[] = [];
	const end = await followOaTurn(api, "sess_1", new Set(), (i) => got.push(i.id), { signal, sleep: async (ms) => void waits.push(ms) });
	return { end, got, waits };
}

test("followOaTurn ends on turn.completed, and hands each item once", async () => {
	const { api, signals } = fake([[created(), added("i1"), added("i2"), added("i1"), ended("completed")]]);
	const { end, got } = await follow(api);
	assert.deepEqual(end, { stop: "completed" });
	assert.deepEqual(got, ["i1", "i2"]);
	assert.equal(signals.length, 1);
	assert.ok(signals[0].aborted, "the stream is closed when the turn ends");
});

test("an item is handed when it is done, with its output, and not when it is added", async () => {
	const started: OaItem = { id: "c1", type: "command_execution", status: "in_progress", output: null, exit_code: null };
	const finished: OaItem = { ...started, status: "completed", output: "ok", exit_code: 0 };
	const handed: OaItem[] = [];
	const { api } = fake([[created(), { type: "agent.session.turn.item.added", item: started, turn_id: "turn_1" }, { type: "agent.session.turn.item.done", item: finished, turn_id: "turn_1" }, ended("completed")]]);
	await followOaTurn(api, "sess_1", new Set(), (i) => handed.push(i), { sleep: async () => {} });
	assert.deepEqual(handed, [finished]);
});

test("after a drop, a saved item still running isn't handed until it is done", async () => {
	const running = item("c2", "command_execution", "in_progress");
	const { api } = fake(
		[{ events: [created(), added("i1")], drops: "reset" }, [{ type: "agent.session.turn.item.done", item: item("c2", "command_execution"), turn_id: "turn_1" }, ended("completed")]],
		[[item("i1"), running]],
		[{ status: "in_progress", error: null }],
	);
	const handed: OaItem[] = [];
	const end = await followOaTurn(api, "sess_1", new Set(), (i) => handed.push(i), { sleep: async () => {} });
	assert.deepEqual(end, { stop: "completed" });
	assert.deepEqual(handed.map((i) => [i.id, i.status]), [["i1", "completed"], ["c2", "completed"]]);
});

test("a stream that drops is followed by the saved items, without repeats", async () => {
	const { api } = fake(
		[{ events: [created(), added("i1"), added("i2")], drops: "socket hang up" }, [added("i4"), ended("completed")]],
		[[item("i1"), item("i2"), item("i3")]],
		[{ status: "in_progress", error: null }],
	);
	const { end, got, waits } = await follow(api);
	assert.deepEqual(end, { stop: "completed" });
	assert.deepEqual(got, ["i1", "i2", "i3", "i4"]);
	assert.equal(waits.length, 1, "one short wait before the stream is opened again");
});

test("a stream that ends quietly while the session runs is opened again, as often as it takes", async () => {
	const { api } = fake([[created(), added("i1")], [], [], [added("i2"), ended("completed")]], [[], [], []], [
		{ status: "in_progress", error: null },
		{ status: "in_progress", error: null },
		{ status: "in_progress", error: null },
	]);
	const { end, got } = await follow(api);
	assert.deepEqual(end, { stop: "completed" });
	assert.deepEqual(got, ["i1", "i2"]);
});

test("a stream that drops after the turn ended returns the session's stop, with no new stream", async () => {
	const { api, signals } = fake([{ events: [created(), added("i1")], drops: "reset" }], [[item("i1"), item("i2")]], [{ status: "idle", error: null }]);
	const { end, got } = await follow(api);
	assert.deepEqual(end, { stop: "completed" });
	assert.deepEqual(got, ["i1", "i2"]);
	assert.equal(signals.length, 1);
});

test("requires_action, budget_reached, a failed turn and a cancelled one each end the turn with their name", async () => {
	for (const [event, stop] of [
		[{ type: "agent.session.requires_action" }, "requires_action"],
		[{ type: "agent.session.budget_reached" }, "budget_reached"],
		[ended("failed"), "failed"],
		[ended("cancelled"), "cancelled"],
	] as const) {
		const { api } = fake([[created(), event]]);
		assert.equal((await follow(api)).end.stop, stop);
	}
});

test("a failed session ends the turn as session_failed, and its idle_timeout is named", async () => {
	const session = (error: string) => ({ type: "agent.session.failed", session: { id: "sess_1", status: "failed", error } });
	assert.deepEqual((await follow(fake([[created(), session("idle_timeout: The hosted environment expired due to inactivity.")]]).api)).end, {
		stop: "idle_timeout",
		error: "idle_timeout: The hosted environment expired due to inactivity.",
	});
	assert.deepEqual((await follow(fake([[created(), session("sandbox_error")]]).api)).end, { stop: "session_failed", error: "sandbox_error" });
	const broken = fake([{ events: [created()], drops: "reset" }], [[]], [{ status: "failed", error: null }]);
	assert.deepEqual((await follow(broken.api)).end, { stop: "session_failed", error: "the session failed" });
	const lost = fake([{ events: [created()], drops: "reset" }], [[]], [{ status: "failed", error: "idle_timeout" }]);
	assert.deepEqual((await follow(lost.api)).end, { stop: "idle_timeout", error: "idle_timeout" });
});

test("an error event ends the turn as failed, with its code and message", async () => {
	const { api } = fake([[created(), { type: "error", error: { code: "server_error", message: "try again" } }]]);
	assert.deepEqual((await follow(api)).end, { stop: "failed", error: "server_error: try again" });
});

test("another turn's end doesn't end the root turn", async () => {
	const { api } = fake([[created("turn_1"), added("i1"), ended("completed", "turn_sub"), added("i2"), ended("completed", "turn_1")]]);
	const { end, got } = await follow(api);
	assert.deepEqual(end, { stop: "completed" });
	assert.deepEqual(got, ["i1", "i2"]);
});

test("the caller's signal ends the follow", async () => {
	const stop = new AbortController();
	stop.abort();
	const { api } = fake([[created(), added("i1"), ended("completed")]]);
	assert.deepEqual((await follow(api, stop.signal)).end, { stop: "aborted" });
});

test("openAiEnvRefusal names every OPENAI_ variable and no value", () => {
	const message = openAiEnvRefusal({ OPENAI_BASE_URL: "https://elsewhere.example", OPENAI_LOG: "debug", HOME: "/home/sam" });
	assert.ok(message);
	assert.match(message, /OPENAI_BASE_URL/);
	assert.match(message, /OPENAI_LOG/);
	assert.doesNotMatch(message, /elsewhere|debug|HOME/);
	assert.equal(openAiEnvRefusal({ HOME: "/home/sam" }), null);
});

test("listCostCents prices tokens at GPT-6.3 Astra's rates, which are GPT-6.2 Astra's, and the container's time", () => {
	assert.equal(listCostCents({ inputTokens: 1_000_000, cachedTokens: 0, outputTokens: 100_000, consumedCents: null }, 60), 1236);
	assert.equal(listCostCents({ inputTokens: 1_000_000, cachedTokens: 500_000, outputTokens: 100_000, consumedCents: null }, 60), 856);
	assert.equal(listCostCents({ inputTokens: 1, cachedTokens: 0, outputTokens: 0, consumedCents: null }, 0), 1, "rounded up to a cent");
});

test("realOaApi creates a session with the plan's agent, environment, budget and instruction", async () => {
	const requests: { url: string; headers: Headers; body: Record<string, unknown> }[] = [];
	const fetch = async (url: string | URL | Request, init?: RequestInit) => {
		requests.push({ url: String(url), headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) });
		return new Response(JSON.stringify({ id: "sess_9", object: "agent.session" }), { status: 200, headers: { "content-type": "application/json" } });
	};
	const api = realOaApi("sk-test-not-real", { fetch });
	const environment = { network: { access: "restricted" as const, allowed_domains: ["github.com"] } };
	const id = await api.createSession({ instructions: "the note", environment, vaultId: "vault_1", budgetCents: 30_000, instruction: "Build it." });
	assert.equal(id, "sess_9");
	const [r] = requests;
	assert.equal(r.url, "https://api.openai.com/v1/agents/sessions");
	assert.equal(r.headers.get("authorization"), "Bearer sk-test-not-real");
	assert.equal(r.headers.get("openai-beta"), "agents=v1");
	assert.deepEqual(r.body.agent, { model: "gpt-6.3-astra", instructions: "the note", tools: [{ type: "web_search" }] });
	assert.deepEqual(r.body.environment, { type: "openai_hosted", ...environment });
	assert.deepEqual(r.body.spend_control, { limit: 30_000 });
	assert.deepEqual(r.body.vault_ids, ["vault_1"]);
	assert.deepEqual(r.body.input, [{ role: "user", content: [{ type: "input_text", text: "Build it." }] }]);
	await api.createSession({ instructions: null, environment, vaultId: null, budgetCents: 100, instruction: "x" });
	assert.equal("instructions" in (requests[1].body.agent as object), false, "group 1 sends no instructions");
	assert.equal("vault_ids" in requests[1].body, false);
});

test("ensureOaSetup makes the vault and its GitHub credential once, for github.com only, and keeps the ids", async () => {
	const requests: { url: string; body: Record<string, unknown> }[] = [];
	const fetch = async (url: string | URL | Request, init?: RequestInit) => {
		requests.push({ url: String(url), body: JSON.parse(String(init?.body ?? "{}")) });
		const id = String(url).endsWith("/credentials") ? "cred_1" : "vault_1";
		return new Response(JSON.stringify({ id }), { status: 200, headers: { "content-type": "application/json" } });
	};
	const file = join(mkdtempSync(join(tmpdir(), "oa-setup-")), "openai-agents.json");
	assert.deepEqual(await ensureOaSetup("sk-test-not-real", "ghp_not_real", file, { fetch }), { vaultId: "vault_1", credentialId: "cred_1" });
	assert.deepEqual(requests.map((r) => r.url), ["https://api.openai.com/v1/vaults", "https://api.openai.com/v1/vaults/vault_1/credentials"]);
	assert.deepEqual(requests[1].body, {
		name: "github",
		auth: { type: "environment_variable", secret_name: "GITHUB_TOKEN", secret_value: "ghp_not_real", networking: { type: "limited", allowed_hosts: ["github.com"] } },
	});
	assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { vaultId: "vault_1", credentialId: "cred_1" });
	assert.doesNotMatch(readFileSync(file, "utf8"), /ghp_/, "the file holds no token");
	await ensureOaSetup("sk-test-not-real", "ghp_not_real", file, { fetch });
	assert.equal(requests.length, 2, "a second call only reads the file");
});
