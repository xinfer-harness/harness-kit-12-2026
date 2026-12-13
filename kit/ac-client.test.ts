import assert from "node:assert/strict";
import { test } from "node:test";
import { type AcLogLine, errorKind, followAcTurn, harnessConfig, harnessName, newSessionId, realAcApi } from "./ac-client.ts";
import type { AcSetup } from "./ac-setup.ts";

async function* events(list: unknown[], fail?: Error): AsyncIterable<unknown> {
	for (const e of list) yield e;
	if (fail) throw fail;
}
const msgStart = () => ({ messageStart: { role: "assistant" } });
const msgStop = (stopReason: string) => ({ messageStop: { stopReason } });
const meta = (u: { inputTokens: number; outputTokens: number; cacheReadInputTokens?: number; cacheWriteInputTokens?: number }) => ({
	metadata: { usage: { ...u, totalTokens: u.inputTokens + u.outputTokens }, metrics: { latencyMs: 1 } },
});
const toolStart = (i: number, id: string, name: string) => ({ contentBlockStart: { contentBlockIndex: i, start: { toolUse: { toolUseId: id, name } } } });
const toolInput = (i: number, input: string) => ({ contentBlockDelta: { contentBlockIndex: i, delta: { toolUse: { input } } } });
const resultStart = (i: number, id: string, status: string) => ({ contentBlockStart: { contentBlockIndex: i, start: { toolResult: { toolUseId: id, status } } } });
const resultText = (i: number, text: string) => ({ contentBlockDelta: { contentBlockIndex: i, delta: { toolResult: [{ text }] } } });
const textDelta = (i: number, text: string) => ({ contentBlockDelta: { contentBlockIndex: i, delta: { text } } });
const blockStop = (i: number) => ({ contentBlockStop: { contentBlockIndex: i } });
const named = (name: string, message = name) => Object.assign(new Error(message), { name });

test("a turn's stop is its last message's stop reason, and usage adds up", async () => {
	const end = await followAcTurn(
		events([msgStart(), msgStop("tool_use"), meta({ inputTokens: 10, outputTokens: 2, cacheReadInputTokens: 5 }), msgStart(), msgStop("end_turn"), meta({ inputTokens: 4, outputTokens: 1, cacheWriteInputTokens: 3 })]),
		() => {},
	);
	assert.deepEqual(end, { stop: "end_turn", usage: { inputTokens: 14, outputTokens: 3, cacheReadTokens: 5, cacheWriteTokens: 3 }, error: null });
});

test("a tool call's input is joined from its deltas and logged once, with its result", async () => {
	const lines: AcLogLine[] = [];
	await followAcTurn(
		events([
			msgStart(),
			toolStart(0, "t1", "shell"),
			toolInput(0, '{"comm'),
			toolInput(0, 'and":"pnpm test"}'),
			blockStop(0),
			msgStop("tool_use"),
			msgStart(),
			resultStart(0, "t1", "error"),
			resultText(0, "1 failed"),
			blockStop(0),
			textDelta(1, "Done."),
			blockStop(1),
			msgStop("end_turn"),
		]),
		(l) => lines.push(l),
	);
	assert.deepEqual(
		lines.filter((l) => l.type !== "stop"),
		[
			{ type: "tool_use", id: "t1", name: "shell", input: { command: "pnpm test" } },
			{ type: "tool_result", toolUseId: "t1", status: "error", text: "1 failed" },
			{ type: "text", text: "Done." },
		],
	);
});

test("a tool call whose input isn't JSON keeps the text", async () => {
	const lines: AcLogLine[] = [];
	await followAcTurn(events([toolStart(0, "t1", "shell"), toolInput(0, "not json"), blockStop(0), msgStop("end_turn")]), (l) => lines.push(l));
	assert.deepEqual(lines[0], { type: "tool_use", id: "t1", name: "shell", input: "not json" });
});

test("a stream with no message stop is dropped", async () => {
	assert.equal((await followAcTurn(events([meta({ inputTokens: 1, outputTokens: 1 })]), () => {})).stop, "dropped");
});

test("a stream that ends after a tool call, not a final answer, is dropped", async () => {
	assert.equal((await followAcTurn(events([msgStop("tool_use")]), () => {})).stop, "dropped");
});

test("an iterator that throws is dropped, with the usage read so far", async () => {
	const end = await followAcTurn(events([meta({ inputTokens: 7, outputTokens: 2 })], new Error("socket hang up")), () => {});
	assert.equal(end.stop, "dropped");
	assert.equal(end.usage.inputTokens, 7);
	assert.match(end.error ?? "", /socket hang up/);
});

