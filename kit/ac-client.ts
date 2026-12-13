// The AgentCore harness client of the harness trial (task #166; design 2026-12-12, sections 4 and 8; plan task 3).
// `AcApi` is the part of AWS the adapter uses, so tests can give a fake. `followAcTurn` reads one turn's stream: one
// InvokeHarness call, which runs the agent until it stops. The turn's stop is the stop reason of its last message, and
// its usage the sum of the stream's metadata events. A stream that ends without a final stop, or breaks, is "dropped":
// the turn may still be running on AgentCore's side. Every AWS call of a run goes through the kit's role.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { BedrockAgentCoreClient, InvokeAgentRuntimeCommandCommand, InvokeHarnessCommand, StopRuntimeSessionCommand } from "@aws-sdk/client-bedrock-agentcore";
import {
	BedrockAgentCoreControlClient,
	CreateHarnessCommand,
	type CreateHarnessRequest,
	DeleteHarnessCommand,
	GetHarnessCommand,
	type Harness,
	ListHarnessesCommand,
} from "@aws-sdk/client-bedrock-agentcore-control";
import { CloudWatchClient, GetMetricDataCommand } from "@aws-sdk/client-cloudwatch";
import { fromTemporaryCredentials } from "@aws-sdk/credential-providers";
import type { AcSetup } from "./ac-setup.ts";

export const SANDBOX_ROOT = "/mnt/run";
/** AgentCore's limits for one harness session: 8 hours idle and 8 hours in all (design section 8). */
const LIFETIME_SECONDS = 28_800;

export type AcUsage = { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number };
export type AcStop =
	| "end_turn"
	| "max_iterations_exceeded"
	| "timeout_exceeded"
	| "max_tokens"
	| "max_output_tokens_exceeded"
	| "model_context_window_exceeded"
	| "malformed_model_output"
	| "malformed_tool_use"
	| "content_filtered"
	| "interrupted"
	| "error"
	| "dropped";
export type AcLogLine =
	| { type: "tool_use"; id: string; name: string; input: unknown }
	| { type: "tool_result"; toolUseId: string; status: string; text: string }
	| { type: "text"; text: string }
	| { type: "stop"; stopReason: string }
	| { type: "usage"; usage: AcUsage }
	| { type: "error"; error: string };
export type AcTurnEnd = { stop: AcStop; usage: AcUsage; error: string | null };
export type AcCommandResult = { stdout: string; stderr: string; exitCode: number | null };

export interface AcApi {
	/** One turn: the stream of an InvokeHarness call. The signal closes it. */
	invoke(o: { sessionId: string; text: string; system: string; signal: AbortSignal }): Promise<AsyncIterable<unknown>>;
	/** A shell command in the session's sandbox, outside the agent: no model, no tokens. */
	command(sessionId: string, command: string, timeoutSeconds?: number): Promise<AcCommandResult>;
	stopSession(sessionId: string): Promise<void>;
	/** The trial route's token counts in CloudWatch over the window; null when it has none. */
	profileTokens(startMs: number, endMs: number): Promise<AcUsage | null>;
}

/** AgentCore's recommended instructions, as kept in agentcore/instructions.md without the comment that says where they
 * came from. The harness's system prompt is these, a blank line, then the environment note (design section 8). */
export function agentCoreInstructions(file = join(import.meta.dirname, "agentcore", "instructions.md")): string {
	return readFileSync(file, "utf8").replace(/^<!--[\s\S]*?-->\s*/, "").trimEnd();
}

export const noUsage = (): AcUsage => ({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 });

const KEPT: AcStop[] = [
	"end_turn",
	"max_iterations_exceeded",
	"timeout_exceeded",
	"max_tokens",
	"max_output_tokens_exceeded",
	"model_context_window_exceeded",
	"malformed_model_output",
	"malformed_tool_use",
	"content_filtered",
	"interrupted",
];
/** Stop reasons that end a turn without the harness's limits or an error: the kit checks the bars, as after end_turn. */
const AS_END_TURN = new Set(["stop_sequence", "hook_stopped", "partial_turn"]);

function stopOf(reason: string | null): AcStop {
	if (reason === null) return "dropped";
	if ((KEPT as string[]).includes(reason)) return reason as AcStop;
	if (AS_END_TURN.has(reason)) return "end_turn";
	// tool_use or tool_result last: the stream ended while the agent was still working.
	return "dropped";
}

