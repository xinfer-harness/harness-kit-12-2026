// The Managed Agents adapter (design 2026-12-11, section 4; plan task 3). It runs one stage as a Managed Agents session
// in place of `claude -p`, with the plain adapter's loop: the limits first, then the agent's turn, then what the turn's
// stop means, then the bars. The session mounts the run's GitHub repository at main; its budget is what is left of the
// stage's dollar limit; the fixed instruction is its first message; from group 2 the environment note is its system
// prompt. The agent is never told which bar was missed beyond what restartMessage says, as in a plain run.
//
// - end_turn: the kit checks the bars. A miss sends the restart message, as a restart.
// - refusal: the model's answer was refused. It counts an error and is said in the log; then it goes as end_turn.
// - budget_reached: the stage stops at its cost limit.
// - the time limit: the kit interrupts the session, waits up to 10 minutes for it to stop, and stops the stage. A
//   session that doesn't stop is interrupted again, and the kit stops following it.
// - retries_exhausted after the tool round limit or the compaction limit: the turn stopped at a limit, not on an error,
//   so the continue message goes at once.
// - any other retries_exhausted: an error, a five-minute wait, then the continue message. After five in a row, the bars
//   are checked anyway.
// - an API error that followTurn gives up on: an error, a five-minute wait, then following the session again. Errors
//   count as in a row only while no event comes between them, and a sixth in a row stops the stage with that error.
//   A dropped stream is followTurn's to open again, and costs nothing.
// - terminated: the session can't go on. The kit checks the bars, and a miss starts a new session from the pushed main
//   with the instruction, counted as a restart (the 2026-12-08 design's assumption 4).
// - requires_action that nothing resolves: an error. The session accepts only settle events then, so it is treated as
//   terminated.
// - a create call that fails, as on a timeout, may still have made the session: before it makes another, the kit looks
//   for one with this stage's title made since the stage started, and follows it.
// - bars the kit couldn't check, as when GitHub can't be reached: an error, a five-minute wait, then the check again,
//   with no restart and no message to the agent. Bars still unchecked after five waits count as missed.
//
// Cost and time are the sessions' own usage: list_cost and active_seconds. The time limit also counts each turn on the
// kit's clock and uses the larger count, so a usage figure that lags can't lift the limit.
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Bars } from "./bars.ts";
import { messages, type RunResult, restartMessage } from "./claude-code.ts";
import { fileStem, hasAccounts } from "./group.ts";
import { followTurn, type MaApi, type MaEvent, type TurnEnd } from "./ma-client.ts";
import type { Limits, RunFolder } from "./run-folder.ts";

const HOUR = 3_600_000;
const ERROR_WAIT = 5 * 60_000;
const MAX_ERRORS_IN_A_ROW = 5;
/** How long the kit waits for an interrupted session to go idle. */
const INTERRUPT_WAIT = 10 * 60_000;

export interface MaDeps {
	api: MaApi;
	agentId: string;
	environmentId: string;
	repoUrl: string;
	githubToken: string;
	note: string | null;
	clock: { now(): number };
	/** Resolves after ms, or at once when the signal aborts. */
	sleep(ms: number, signal?: AbortSignal): Promise<void>;
	bars(folder: RunFolder): Promise<Bars>;
	say?(text: string): void;
}