test("a service exception in the stream is an error, and a broken connection a drop; both are logged", async () => {
	// The SDK throws a modeled exception from the stream's iterator; it never yields it as a member (review, 2026-12-12).
	for (const name of ["InternalServerException", "ValidationException", "RuntimeClientError"]) {
		const lines: AcLogLine[] = [];
		const end = await followAcTurn(events([meta({ inputTokens: 1, outputTokens: 1 })], Object.assign(named(name, "the model call failed"), { $fault: "server" })), (l) => lines.push(l));
		assert.equal(end.stop, "error", name);
		assert.match(end.error ?? "", new RegExp(`${name}: the model call failed`));
		assert.deepEqual(lines.at(-1), { type: "error", error: end.error });
		assert.equal(end.usage.inputTokens, 1);
	}
	const lines: AcLogLine[] = [];
	const end = await followAcTurn(events([], new Error("socket hang up")), (l) => lines.push(l));
	assert.equal(end.stop, "dropped");
	assert.deepEqual(lines.at(-1), { type: "error", error: `the stream dropped: ${end.error}` });
});

test("an exception frame through the real SDK ends the turn as an error", async () => {
	// The InvokeHarness response is made by hand and read by the SDK's own deserializer: no network, no AWS.
	const { createRequire } = await import("node:module");
	const { Readable } = await import("node:stream");
	const { BedrockAgentCoreClient, InvokeHarnessCommand } = await import("@aws-sdk/client-bedrock-agentcore");
	const sdk = createRequire(createRequire(import.meta.url).resolve("@aws-sdk/client-bedrock-agentcore"));
	const { EventStreamCodec } = sdk("@smithy/core/event-streams") as { EventStreamCodec: new (to: (b: Uint8Array) => string, from: (s: string) => Uint8Array) => { encode(m: unknown): Uint8Array } };
	const codec = new EventStreamCodec((b) => new TextDecoder().decode(b), (s) => new TextEncoder().encode(s));
	const str = (value: string) => ({ type: "string", value });
	const frame = (kind: "event" | "exception", type: string, body: unknown) =>
		Buffer.from(codec.encode({ headers: { ":message-type": str(kind), [kind === "event" ? ":event-type" : ":exception-type"]: str(type), ":content-type": str("application/json") }, body: new TextEncoder().encode(JSON.stringify(body)) }));
	const frames = [frame("event", "messageStart", { role: "assistant" }), frame("exception", "internalServerException", { message: "the model call failed" })];
	const client = new BedrockAgentCoreClient({
		region: "us-east-2",
		credentials: { accessKeyId: "AKIDEXAMPLE", secretAccessKey: "x" },
		requestHandler: { handle: async () => ({ response: { statusCode: 200, headers: { "content-type": "application/vnd.amazon.eventstream" }, body: Readable.from(frames) } }) } as never,
	});
	const response = await client.send(new InvokeHarnessCommand({ harnessArn: "arn:aws:bedrock-agentcore:us-east-2:000000000000:harness/x", runtimeSessionId: "s".repeat(40), messages: [{ role: "user", content: [{ text: "hi" }] }] } as never));
	const lines: AcLogLine[] = [];
	const end = await followAcTurn((response as { stream: AsyncIterable<unknown> }).stream, (l) => lines.push(l));
	assert.equal(end.stop, "error");
	assert.match(end.error ?? "", /InternalServerException: the model call failed/);
	assert.deepEqual(lines, [{ type: "error", error: end.error }]);
});

test("the harness's own limits keep their names", async () => {
	for (const reason of ["max_iterations_exceeded", "timeout_exceeded", "max_tokens", "max_output_tokens_exceeded", "model_context_window_exceeded", "malformed_model_output", "malformed_tool_use", "content_filtered", "interrupted"])
		assert.equal((await followAcTurn(events([msgStop(reason)]), () => {})).stop, reason);
});

test("errorKind sorts refusals", () => {
	assert.equal(errorKind(named("AccessDeniedException")), "stop");
	assert.equal(errorKind(named("UnrecognizedClientException")), "stop");
	assert.equal(errorKind(named("ValidationException", "The account's billing is suspended")), "stop");
	assert.equal(errorKind(named("ResourceNotFoundException")), "gone");
	assert.equal(errorKind(named("ThrottlingException")), "error");
	assert.equal(errorKind(named("ServiceQuotaExceededException")), "error");
	assert.equal(errorKind(named("InternalServerException")), "error");
	assert.equal(errorKind(new Error("socket hang up")), "error");
});

test("names fit AgentCore's rules", () => {
	assert.equal(harnessName("ac-1"), "harness_trial_ac_1");
	assert.equal(harnessName("probe"), "harness_trial_probe");
	assert.throws(() => harnessName("ac 1"), /run id/);
	const id = newSessionId("ac-1", "group-1");
	assert.ok(id.length >= 33 && id.length <= 100, id);
	assert.notEqual(newSessionId("ac-1", "group-1"), id);
});