/** An error AWS sent: the SDK throws the stream's exceptions (InternalServerException, ValidationException,
 * RuntimeClientError) from its iterator, and every service error carries $fault. A broken connection or an abort has none. */
const isServiceException = (error: unknown) => error instanceof Error && "$fault" in error;
const num = (n: unknown) => (typeof n === "number" && Number.isFinite(n) ? n : 0);

/** Reads one turn's stream to its end, logging each tool call, tool result, text, stop and usage as it completes. */
export async function followAcTurn(stream: AsyncIterable<unknown>, onLine: (line: AcLogLine) => void): Promise<AcTurnEnd> {
	const usage = noUsage();
	let last: string | null = null;
	type Block = { kind: "tool_use"; id: string; name: string; input: string } | { kind: "tool_result"; id: string; status: string; text: string } | { kind: "text"; text: string };
	let blocks = new Map<number, Block>();
	const flush = (i: number) => {
		const b = blocks.get(i);
		blocks.delete(i);
		if (!b) return;
		if (b.kind === "tool_use") {
			let input: unknown = b.input;
			try {
				input = JSON.parse(b.input);
			} catch {}
			onLine({ type: "tool_use", id: b.id, name: b.name, input });
		} else if (b.kind === "tool_result") onLine({ type: "tool_result", toolUseId: b.id, status: b.status, text: b.text });
		else if (b.text) onLine({ type: "text", text: b.text });
	};
	try {
		for await (const raw of stream) {
			const e = raw as Record<string, Record<string, unknown> | undefined>;
			if (e.messageStart) blocks = new Map();
			const start = e.contentBlockStart as { contentBlockIndex?: number; start?: { toolUse?: { toolUseId?: string; name?: string }; toolResult?: { toolUseId?: string; status?: string } } } | undefined;
			if (start) {
				const i = start.contentBlockIndex ?? 0;
				if (start.start?.toolUse) blocks.set(i, { kind: "tool_use", id: start.start.toolUse.toolUseId ?? "", name: start.start.toolUse.name ?? "", input: "" });
				else if (start.start?.toolResult) blocks.set(i, { kind: "tool_result", id: start.start.toolResult.toolUseId ?? "", status: start.start.toolResult.status ?? "", text: "" });
			}
			const delta = e.contentBlockDelta as { contentBlockIndex?: number; delta?: { text?: string; toolUse?: { input?: string }; toolResult?: { text?: string; json?: unknown }[] } } | undefined;
			if (delta?.delta) {
				const i = delta.contentBlockIndex ?? 0;
				const d = delta.delta;
				const b = blocks.get(i);
				if (d.toolUse && b?.kind === "tool_use") b.input += d.toolUse.input ?? "";
				else if (d.toolResult && b?.kind === "tool_result") b.text += d.toolResult.map((p) => (p.text !== undefined ? p.text : JSON.stringify(p.json))).join("");
				else if (typeof d.text === "string") {
					if (b?.kind === "text") b.text += d.text;
					else if (!b) blocks.set(i, { kind: "text", text: d.text });
				}
			}
			const stop = e.contentBlockStop as { contentBlockIndex?: number } | undefined;
			if (stop) flush(stop.contentBlockIndex ?? 0);
			const messageStop = e.messageStop as { stopReason?: string } | undefined;
			if (messageStop) {
				for (const i of [...blocks.keys()]) flush(i);
				last = messageStop.stopReason ?? null;
				onLine({ type: "stop", stopReason: last ?? "" });
			}
			const meta = e.metadata as { usage?: Record<string, unknown> } | undefined;
			if (meta?.usage) {
				const u = { inputTokens: num(meta.usage.inputTokens), outputTokens: num(meta.usage.outputTokens), cacheReadTokens: num(meta.usage.cacheReadInputTokens), cacheWriteTokens: num(meta.usage.cacheWriteInputTokens) };
				usage.inputTokens += u.inputTokens;
				usage.outputTokens += u.outputTokens;
				usage.cacheReadTokens += u.cacheReadTokens;
				usage.cacheWriteTokens += u.cacheWriteTokens;
				onLine({ type: "usage", usage: u });
			}
		}
	} catch (error) {
		const text = String(error).slice(0, 500);
		if (isServiceException(error)) {
			onLine({ type: "error", error: text });
			return { stop: "error", usage, error: text };
		}
		onLine({ type: "error", error: `the stream dropped: ${text}` });
		return { stop: "dropped", usage, error: text };
	}
	return { stop: stopOf(last), usage, error: null };
}

