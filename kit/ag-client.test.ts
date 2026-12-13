import assert from "node:assert/strict";
import { test } from "node:test";
import {
	AG_AGENT,
	AG_MODEL,
	type AgApi,
	AgApiError,
	type AgInteraction,
	type AgStep,
	agCostCents,
	agEnvRefusal,
	followAgTurn,
	isBillingStop,
	keyEndRefusal,
	realAgApi,
	tokenCap,
} from "./ag-client.ts";

const KEY = "test-key-not-real-1234";

/** A fake fetch that answers each call in turn and keeps what it was sent. */
function fakeFetch(answers: { status: number; body: unknown }[]) {
	const calls: { url: string; method: string; headers: Record<string, string>; body: string | null }[] = [];
	const fetch = (async (url: string | URL | Request, init?: RequestInit) => {
		const headers = Object.fromEntries(new Headers(init?.headers).entries());
		calls.push({ url: String(url), method: init?.method ?? "GET", headers, body: typeof init?.body === "string" ? init.body : null });
		const answer = answers.shift() ?? { status: 500, body: { error: { message: "no answer left" } } };
		const text = typeof answer.body === "string" ? answer.body : JSON.stringify(answer.body);
		return new Response(answer.status === 204 ? null : text, { status: answer.status });
	}) as typeof globalThis.fetch;
	return { fetch, calls };
}

const interaction = (o: Partial<Record<string, unknown>> = {}) => ({ id: "int_1", status: "in_progress", steps: [], environment_id: "env_1", ...o });

test("create sends the agent, the model, the cap as a string, background and store, and the key only as a header", async () => {
	const { fetch, calls } = fakeFetch([{ status: 200, body: interaction() }]);
	const api = realAgApi(KEY, { fetch });
	const got = await api.create({ input: "Build it.", environment: "env_1", previousId: "int_0", maxTotalTokens: 66_666, systemInstruction: "A note." });
	assert.equal(got.id, "int_1");
	assert.equal(got.environmentId, "env_1");
	const call = calls[0];
	assert.equal(call.method, "POST");
	assert.equal(call.url, "https://generativelanguage.googleapis.com/v1beta/interactions");
	assert.equal(call.headers["x-goog-api-key"], KEY);
	const body = JSON.parse(call.body ?? "{}");
	assert.equal(body.agent, AG_AGENT);
	assert.deepEqual(body.agent_config, { type: "antigravity", model: AG_MODEL, max_total_tokens: "66666" });
	assert.equal(body.background, true);
	assert.equal(body.store, true);
	assert.equal(body.input, "Build it.");
	assert.equal(body.environment, "env_1");
	assert.equal(body.previous_interaction_id, "int_0");
	assert.equal(body.system_instruction, "A note.");
	for (const name of ["tools", "thinking_level", "temperature", "generation_config", "model"]) assert.equal(name in body, false, name);
	assert.equal(call.url.includes(KEY), false);
	assert.equal((call.body ?? "").includes(KEY), false);
});

test("create leaves out a previous id, a system instruction and a continuation token it isn't given", async () => {
	const { fetch, calls } = fakeFetch([{ status: 200, body: interaction() }]);
	await realAgApi(KEY, { fetch }).create({ input: "Go.", environment: "env_1", previousId: null, maxTotalTokens: 10, systemInstruction: null });
	const body = JSON.parse(calls[0].body ?? "{}");
	for (const name of ["previous_interaction_id", "system_instruction", "continuation_token"]) assert.equal(name in body, false, name);
});

test("create passes a continuation token back unchanged", async () => {
	const { fetch, calls } = fakeFetch([{ status: 200, body: interaction() }]);
	await realAgApi(KEY, { fetch }).create({ input: "Go on.", environment: "env_1", previousId: "int_0", maxTotalTokens: 10, systemInstruction: null, continuationToken: "tok/1+=" });
	assert.equal(JSON.parse(calls[0].body ?? "{}").continuation_token, "tok/1+=");
});

