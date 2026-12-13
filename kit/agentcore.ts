// The AgentCore harness adapter (task #166; design 2026-12-12, section 8; plan task 6). It runs one stage as an AgentCore
// harness session, with the loop of the Managed Agents and OpenAI adapters: the limits first, then the agent's turn,
// then what the turn's stop means, then the bars. A stage has its own session id; the kit loads the mirror's main into
// its sandbox, then sends the fixed instruction. The system prompt (AgentCore's own instructions and, from group 2, the
// environment note) goes with every turn.
//
// - end_turn: the kit pulls the commits out of the sandbox, then checks the bars. A miss sends the restart message on
//   the same session, as a restart.
// - max_iterations_exceeded, timeout_exceeded, max_tokens or max_output_tokens_exceeded: the turn stopped at one of the
//   harness's own limits, so the continue message goes at once. It is neither an error nor a restart.
// - model_context_window_exceeded, malformed_model_output, malformed_tool_use, content_filtered, interrupted, or an
//   error in the stream: an error, a five-minute wait, then the continue message.
// - a stream that drops: the turn may still run on AgentCore's side, and the kit can't rejoin it. The kit stops the
//   session, waits five minutes, and sends the continue message on the same id; AgentCore brings the session back
//   with its storage and conversation. An error, not a restart.
// - an API error: throttling, a quota or a server error is an error, a five-minute wait, then the same message again,
//   since it wasn't taken. A refusal for access or billing stops the stage at once: waiting won't lift it.
// - a session AgentCore no longer knows: the message goes again on the same id once, which brings the sandbox back
//   with its storage. If that fails too, the kit checks the bars, and a miss starts a new session from the mirror with
//   the instruction, as a restart.
// - a sixth error in a row, with no tool call between them, stops the stage with that error.
// - bars the kit couldn't check: an error, a five-minute wait, then the check again, with no restart and no message to
//   the agent. Bars still unchecked after five waits count as missed.
// - the time limit or the cost limit, even mid-turn: the kit stops the session, pulls the commits, and stops the stage.
//
// Time is the turns' time on the kit's clock. Cost is the larger of two token counts at Ergo 1.0's list prices, the
// stream's and CloudWatch's for the trial's route over the stage, plus the sandbox for the stage's whole time
// (ac-cost.ts). reportedCostUsd is the CloudWatch figure, or the stream's when CloudWatch has none.
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { type AcApi, type AcLogLine, type AcStop, type AcUsage, errorKind, followAcTurn, newSessionId, noUsage } from "./ac-client.ts";
import { stageCents } from "./ac-cost.ts";
import { type Bars, missedBars } from "./bars.ts";
import { messages, type RunResult, restartMessage } from "./claude-code.ts";
import { fileStem } from "./group.ts";
import type { Limits, RunFolder } from "./run-folder.ts";

const HOUR = 3_600_000;
const ERROR_WAIT = 5 * 60_000;
const MAX_ERRORS_IN_A_ROW = 5;
const LIMIT_STOPS: AcStop[] = ["max_iterations_exceeded", "timeout_exceeded", "max_tokens", "max_output_tokens_exceeded"];

export interface AcDeps {
	api: AcApi;
	system: string;
	/** Loads the mirror's main into the session's sandbox. */
	load(sessionId: string): Promise<void>;
	/** Brings the sandbox's main into the mirror; null when the sandbox has none. */
	pull(sessionId: string): Promise<string | null>;
	clock: { now(): number };
	/** Resolves after ms, or at once when the signal aborts. */
	sleep(ms: number, signal?: AbortSignal): Promise<void>;
	bars(folder: RunFolder): Promise<Bars>;
	say?(text: string): void;
}

const add = (a: AcUsage, b: AcUsage) => {
	a.inputTokens += b.inputTokens;
	a.outputTokens += b.outputTokens;
	a.cacheReadTokens += b.cacheReadTokens;
	a.cacheWriteTokens += b.cacheWriteTokens;
};
/** CloudWatch's counts over the stage only grow: a smaller or missing figure is a reading that lags or failed. */
const later = (last: AcUsage | null, next: AcUsage | null): AcUsage | null =>
	!next
		? last
		: !last
			? next
			: {
					inputTokens: Math.max(last.inputTokens, next.inputTokens),
					outputTokens: Math.max(last.outputTokens, next.outputTokens),
					cacheReadTokens: Math.max(last.cacheReadTokens, next.cacheReadTokens),
					cacheWriteTokens: Math.max(last.cacheWriteTokens, next.cacheWriteTokens),
				};