const STOP_NAMES = new Set(["AccessDeniedException", "UnrecognizedClientException", "InvalidSignatureException", "ExpiredTokenException"]);

/** What an AWS error means for a stage: a refusal that waiting won't lift stops it; a session AgentCore doesn't know is
 * gone; the rest are errors to wait out. */
export function errorKind(error: unknown): "stop" | "gone" | "error" {
	const e = error as { name?: string; message?: string };
	if (STOP_NAMES.has(e?.name ?? "") || /billing|payment|suspended/i.test(e?.message ?? "")) return "stop";
	if (e?.name === "ResourceNotFoundException") return "gone";
	return "error";
}

/** The run's harness: letters, digits and underscores only. */
export function harnessName(runId: string): string {
	if (!/^[A-Za-z0-9-]{1,30}$/.test(runId)) throw new Error(`bad run id for a harness name: ${runId}`);
	return `harness_trial_${runId.replace(/-/g, "_")}`;
}

/** A new session id: 33 to 100 characters. */
export function newSessionId(runId: string, stem: string): string {
	return `${runId}-${stem}-${randomUUID()}`.slice(0, 100);
}

/** CreateHarness's request: AgentCore's defaults but for the sandbox role, the image, the model, session storage at
 * /mnt/run and an 8-hour life (design section 8). */
export function harnessConfig(o: { setup: AcSetup; name: string; system: string }): CreateHarnessRequest {
	if (!o.setup.imageUri) throw new Error("no image in the AgentCore setup: run pnpm trial:ac-image first");
	return {
		harnessName: o.name,
		executionRoleArn: o.setup.sandboxRoleArn,
		environment: {
			agentCoreRuntimeEnvironment: {
				lifecycleConfiguration: { idleRuntimeSessionTimeout: LIFETIME_SECONDS, maxLifetime: LIFETIME_SECONDS },
				networkConfiguration: { networkMode: "PUBLIC" },
				filesystemConfigurations: [{ sessionStorage: { mountPath: SANDBOX_ROOT } }],
			},
		},
		environmentArtifact: { containerConfiguration: { containerUri: o.setup.imageUri } },
		model: { bedrockModelConfig: { modelId: o.setup.modelId } },
		systemPrompt: [{ text: o.system }],
		tags: { purpose: "harness-trial" },
	};
}

// ---- the real API ----