test("get maps usage fields", async () => {
	const usage = { total_input_tokens: 1000, total_cached_tokens: 400, total_output_tokens: 100, total_thought_tokens: 50, total_tool_use_tokens: 20, total_tokens: 1170, grounding_tool_count: [{ type: "google_search", count: 3 }, { type: "google_maps", count: 9 }] };
	const { fetch, calls } = fakeFetch([
		{ status: 200, body: interaction({ status: "completed", usage, continuation_token: "c1" }) },
		{ status: 200, body: interaction({ usage: { total_input_tokens: 7 } }) },
		{ status: 200, body: interaction() },
	]);
	const api = realAgApi(KEY, { fetch });
	const full = await api.get("int_1");
	assert.equal(calls[0].url, "https://generativelanguage.googleapis.com/v1beta/interactions/int_1");
	assert.equal(calls[0].method, "GET");
	assert.equal(full.status, "completed");
	assert.deepEqual(full.usage, { inputTokens: 1000, cachedTokens: 400, outputTokens: 100, thoughtTokens: 50, toolUseTokens: 20, searches: 3 });
	assert.deepEqual(full.rawUsage, usage);
	assert.equal(full.continuationToken, "c1");
	const part = await api.get("int_1");
	assert.deepEqual(part.usage, { inputTokens: 7, cachedTokens: 0, outputTokens: 0, thoughtTokens: 0, toolUseTokens: 0, searches: 0 });
	const none = await api.get("int_1");
	assert.equal(none.usage, null);
	assert.equal(none.rawUsage, null);
	assert.equal(none.continuationToken, null);
});

test("get reads an error message when the interaction has one", async () => {
	const { fetch } = fakeFetch([{ status: 200, body: interaction({ status: "failed", error: { code: 13, message: "internal" } }) }, { status: 200, body: interaction({ status: "failed" }) }]);
	const api = realAgApi(KEY, { fetch });
	assert.equal((await api.get("int_1")).error, "internal");
	assert.equal((await api.get("int_1")).error, null);
});

test("cancel posts to the interaction's cancel address", async () => {
	const { fetch, calls } = fakeFetch([{ status: 200, body: interaction({ status: "cancelled" }) }]);
	await realAgApi(KEY, { fetch }).cancel("int_1");
	assert.equal(calls[0].method, "POST");
	assert.equal(calls[0].url, "https://generativelanguage.googleapis.com/v1beta/interactions/int_1/cancel");
});

test("download gives null on 404 and throws AgApiError on 500", async () => {
	const { fetch, calls } = fakeFetch([
		{ status: 200, body: '{"ok":true}' },
		{ status: 404, body: { error: { message: "not found" } } },
		{ status: 500, body: { error: { message: "backend error" } } },
	]);
	const api = realAgApi(KEY, { fetch });
	const file = await api.download("env_1", "/opt/kit/setup-done.json");
	assert.equal(calls[0].url, "https://generativelanguage.googleapis.com/v1beta/environments/env_1/files/opt/kit/setup-done.json?alt=media");
	assert.equal(file?.toString("utf8"), '{"ok":true}');
	assert.equal(await api.download("env_1", "/opt/kit/none.json"), null);
	await assert.rejects(api.download("env_1", "/opt/kit/x.json"), (error: unknown) => error instanceof AgApiError && error.status === 500 && error.message.includes("backend error"));
});

test("an API refusal throws AgApiError with its status and message, never the key", async () => {
	const { fetch } = fakeFetch([{ status: 402, body: { error: { code: 402, message: "Payment required", status: "FAILED_PRECONDITION" } } }]);
	await assert.rejects(realAgApi(KEY, { fetch }).get("int_1"), (error: unknown) => error instanceof AgApiError && error.status === 402 && /Payment required/.test(error.message) && !error.message.includes(KEY));
});