export async function runAgentCore(folder: RunFolder, limits: Limits, deps: AcDeps): Promise<RunResult> {
	const { instruction, continueMessage } = messages();
	const say = deps.say ?? (() => {});
	mkdirSync(folder.logs, { recursive: true });
	const log = join(folder.logs, `run-${fileStem(folder.group)}.jsonl`);
	const limitMs = limits.hours * HOUR;
	const stageStart = deps.clock.now();
	const sessionIds: string[] = [];
	const result: RunResult = { stoppedBy: "time", restarts: 0, limitWaits: [], errors: 0, activeMs: 0, costUsd: 0, reportedCostUsd: 0, unpriced: [], sessionIds, bars: [], log };
	const stream = noUsage();
	let metric: AcUsage | null = null;
	let clockMs = 0;
	const cost = () => stageCents({ stream, metric, sandboxSeconds: Math.max(0, deps.clock.now() - stageStart) / 1000 });
	const readMetric = async () => {
		try {
			metric = later(metric, await deps.api.profileTokens(stageStart, deps.clock.now()));
		} catch (error) {
			say(`CloudWatch's token counts not read: ${String(error).slice(0, 200)}`);
		}
	};
	const stopSession = async (id: string) => {
		try {
			await deps.api.stopSession(id);
		} catch (error) {
			say(`stopping the session failed: ${String(error).slice(0, 200)}`);
		}
	};
	const pull = async (id: string) => {
		try {
			return await deps.pull(id);
		} catch (error) {
			say(`pulling the commits failed: ${String(error).slice(0, 200)}`);
			throw error;
		}
	};
	const finish = async (stoppedBy: RunResult["stoppedBy"], id: string | null) => {
		if (id) await stopSession(id);
		await readMetric();
		const c = cost();
		const sandbox = c.cents - Math.max(c.streamCents, c.metricCents ?? 0);
		const round = (cents: number) => Math.round(cents * 1e4) / 1e6;
		Object.assign(result, { stoppedBy, activeMs: clockMs, costUsd: round(c.cents), reportedCostUsd: round((c.metricCents ?? c.streamCents) + sandbox) });
		say(`stopped: ${stoppedBy}`);
		return result;
	};
	/** Time or cost ran out: the session stops, and what it pushed comes in. */
	const stopAtLimit = async (why: "time" | "cost", id: string | null) => {
		say(`${why} limit: stopping the session`);
		if (id) {
			await stopSession(id);
			await pull(id).catch(() => null);
		}
		return finish(why, null);
	};
	/** Pulls, then checks the bars. A pull that fails gives unchecked bars; no main gives missed ones. */
	const checkBars = async (id: string): Promise<Bars> => {
		try {
			if ((await pull(id)) === null) return missedBars("there is no main in the sandbox's repository");
		} catch (error) {
			const why = `the kit couldn't read the sandbox: ${String(error).slice(0, 200)}`;
			return { ...missedBars(why), unchecked: why };
		}
		return deps.bars(folder);
	};

	let session: string | null = null;
	let loaded = false;
	let pending = instruction;
	let errorsInARow = 0;
	let goneInARow = 0;
	const countError = (error: unknown, what: string) => {
		result.errors++;
		errorsInARow++;
		if (errorsInARow > MAX_ERRORS_IN_A_ROW) throw error instanceof Error ? error : new Error(what);
		say(`${what} (${errorsInARow} in a row): waiting 5 minutes`);
	};
	/** After bars that missed: a restart, or the end at the cap. */
	const afterMiss = (bars: Bars): "restarts" | null => {
		if (result.restarts >= limits.restarts) return "restarts";
		result.restarts++;
		return null;
	};
	const barsWithWaits = async (id: string) => {
		let bars = await checkBars(id);
		for (let n = 1; bars.unchecked && n <= MAX_ERRORS_IN_A_ROW; n++) {
			result.errors++;
			say(`the bars couldn't be checked (${bars.unchecked}; ${n} in a row): waiting 5 minutes`);
			await deps.sleep(ERROR_WAIT);
			bars = await checkBars(id);
		}
		result.bars.push(bars);
		return bars;
	};

	for (;;) {
		if (clockMs >= limitMs) return stopAtLimit("time", session);
		if (cost().cents >= limits.usd * 100) return stopAtLimit("cost", session);
		if (!session) {
			session = newSessionId(folder.runId, fileStem(folder.group));
			sessionIds.push(session);
			loaded = false;
			say(`new session ${session}`);
		}
		const id = session;
		if (!loaded) {
			try {
				await deps.load(id);
				loaded = true;
			} catch (error) {
				if (errorKind(error) === "stop") throw error;
				countError(error, `loading the code failed: ${String(error).slice(0, 200)}`);
				await deps.sleep(ERROR_WAIT);
				continue;
			}
		}

		// One turn, aborted at the time limit, or at the cost limit as usage comes in.
		const started = deps.clock.now();
		const turn = new AbortController();
		const timer = new AbortController();
		let why: "time" | "cost" | null = null;
		deps.sleep(limitMs - clockMs, timer.signal).then(() => {
			if (!timer.signal.aborted && !why) {
				why = "time";
				turn.abort();
			}
		});
		let toolCalled = false;
		const onLine = (line: AcLogLine) => {
			appendFileSync(log, `${JSON.stringify(line)}\n`);
			if (line.type === "tool_use") toolCalled = true;
			if (line.type === "usage") {
				add(stream, line.usage);
				if (!why && cost().cents >= limits.usd * 100) {
					why = "cost";
					turn.abort();
				}
			}
		};
		let ended: Awaited<ReturnType<typeof followAcTurn>> | null = null;
		let thrown: unknown = null;
		try {
			ended = await followAcTurn(await deps.api.invoke({ sessionId: id, text: pending, system: deps.system, signal: turn.signal }), onLine);
		} catch (error) {
			thrown = error;
		} finally {
			timer.abort();
			clockMs += deps.clock.now() - started;
		}
		if (why) return stopAtLimit(why, id);
		await readMetric();
		if (toolCalled) errorsInARow = 0;

		if (thrown) {
			const kind = errorKind(thrown);
			if (kind === "stop") throw thrown;
			if (kind === "gone") {
				goneInARow++;
				if (goneInARow === 1) {
					say("AgentCore doesn't know the session: sending the message again on the same id");
					continue;
				}
				say("the session can't go on: checking the bars before a new session");
				goneInARow = 0;
				const bars = await barsWithWaits(id);
				if (bars.met) return finish("goal", null);
				if (afterMiss(bars)) return finish("restarts", null);
				say(`restart ${result.restarts} of ${limits.restarts} in a new session`);
				session = null;
				pending = instruction;
				continue;
			}
			countError(thrown, `API error: ${String(thrown).slice(0, 200)}`);
			await deps.sleep(ERROR_WAIT);
			continue;
		}
		goneInARow = 0;
		const end = ended as NonNullable<typeof ended>;
		if (LIMIT_STOPS.includes(end.stop)) {
			say(`the turn stopped at a harness limit (${end.stop}): sending the continue message`);
			pending = continueMessage;
			continue;
		}
		if (end.stop === "dropped") {
			await stopSession(id);
			const why = `the stream dropped: ${end.error ?? "no reason given"}`;
			countError(new Error(why), why.slice(0, 220));
			await deps.sleep(ERROR_WAIT);
			pending = continueMessage;
			continue;
		}
		if (end.stop !== "end_turn") {
			if (end.stop === "error" && errorKind({ message: end.error ?? "" }) === "stop") throw new Error(`the turn was refused: ${end.error}`);
			const why = `the turn stopped with ${end.stop}${end.error ? `: ${end.error}` : ""}`;
			countError(new Error(why), why.slice(0, 220));
			await deps.sleep(ERROR_WAIT);
			pending = continueMessage;
			continue;
		}
		errorsInARow = 0;
		const bars = await barsWithWaits(id);
		if (bars.met) return finish("goal", id);
		if (afterMiss(bars)) return finish("restarts", id);
		say(`bars missed: restart ${result.restarts} of ${limits.restarts}`);
		pending = restartMessage(continueMessage, bars);
	}
}