const SETUP: AcSetup = {
	region: "us-east-2",
	accountId: "123456789012",
	profileArn: "arn:aws:bedrock:us-east-2:123456789012:application-inference-profile/abc",
	modelId: "arn:aws:bedrock:us-east-2:123456789012:application-inference-profile/abc",
	sandboxRoleArn: "arn:aws:iam::123456789012:role/harness-trial-agentcore-sandbox",
	kitRoleArn: "arn:aws:iam::123456789012:role/harness-trial-agentcore-kit",
	repositoryUri: "123456789012.dkr.ecr.us-east-2.amazonaws.com/harness-trial/agentcore-sandbox",
	imageUri: "123456789012.dkr.ecr.us-east-2.amazonaws.com/harness-trial/agentcore-sandbox:43451a343a46",
	budget: "tag",
};

test("the harness is as shipped but for the image, the model, the storage and the lifetime", () => {
	const setup = SETUP;
	const c = harnessConfig({ setup, name: "harness_trial_ac_1", system: "the note" });
	for (const key of ["allowedTools", "tools", "skills", "memory", "truncation", "hooks", "maxIterations", "maxTokens", "timeoutSeconds", "environmentVariables"]) assert.equal(key in c, false, key);
	assert.equal(c.harnessName, "harness_trial_ac_1");
	assert.equal(c.executionRoleArn, setup.sandboxRoleArn);
	assert.deepEqual(c.model, { bedrockModelConfig: { modelId: setup.modelId } });
	assert.deepEqual(c.environmentArtifact, { containerConfiguration: { containerUri: setup.imageUri } });
	assert.deepEqual(c.environment, {
		agentCoreRuntimeEnvironment: {
			lifecycleConfiguration: { idleRuntimeSessionTimeout: 28800, maxLifetime: 28800 },
			networkConfiguration: { networkMode: "PUBLIC" },
			filesystemConfigurations: [{ sessionStorage: { mountPath: "/mnt/run" } }],
		},
	});
	assert.deepEqual(c.systemPrompt, [{ text: "the note" }]);
	assert.deepEqual(c.tags, { purpose: "harness-trial" });
	assert.throws(() => harnessConfig({ setup: { ...setup, imageUri: null }, name: "harness_trial_ac_1", system: "x" }), /trial:ac-image/);
});

test("commands and the stop go to the harness, which manages the runtime", async () => {
	// AWS, 2026-12-12: "The agent runtime ... is managed by a harness and cannot be invoked directly. Use the
	// InvokeAgentRuntimeCommand API with the relevant harness ID instead", and the same for StopRuntimeSession.
	const sent: { name: string; input: Record<string, unknown> }[] = [];
	const data = {
		send: async (c: { constructor: { name: string }; input: Record<string, unknown> }) => {
			sent.push({ name: c.constructor.name, input: c.input });
			if (c.constructor.name === "InvokeAgentRuntimeCommandCommand")
				return { stream: (async function* () { yield { chunk: { contentDelta: { stdout: "ok\n" } } }; yield { chunk: { contentStop: { exitCode: 0 } } }; })() };
			return {};
		},
	};
	const harnessArn = "arn:aws:bedrock-agentcore:us-east-2:123456789012:harness/harness_trial_ac_1-Abc123";
	const runtimeArn = "arn:aws:bedrock-agentcore:us-east-2:123456789012:runtime/harness_harness_trial_ac_1-Def456";
	const api = realAcApi({ setup: SETUP, harnessArn, runtimeArn }, { data, cloudwatch: { send: async () => ({}) } } as never);
	assert.deepEqual(await api.command("s".repeat(40), "true"), { stdout: "ok\n", stderr: "", exitCode: 0 });
	await api.stopSession("s".repeat(40));
	assert.deepEqual(sent.map((c) => [c.name, c.input.agentRuntimeArn]), [["InvokeAgentRuntimeCommandCommand", harnessArn], ["StopRuntimeSessionCommand", harnessArn]]);
});

test("token counts are read under the route's short id, as Bedrock writes them", async () => {
	const queries: unknown[] = [];
	const cloudwatch = { send: async (c: { input: { MetricDataQueries: unknown[] } }) => (queries.push(...c.input.MetricDataQueries), { MetricDataResults: [{ Id: "m0", Values: [5, 7] }] }) };
	const api = realAcApi({ setup: SETUP, harnessArn: "h", runtimeArn: "r" }, { data: { send: async () => ({}) }, cloudwatch } as never);
	const usage = await api.profileTokens(0, 60_000);
	assert.equal(usage?.inputTokens, 12);
	assert.equal(queries.length, 4);
	for (const q of queries as { MetricStat: { Metric: { Dimensions: unknown } } }[]) assert.deepEqual(q.MetricStat.Metric.Dimensions, [{ Name: "ModelId", Value: "abc" }]);
});