/** A fake whose get answers come in order; the last one repeats. */
function fakeApi(reads: AgInteraction[]): { api: AgApi; gets: () => number } {
	let gets = 0;
	const api: AgApi = {
		async create() {
			throw new Error("not used");
		},
		async get() {
			const read = reads[Math.min(gets, reads.length - 1)];
			gets++;
			return read;
		},
		async cancel() {},
		async download() {
			return null;
		},
	};
	return { api, gets: () => gets };
}

const steps = (n: number): AgStep[] => Array.from({ length: n }, (_, i) => ({ type: "function_call", id: `s${i}` }));
const read = (status: AgInteraction["status"], n: number): AgInteraction => ({ id: "int_1", status, environmentId: "env_1", steps: steps(n), usage: null, rawUsage: null, continuationToken: null, error: null });

test("followAgTurn hands each step once", async () => {
	const { api } = fakeApi([read("in_progress", 2), read("in_progress", 2), read("in_progress", 4), read("completed", 4)]);
	const seen: number[] = [];
	const waits: number[] = [];
	const end = await followAgTurn(api, "int_1", { pollMs: 30_000, sleep: async (ms) => void waits.push(ms), signal: new AbortController().signal, onStep: (_step, index) => seen.push(index) });
	assert.equal(end.status, "completed");
	assert.deepEqual(seen, [0, 1, 2, 3]);
	assert.deepEqual(waits, [30_000, 30_000, 30_000]);
});

test("followAgTurn returns the last read when its signal aborts", async () => {
	const { api, gets } = fakeApi([read("in_progress", 1)]);
	const stop = new AbortController();
	const end = await followAgTurn(api, "int_1", {
		pollMs: 30_000,
		sleep: async () => {
			if (gets() >= 3) stop.abort();
		},
		signal: stop.signal,
		onStep: () => {},
	});
	assert.equal(end.status, "in_progress");
	assert.equal(gets(), 3);
});

test("agEnvRefusal names GEMINI_API_KEY and GOOGLE_API_KEY and no value", () => {
	const text = agEnvRefusal({ GOOGLE_API_KEY: "secret-g", GEMINI_API_KEY: "secret-m", PATH: "/bin" }) ?? "";
	assert.match(text, /GEMINI_API_KEY/);
	assert.match(text, /GOOGLE_API_KEY/);
	assert.equal(text.includes("secret"), false);
	assert.equal(agEnvRefusal({ PATH: "/bin", HARNESS_GEMINI_API_KEY: "x" }), null);
	assert.equal(agEnvRefusal({}), null);
});

test("keyEndRefusal refuses from 2027-03-12", () => {
	assert.equal(keyEndRefusal(new Date("2027-03-11T23:59:59Z")), null);
	assert.match(keyEndRefusal(new Date("2027-03-12T00:00:00Z")) ?? "", /2027-03-12/);
	assert.match(keyEndRefusal(new Date("2027-06-01T00:00:00Z")) ?? "", /delete/i);
});

test("agCostCents prices tokens at Neon's rates and searches at 1.4 cents", () => {
	const usage = { inputTokens: 1_000_000, cachedTokens: 400_000, outputTokens: 100_000, thoughtTokens: 50_000, toolUseTokens: 0, searches: 10 };
	assert.equal(agCostCents(usage, true), 425);
	assert.equal(agCostCents({ ...usage, toolUseTokens: 100_000 }, false), 455);
	assert.equal(agCostCents({ ...usage, toolUseTokens: 100_000 }, true), 425);
	assert.equal(agCostCents({ inputTokens: 1, cachedTokens: 0, outputTokens: 0, thoughtTokens: 0, toolUseTokens: 0, searches: 0 }, true), 1);
	assert.equal(agCostCents({ inputTokens: 0, cachedTokens: 0, outputTokens: 0, thoughtTokens: 0, toolUseTokens: 0, searches: 0 }, true), 0);
});

