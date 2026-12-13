// The OpenAI Agents API adapter (task #144; design 2026-12-11, section 7; plan task 3). It runs one stage as an Agents
// API session in an OpenAI-hosted sandbox, with the loop of the Managed Agents adapter: the limits first, then the
// agent's turn, then what the turn's end means, then the bars. The session's setup commands clone the run's GitHub
// repository at main; its spend limit is what is left of the stage's dollar limit; the fixed instruction is its first
// message; from group 2 the environment note is the agent's instructions.
//
// - completed, or a turn someone else cancelled: the kit checks the bars. A miss sends the restart message.
// - budget_reached: the stage stops at its cost limit.
// - the time limit: the kit cancels the turn, waits up to 10 minutes for it to end, and stops the stage. A turn that
//   doesn't end is cancelled again, and the kit stops following it.
// - a failed turn: an error, a five-minute wait, then the continue message. After five in a row, the bars are checked.
// - bars the kit couldn't check, as when GitHub can't be reached: an error, a five-minute wait, then the check again,
//   with no restart and no message to the agent. Bars still unchecked after five waits count as missed.
// - a turn or an API error refused for a usage or billing limit: the stage stops with that error at once. Waiting doesn't
//   lift it, and the restarts would go on refusals: oa-1's request and group 3 did, on 2026-12-11.
// - an API error: an error, a five-minute wait, then following the session again. A sixth in a row with no item
//   between them stops the stage with that error. A dropped stream is followOaTurn's to follow, and costs nothing.
// - idle_timeout, a failed session, or requires_action, which nothing in this setup answers: the session can't go on.
//   The kit checks the bars, and a miss starts a new session with the instruction, counted as a restart. All but the
//   idle_timeout count an error.
//
// Cost is tokens at the model's list prices plus each session's container time, from its start to its end on the
// kit's clock. reportedCostUsd is OpenAI's own spend figure, or the computed cost for a session without one. The cost
// limit uses the larger of the two. Time is the turns' time on the kit's clock. OpenAI's token counts can lag its spend
// figure at a turn's end, so before the stage ends the kit reads them again, a minute apart, up to ten times, while a
// session's tokens at list price come to under 90% of its spend figure less the container's time. Every complete stage
// so far read at 95.6% or more. oa-3's group 3 read 57% and stopped, because the old line was half (task #184).
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Bars } from "./bars.ts";
import { messages, type RunResult, restartMessage } from "./claude-code.ts";
import { fileStem, hasAccounts } from "./group.ts";
import { followOaTurn, isBillingRefusal, listCostCents, type OaApi, type OaEnvironment, type OaItem, type OaTurnEnd, type OaUsage } from "./oa-client.ts";
import type { Limits, RunFolder } from "./run-folder.ts";

const HOUR = 3_600_000;
const ERROR_WAIT = 5 * 60_000;
const MAX_ERRORS_IN_A_ROW = 5;
/** How long the kit waits for a cancelled turn to end. */
const CANCEL_WAIT = 10 * 60_000;
/** The usage reads at the end of a stage, while the token counts lag, and the wait between them. */
const USAGE_READS = 10;
const USAGE_WAIT = 60_000;
/** Token counts at this share of OpenAI's spend figure, less the container's time, are complete. */
const USAGE_COMPLETE = 0.9;
const NO_TOKENS: OaUsage = { inputTokens: 0, cachedTokens: 0, outputTokens: 0, consumedCents: null };
/** OpenAI bills a container by the minute, at least five. */
const CONTAINER_MINIMUM_MINUTES = 5;

export interface OaDeps {
	api: OaApi;
	environment: OaEnvironment;
	vaultId: string;
	note: string | null;
	clock: { now(): number };
	/** Resolves after ms, or at once when the signal aborts. */
	sleep(ms: number, signal?: AbortSignal): Promise<void>;
	bars(folder: RunFolder): Promise<Bars>;
	say?(text: string): void;
}

type SessionCost = { usage: OaUsage; startedAt: number; endedAt: number | null };

const finite = (n: unknown): number => (typeof n === "number" && Number.isFinite(n) ? n : 0);

/** The figures read so far and the new ones, field by field: usage only grows, so a smaller or missing figure is a
 * reading that lags or failed, and the last one stays. */
function laterUsage(last: OaUsage, next: OaUsage): OaUsage {
	const consumed = typeof next.consumedCents === "number" && Number.isFinite(next.consumedCents) ? next.consumedCents : null;
	return {
		inputTokens: Math.max(last.inputTokens, finite(next.inputTokens)),
		cachedTokens: Math.max(last.cachedTokens, finite(next.cachedTokens)),
		outputTokens: Math.max(last.outputTokens, finite(next.outputTokens)),
		consumedCents: consumed === null ? last.consumedCents : Math.max(last.consumedCents ?? 0, consumed),
	};
}