export async function runManagedAgents(folder: RunFolder, limits: Limits, deps: MaDeps): Promise<RunResult> {
	const { instruction, continueMessage } = messages();
	const say = deps.say ?? (() => {});
	mkdirSync(folder.logs, { recursive: true });
	const log = join(folder.logs, `run-${fileStem(folder.group)}.jsonl`);
	const limitMs = limits.hours * HOUR;
	const usage = new Map<string, { cents: number; seconds: number }>();
	const sessionIds: string[] = [];
	const result: RunResult = { stoppedBy: "time", restarts: 0, limitWaits: [], errors: 0, activeMs: 0, costUsd: 0, reportedCostUsd: 0, unpriced: [], sessionIds, bars: [], log };
	const sum = (pick: (u: { cents: number; seconds: number }) => number) => [...usage.values()].reduce((a, u) => a + pick(u), 0);
	const costUsd = () => sum((u) => u.cents) / 100;
	const usageMs = () => sum((u) => u.seconds) * 1000;
	let clockMs = 0;
	const activeMs = () => Math.max(usageMs(), clockMs);
	const finish = (stoppedBy: RunResult["stoppedBy"]) => {
		const usd = Math.round(costUsd() * 1e6) / 1e6;
		Object.assign(result, { stoppedBy, activeMs: usageMs(), costUsd: usd, reportedCostUsd: usd });
		say(`stopped: ${stoppedBy}`);
		return result;
	};
	let progressed = false;
	const onEvent = (e: MaEvent) => {
		appendFileSync(log, `${JSON.stringify(e)}\n`);
		progressed = true;
		if (e.type === "user.tool_confirmation") {
			result.errors++;
			say("a tool call waited on the kit, and the kit allowed it");
		}
	};
	/** The session's usage; on an API error, the last figures stay. */
	const readUsage = async (id: string) => {
		try {
			const u = await deps.api.usage(id);
			usage.set(id, { cents: u.listCostCents, seconds: u.activeSeconds });
		} catch (error) {
			say(`usage not read: ${String(error).slice(0, 200)}`);
		}
	};
	const interrupt = async (id: string) => {
		try {
			await deps.api.interrupt(id);
			return true;
		} catch (error) {
			say(`interrupt failed: ${String(error).slice(0, 200)}`);
			return false;
		}
	};

	/** One turn, with the time left as its limit: at the limit, the kit interrupts and waits for the idle. */
	const turn = async (id: string, seen: Set<string>, remaining: number): Promise<TurnEnd & { timedOut: boolean }> => {
		const follow = new AbortController();
		const following = followTurn(deps.api, id, seen, onEvent, { sleep: deps.sleep, signal: follow.signal });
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
		say("time limit: interrupting the session");
		await interrupt(id);
		const drained = new AbortController();
		const late = deps.sleep(INTERRUPT_WAIT, drained.signal).then(() => "late" as const);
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
		say("the session didn't go idle within 10 minutes of the interrupt: interrupting it again, and no longer following it");
		follow.abort();
		await interrupt(id);
		return { stop: "end_turn", error: null, timedOut: true };
	};

	let session: { id: string; seen: Set<string> } | null = null;
	let pending: string | null = instruction;
	const title = `${folder.runId} ${fileStem(folder.group)}`;
	// Sessions made since the stage started. Two minutes earlier allows for the API's clock; more could take in a
	// session of an attempt at this stage that stopped just before.
	const since = new Date(deps.clock.now() - 2 * 60_000).toISOString();
	let createFailed = false;
	let errorsInARow = 0;
	let apiErrorsInARow = 0;
	for (;;) {
		const remaining = limitMs - activeMs();
		if (remaining <= 0) return finish("time");
		if (costUsd() >= limits.usd) return finish("cost");
		let ended: TurnEnd & { timedOut: boolean };
		const started = deps.clock.now();
		progressed = false;
		try {
			if (!session && createFailed) {
				const made = (await deps.api.sessionsSince({ agentId: deps.agentId, title, since })).filter((id) => !sessionIds.includes(id));
				if (made.length > 0) {
					say(`following ${made[0]}, which the create call that failed made`);
					for (const extra of made.slice(1)) await interrupt(extra);
					session = { id: made[0], seen: new Set() };
					sessionIds.push(made[0]);
					pending = null;
				}
				createFailed = false;
			}
			if (!session) {
				// In cents, so a cent left isn't rounded down to a budget of nothing.
				const budgetCents = Math.floor(limits.usd * 100 - sum((u) => u.cents) + 1e-9);
				if (budgetCents < 1) return finish("cost");
				say("starting a new session");
				createFailed = true;
				const id = await deps.api.createSession({
					agentId: deps.agentId,
					environmentId: deps.environmentId,
					system: hasAccounts(folder.group) ? deps.note : null,
					repoUrl: deps.repoUrl,
					githubToken: deps.githubToken,
					budgetCents,
					title,
					instruction: pending ?? instruction,
				});
				createFailed = false;
				session = { id, seen: new Set() };
				sessionIds.push(id);
			} else if (pending !== null) {
				await deps.api.send(session.id, pending);
			}
			pending = null;
			ended = await turn(session.id, session.seen, remaining);
		} catch (error) {
			clockMs += deps.clock.now() - started;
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
		if (session) await readUsage(session.id);
		if (ended.timedOut || activeMs() >= limitMs) return finish("time");
		if (ended.stop === "budget_reached" || costUsd() >= limits.usd) return finish("cost");
		if (ended.stop === "retries_exhausted" && (ended.error === "tool_use_limit_reached_error" || ended.error === "compaction_limit_reached_error")) {
			say(`the turn stopped at a limit (${ended.error}): sending the continue message`);
			pending = continueMessage;
			continue;
		}
		if (ended.stop === "retries_exhausted") {
			result.errors++;
			errorsInARow++;
			if (errorsInARow <= MAX_ERRORS_IN_A_ROW) {
				say(`the session stopped with retries_exhausted (${ended.error ?? "no error event"}; ${errorsInARow} in a row): waiting 5 minutes`);
				await deps.sleep(ERROR_WAIT);
				pending = continueMessage;
				continue;
			}
		}
		if (ended.stop === "requires_action") {
			result.errors++;
			say("the session waits on something the kit can't answer");
		}
		if (ended.stop === "refusal") {
			result.errors++;
			say("the model's answer was refused");
		}
		errorsInARow = 0;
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
		if (ended.stop === "terminated" || ended.stop === "requires_action") {
			say(`session ended: restart ${result.restarts} of ${limits.restarts} in a new session`);
			session = null;
			pending = instruction;
		} else {
			say(`bars missed: restart ${result.restarts} of ${limits.restarts}`);
			pending = restartMessage(continueMessage, bars);
		}
	}
}