test("tokenCap turns the cents left into output tokens at $15 a million", () => {
	assert.equal(tokenCap(100), 66_666);
	assert.equal(tokenCap(0), 0);
	assert.equal(tokenCap(-5), 0);
});

test("isBillingStop: 402 yes, a spend cap's 429 yes, a rate limit's 429 no", () => {
	assert.equal(isBillingStop(new AgApiError(402, "Payment required")), true);
	assert.equal(isBillingStop(new AgApiError(429, "Monthly spend cap reached")), true);
	assert.equal(isBillingStop(new AgApiError(429, "Resource exhausted")), false);
	// Google's usual rate-limit refusal names billing, but waiting lifts it (final review, 2026-12-12).
	assert.equal(isBillingStop(new AgApiError(429, "You exceeded your current quota, please check your plan and billing details. For more information on this error, head to: https://ai.google.dev/gemini-api/docs/rate-limits.")), false);
	assert.equal(isBillingStop(new AgApiError(429, "Your project has exceeded its monthly spending cap.")), true);
	assert.equal(isBillingStop(new AgApiError(500, "billing backend down")), false);
	assert.equal(isBillingStop(new Error("402")), false);
});

test("followAgTurn hands each successful read to onRead, in order", async () => {
	const { api } = fakeApi([read("in_progress", 0), read("in_progress", 0), read("completed", 2)]);
	const statuses: string[] = [];
	await followAgTurn(api, "int_1", { pollMs: 30_000, sleep: async () => {}, signal: new AbortController().signal, onStep: () => {}, onRead: (r) => void statuses.push(r.status) });
	assert.deepEqual(statuses, ["in_progress", "in_progress", "completed"]);
});

test("realAgApi hides the other secrets it is given, in a refusal and in an interaction's text", async () => {
	const TOKEN = "ghs_notarealtoken0123456789";
	const BASIC = Buffer.from(`x-oauth-basic:${TOKEN}`).toString("base64");
	const { fetch } = fakeFetch([
		{ status: 400, body: { error: { message: `bad header Basic ${BASIC} for ${TOKEN}` } } },
		{ status: 200, body: interaction({ status: "failed", error: { message: `refused ${TOKEN}` } }) },
	]);
	const api = realAgApi(KEY, { fetch, hide: [TOKEN, BASIC] });
	await assert.rejects(api.get("int_1"), (error: unknown) => error instanceof AgApiError && !error.message.includes(TOKEN) && !error.message.includes(BASIC) && error.message.includes("[secret]"));
	const failed = await api.get("int_1");
	assert.equal(failed.error, "refused [secret]");
});

test("realAgApi hides a secret that Google's JSON escapes, such as = as \\u003d", async () => {
	const TOKEN = "github_pat_notreal0123456789abcdefghij";
	const BASIC = Buffer.from(`x-oauth-basic:${TOKEN}`).toString("base64");
	assert.ok(BASIC.includes("="), "the test needs a Basic value with =");
	const escaped = (body: unknown) => JSON.stringify(body).replace(/=/g, "\\u003d");
	const { fetch } = fakeFetch([
		{ status: 400, body: escaped({ error: { message: `bad header Basic ${BASIC}` } }) },
		{ status: 200, body: escaped(interaction({ status: "failed", error: { message: `refused Basic ${BASIC}` } })) },
		{ status: 400, body: escaped({ error: { code: 400, details: [`Basic ${BASIC}`] } }) },
	]);
	const api = realAgApi(KEY, { fetch, hide: [TOKEN, BASIC] });
	await assert.rejects(api.get("int_1"), (error: unknown) => error instanceof AgApiError && !error.message.includes(BASIC) && error.message.includes("[secret]"));
	assert.equal((await api.get("int_1")).error, "refused Basic [secret]");
	await assert.rejects(api.get("int_1"), (error: unknown) => error instanceof AgApiError && !error.message.includes(BASIC) && !error.message.includes(BASIC.replace(/=/g, "\\u003d")));
});