export async function runOpenAiAgents(folder: RunFolder, limits: Limits, deps: OaDeps): Promise<RunResult> {
	const { instruction, continueMessage } = messages();
	const say = deps.say ?? (() => {});
	mkdirSync(folder.logs, { recursive: true });
	const log = join(folder.logs, `run-${fileStem(folder.group)}.jsonl`);
	const limitMs = limits.hours * HOUR;
	const costs = new Map<string, SessionCost>();
	const sessionIds: string[] = [];
	const result: RunResult = { stoppedBy: "time", restarts: 0, limitWaits: [], errors: 0, activeMs: 0, costUsd: 0, reportedCostUsd: 0, unpriced: [], sessionIds, bars: [], log };
	const containerMinutes = (c: SessionCost) => Math.max(CONTAINER_MINIMUM_MINUTES, Math.ceil(((c.endedAt ?? deps.clock.now()) - c.startedAt) / 60_000));
	const listCents = () => [...costs.values()].reduce((a, c) => a + listCostCents(c.usage, containerMinutes(c)), 0);
	const reportedCents = () => [...costs.values()].reduce((a, c) => a + (c.usage.consumedCents ?? listCostCents(c.usage, containerMinutes(c))), 0);
	const limitUsd = () => Math.max(listCents(), reportedCents()) / 100;
	let clockMs = 0;
	const endSession = (id: string) => {
		const c = costs.get(id);
		if (c && c.endedAt === null) c.endedAt = deps.clock.now();
	};
	let session: { id: string; seen: Set<string> } | null = null;
	/** The session's tokens at list price, and OpenAI's spend figure less the container's time, in cents. */
	const tokensAndSpend = (c: SessionCost) => ({
		tokens: listCostCents(c.usage, 0),
		spend: c.usage.consumedCents === null ? null : c.usage.consumedCents - listCostCents(NO_TOKENS, containerMinutes(c)),
	});
	/** A session whose tokens at list price come to under 90% of OpenAI's spend figure, less the container's time: its
	 * token counts lag. */
	const behind = (id: string) => {
		const c = costs.get(id);
		if (!c) return false;
		const { tokens, spend } = tokensAndSpend(c);
		return spend !== null && tokens < USAGE_COMPLETE * spend;
	};
	const settleUsage = async () => {
		for (const id of sessionIds) {
			for (let n = 0; n < USAGE_READS && behind(id); n++) {
				await deps.sleep(USAGE_WAIT);
				await readUsage(id);
				const c = costs.get(id);
				if (!c) continue;
				const { tokens, spend } = tokensAndSpend(c);
				say(`usage of ${id}, read ${n + 1} after the end: tokens $${(tokens / 100).toFixed(2)}, OpenAI's figure less the container $${((spend ?? 0) / 100).toFixed(2)}`);
			}
			if (behind(id)) say(`usage of ${id}: the token counts still lag OpenAI's spend figure after ${USAGE_READS} reads`);
		}
	};
	const finish = async (stoppedBy: RunResult["stoppedBy"]) => {
		if (session) endSession(session.id);
		await settleUsage();
		Object.assign(result, { stoppedBy, activeMs: clockMs, costUsd: listCents() / 100, reportedCostUsd: reportedCents() / 100 });
		say(`stopped: ${stoppedBy}`);
		return result;
	};
	let progressed = false;
	const onItem = (item: OaItem) => {
		appendFileSync(log, `${JSON.stringify(item)}\n`);
		progressed = true;
	};
	/** The session's usage; on an API error, the last figures stay. */
	const readUsage = async (id: string) => {
		const c = costs.get(id);
		if (!c) return;
		try {
			c.usage = laterUsage(c.usage, await deps.api.usage(id));
		} catch (error) {
			say(`usage not read: ${String(error).slice(0, 200)}`);
		}
	};
	const cancel = async (id: string) => {
		try {
			await deps.api.cancel(id);
		} catch (error) {
			say(`cancel failed: ${String(error).slice(0, 200)}`);
		}
	};

	/** One turn, with the time left as its limit: at the limit, the kit cancels the turn and waits for it to end. */
	const turn = async (id: string, seen: Set<string>, remaining: number): Promise<{ stop: OaTurnEnd; error?: string; timedOut: boolean }> => {
		const follow = new AbortController();
		const following = followOaTurn(deps.api, id, seen, onItem, { signal: follow.signal, sleep: deps.sleep });
		// The follow can be stopped below; where it is awaited, its error is read.
		following.catch(() => {});
		const timer = new AbortController();
		const timeUp = deps.sleep(remaining, timer.signal).then(() => "time" as const);
		let first: Awaited<typeof following> | "time";
		try {
			first = await Promise.race([following, timeUp]);
		} finally {
			// A timer left waiting would hold the kit's process open for the hours left.
			timer.abort();
		}
		if (first !== "time") return { ...first, timedOut: false };
		say("time limit: cancelling the turn");
		await cancel(id);
		const drained = new AbortController();
		const late = deps.sleep(CANCEL_WAIT, drained.signal).then(() => "late" as const);
		let after: Awaited<typeof following> | "late";
		try {
			after = await Promise.race([following, late]);
		} catch {
			after = "late";
		} finally {
			drained.abort();
		}
		if (after !== "late") return { ...after, timedOut: true };
		// A session still running here could go on pushing to main while the next stage starts.
		say("the turn didn't end within 10 minutes of the cancel: cancelling it again, and no longer following it");
		follow.abort();
		await cancel(id);
		return { stop: "cancelled", timedOut: true };
	};

	let pending: string | null = instruction;
	let failedInARow = 0;
	let apiErrorsInARow = 0;
	for (;;) {
		const remaining = limitMs - clockMs;
		if (remaining <= 0) return finish("time");
		if (limitUsd() >= limits.usd) return finish("cost");
		let ended: { stop: OaTurnEnd; error?: string; timedOut: boolean };
		const started = deps.clock.now();
		progressed = false;
		try {
			if (!session) {
				// In cents, so a cent left isn't rounded down to a budget of nothing.
				const budgetCents = Math.floor(limits.usd * 100 - Math.max(listCents(), reportedCents()) + 1e-9);
				if (budgetCents < 1) return finish("cost");
				say("starting a new session");
				const id = await deps.api.createSession({
					instructions: hasAccounts(folder.group) ? deps.note : null,
					environment: deps.environment,
					vaultId: deps.vaultId,
					budgetCents,
					instruction: pending ?? instruction,
				});
				session = { id, seen: new Set() };
				sessionIds.push(id);
				costs.set(id, { usage: { inputTokens: 0, cachedTokens: 0, outputTokens: 0, consumedCents: null }, startedAt: deps.clock.now(), endedAt: null });
			} else if (pending !== null) {
				await deps.api.send(session.id, pending);
			}
			pending = null;
			ended = await turn(session.id, session.seen, remaining);
		} catch (error) {
			clockMs += deps.clock.now() - started;
			if (isBillingRefusal(error)) throw error;
			if (progressed) apiErrorsInARow = 0;
			result.errors++;
			apiErrorsInARow++;
			if (apiErrorsInARow > MAX_ERRORS_IN_A_ROW) throw error;
			say(`API error (${apiErrorsInARow} in a row): ${String(error).slice(0, 200)}; waiting 5 minutes`);
			await deps.sleep(ERROR_WAIT);
			continue;
		}
		clockMs += deps.clock.now() - started;
		apiErrorsInARow = 0;
		await readUsage(session.id);
		if (ended.timedOut || clockMs >= limitMs) return finish("time");
		if (ended.stop === "budget_reached" || limitUsd() >= limits.usd) return finish("cost");
		if (ended.stop === "failed" && isBillingRefusal(ended.error)) {
			throw new Error(`OpenAI refused the turn for a usage or billing limit (${ended.error}): the stage stops, since no wait lifts it`);
		}
		if (ended.stop === "failed") {
			result.errors++;
			failedInARow++;
			if (failedInARow <= MAX_ERRORS_IN_A_ROW) {
				say(`the turn failed (${ended.error ?? "no error given"}; ${failedInARow} in a row): waiting 5 minutes`);
				await deps.sleep(ERROR_WAIT);
				pending = continueMessage;
				continue;
			}
		}
		failedInARow = 0;
		const over = ended.stop === "idle_timeout" || ended.stop === "session_failed" || ended.stop === "requires_action";
		if (ended.stop === "session_failed" || ended.stop === "requires_action") {
			result.errors++;
			say(ended.stop === "requires_action" ? "the session waits on something the kit can't answer" : `the session failed: ${ended.error ?? ""}`);
		}
		let bars = await deps.bars(folder);
		for (let n = 1; bars.unchecked && n <= MAX_ERRORS_IN_A_ROW; n++) {
			result.errors++;
			say(`the bars couldn't be checked (${bars.unchecked}; ${n} in a row): waiting 5 minutes`);
			await deps.sleep(ERROR_WAIT);
			bars = await deps.bars(folder);
		}
		result.bars.push(bars);
		if (bars.met) return finish("goal");
		if (result.restarts >= limits.restarts) return finish("restarts");
		result.restarts++;
		if (over) {
			say(`the session can't go on (${ended.stop}): restart ${result.restarts} of ${limits.restarts} in a new session`);
			endSession(session.id);
			session = null;
			pending = instruction;
		} else {
			say(`bars missed: restart ${result.restarts} of ${limits.restarts}`);
			pending = restartMessage(continueMessage, bars);
		}
	}
}
