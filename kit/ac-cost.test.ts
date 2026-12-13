import assert from "node:assert/strict";
import { test } from "node:test";
import { PRICES, SANDBOX, sandboxCents, stageCents, tokenCents } from "./ac-cost.ts";

const usage = (inputTokens: number, outputTokens = 0, cacheReadTokens = 0, cacheWriteTokens = 0) => ({ inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens });

test("the prices are Ergo 1.0's on the global route and AgentCore Runtime's v2 rates in us-east-2", () => {
	assert.deepEqual(PRICES, { inputPerMTok: 1, outputPerMTok: 3, cacheReadPerMTok: 0.03, cacheWritePerMTok: 1.25, vcpuHour: 0.1276, gbHour: 0.0169 });
	assert.deepEqual(SANDBOX, { vcpu: 2, gb: 8 });
});

test("a million input tokens cost the input price", () => assert.equal(tokenCents(usage(1e6)), PRICES.inputPerMTok * 100));

test("each kind of token has its own price", () => {
	assert.equal(tokenCents(usage(0, 1e6)), 300);
	assert.equal(tokenCents(usage(0, 0, 1e6)), 3);
	assert.equal(tokenCents(usage(0, 0, 0, 1e6)), 125);
	assert.equal(tokenCents(usage(2e6, 1e6, 10e6, 1e6)), 200 + 300 + 30 + 125);
});

test("an hour of sandbox is 2 vCPU-hours and 8 GB-hours", () => assert.equal(sandboxCents(3600), (2 * PRICES.vcpuHour + 8 * PRICES.gbHour) * 100));

test("the larger token count wins", () => {
	const low = usage(1e6);
	const high = usage(3e6);
	const above = stageCents({ stream: low, metric: high, sandboxSeconds: 3600 });
	assert.equal(above.streamCents, 100);
	assert.equal(above.metricCents, 300);
	assert.equal(above.cents, 300 + sandboxCents(3600));
	const below = stageCents({ stream: high, metric: low, sandboxSeconds: 0 });
	assert.equal(below.cents, 300);
});

test("a missing metric reading uses the stream's count", () => {
	const r = stageCents({ stream: usage(1e6), metric: null, sandboxSeconds: 1800 });
	assert.equal(r.metricCents, null);
	assert.equal(r.cents, r.streamCents + sandboxCents(1800));
});

test("negative or broken counts are refused", () => {
	assert.throws(() => tokenCents(usage(-1)), /token/);
	assert.throws(() => tokenCents(usage(Number.NaN)), /token/);
	assert.throws(() => sandboxCents(-1), /seconds/);
});