function clients(setup: AcSetup) {
	const credentials = fromTemporaryCredentials({ params: { RoleArn: setup.kitRoleArn, RoleSessionName: "harness-trial-kit", DurationSeconds: 3600 }, clientConfig: { region: setup.region } });
	const config = { region: setup.region, credentials };
	return { data: new BedrockAgentCoreClient(config), control: new BedrockAgentCoreControlClient(config), cloudwatch: new CloudWatchClient(config) };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function findHarness(control: BedrockAgentCoreControlClient, name: string): Promise<string | null> {
	let nextToken: string | undefined;
	do {
		const page = await control.send(new ListHarnessesCommand({ nextToken }));
		const found = page.harnesses?.find((h) => h.harnessName === name);
		if (found?.harnessId) return found.harnessId;
		nextToken = page.nextToken;
	} while (nextToken);
	return null;
}

async function readyHarness(control: BedrockAgentCoreControlClient, harnessId: string): Promise<Harness> {
	for (let n = 0; n < 120; n++) {
		const h = (await control.send(new GetHarnessCommand({ harnessId }))).harness;
		if (h?.status === "READY") return h;
		if (h?.status?.endsWith("FAILED")) throw new Error(`harness ${harnessId} is ${h.status}: ${h.failureReason ?? "no reason given"}`);
		await sleep(5_000);
	}
	throw new Error(`harness ${harnessId} wasn't ready after 10 minutes`);
}

/** The run's harness, made with harnessConfig if it doesn't exist yet. */
export async function ensureHarness(o: { setup: AcSetup; runId: string; system: string }): Promise<{ harnessArn: string; runtimeArn: string }> {
	const { control } = clients(o.setup);
	const name = harnessName(o.runId);
	let id = await findHarness(control, name);
	if (!id) id = (await control.send(new CreateHarnessCommand(harnessConfig({ setup: o.setup, name, system: o.system })))).harness?.harnessId ?? null;
	if (!id) throw new Error(`CreateHarness gave no id for ${name}`);
	const h = await readyHarness(control, id);
	const runtimeArn = h.environment?.agentCoreRuntimeEnvironment?.agentRuntimeArn;
	if (!h.arn || !runtimeArn) throw new Error(`harness ${name} has no ARN or no runtime ARN`);
	return { harnessArn: h.arn, runtimeArn };
}

/** Deletes the harness of a run, with its managed memory. Nothing to delete is not an error. */
export async function deleteHarness(o: { setup: AcSetup; name: string }): Promise<boolean> {
	const { control } = clients(o.setup);
	const id = await findHarness(control, o.name);
	if (!id) return false;
	await control.send(new DeleteHarnessCommand({ harnessId: id, deleteManagedMemory: true }));
	return true;
}

const METRICS = [
	["InputTokenCount", "inputTokens"],
	["OutputTokenCount", "outputTokens"],
	["CacheReadInputTokenCount", "cacheReadTokens"],
	["CacheWriteInputTokenCount", "cacheWriteTokens"],
] as const;

/** The AgentCore API as the kit uses it. Commands and the stop go to the harness: AWS refuses both on a runtime a harness
 * manages (2026-12-12). Bedrock writes the route's token counts under its short id. `c` is for tests. */
export function realAcApi(o: { setup: AcSetup; harnessArn: string; runtimeArn: string }, c: Pick<ReturnType<typeof clients>, "data" | "cloudwatch"> = clients(o.setup)): AcApi {
	const { data, cloudwatch } = c;
	return {
		async invoke({ sessionId, text, system, signal }) {
			const r = await data.send(
				new InvokeHarnessCommand({ harnessArn: o.harnessArn, runtimeSessionId: sessionId, messages: [{ role: "user", content: [{ text }] }], systemPrompt: [{ text: system }] }),
				{ abortSignal: signal },
			);
			if (!r.stream) throw new Error("InvokeHarness gave no stream");
			return r.stream;
		},
		async command(sessionId, command, timeoutSeconds = 300) {
			const r = await data.send(new InvokeAgentRuntimeCommandCommand({ agentRuntimeArn: o.harnessArn, runtimeSessionId: sessionId, body: { command, timeout: timeoutSeconds } }));
			let stdout = "";
			let stderr = "";
			let exitCode: number | null = null;
			for await (const e of r.stream ?? []) {
				const chunk = (e as { chunk?: { contentDelta?: { stdout?: string; stderr?: string }; contentStop?: { exitCode?: number } } }).chunk;
				if (!chunk) {
					const [name, value] = Object.entries(e as unknown as Record<string, { message?: string }>).find(([, v]) => v) ?? ["unknown", {}];
					throw Object.assign(new Error(value?.message ?? name), { name: name.charAt(0).toUpperCase() + name.slice(1) });
				}
				stdout += chunk.contentDelta?.stdout ?? "";
				stderr += chunk.contentDelta?.stderr ?? "";
				if (chunk.contentStop) exitCode = chunk.contentStop.exitCode ?? null;
			}
			return { stdout, stderr, exitCode };
		},
		async stopSession(sessionId) {
			await data.send(new StopRuntimeSessionCommand({ agentRuntimeArn: o.harnessArn, runtimeSessionId: sessionId }));
		},
		async profileTokens(startMs, endMs) {
			const r = await cloudwatch.send(
				new GetMetricDataCommand({
					StartTime: new Date(Math.floor(startMs / 60_000) * 60_000),
					EndTime: new Date(Math.ceil(endMs / 60_000) * 60_000 + 60_000),
					MetricDataQueries: METRICS.map(([metric], n) => ({
						Id: `m${n}`,
						MetricStat: { Metric: { Namespace: "AWS/Bedrock", MetricName: metric, Dimensions: [{ Name: "ModelId", Value: o.setup.modelId.split("/").at(-1) }] }, Period: 60, Stat: "Sum" },
					})),
				}),
			);
			const results = r.MetricDataResults ?? [];
			if (results.every((m) => (m.Values ?? []).length === 0)) return null;
			const usage = noUsage();
			METRICS.forEach(([, key], n) => {
				usage[key] = (results.find((m) => m.Id === `m${n}`)?.Values ?? []).reduce((a, b) => a + b, 0);
			});
			return usage;
		},
	};
}
