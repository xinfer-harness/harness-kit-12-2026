// The Antigravity adapter (task #167; design 2026-12-12, sections 6 and 7; plan task 3). It runs one stage on Google's
// Antigravity agent with Gemini 4 Neon, in Google's hosted sandbox, with the loop of the OpenAI adapter: the limits
// first, then the agent's turn, then what the turn's end means, then the bars. Each turn is an interaction; the next
// one names the last as previous_interaction_id, in the same environment.
//
// - A new environment starts with the kit's setup turn: the agent runs /opt/kit/setup.mjs, and the kit reads
//   /workspace/.git/kit/setup-done.json through the files API, which reaches only /workspace, not the agent's reply.
//   A missing, failed or earlier setup's file, or one the files API refuses, makes a new environment, up to three
//   tries; then the stage stops with an error. The setup turns' cost and time stay apart from the stage's.
// - A turn that starts 10 minutes or more after the kit last saw a turn running: the setup again in the same
//   environment, from the copy kept in /workspace/.git/kit, since Google may have restored the sandbox with /opt and
//   /tmp empty. Three failures restart the stage in a new environment.
// - The stage's first turn in an environment names only the environment: a fresh conversation in the same workspace.
//   Every turn carries the environment note the preflight gave, if any, as its system_instruction, which Google
//   applies to one interaction only.
// - completed, or a turn someone else cancelled: the kit checks the bars. A miss sends the restart message.
// - incomplete, the turn's token cap reached: the continue message at once, neither a restart nor an error. Under $1
//   left of the stage's limit or the run's, the stage stops at its cost limit.
// - requires_continuation: the continue message, with the token Google gave, passed back unchanged.
// - failed: an error, a five-minute wait, then the continue message from the turn before the failed one. After five
//   in a row, the bars are checked.
// - requires_action, which nothing in this setup answers: the kit checks the bars, and a miss starts a new environment
//   and conversation with the instruction, counted as a restart and an error.
// - the time limit: the kit cancels the turn, waits up to 10 minutes for it to end, and stops the stage. A turn that
//   doesn't end is cancelled again, and the kit stops following it.
// - bars the kit couldn't check: an error, a five-minute wait, then the check again, with no message to the agent.
//   Bars still unchecked after five waits count as missed.
// - an API refusal for billing (402, or a 429 for a spend cap): the stage stops at once. Production's Gemini key is on
//   the same billing account and is refused too.
// - an environment Google no longer knows (404 when a turn names it): a new environment with its setup turn, counted
//   as a restart.
// - any other API error, a rate limit's 429 among them: an error, a five-minute wait, then the turn is read or made
//   again. A sixth in a row, with no good read of the agent's turn between them, or a sixth within an hour, stops the
//   stage with that error.
// - a stage that ends while a turn runs, at its time or cost limit, a billing stop or the sixth API error: the kit
//   cancels the turn, reads it through API errors for up to 10 minutes until it ends, and counts what it spent. A turn
//   still running then, or one whose usage can't be read, counts at its token cap, the most it could have cost, and is
//   listed as unpriced. Before the next stage, recountCapped reads such a turn again and puts its real cost in place.
//
// Cost is Neon's list price of each interaction's usage (ag-client.ts). Each turn's token cap is what is left of the
// lower of the stage's limit and the run's $100, at the output price. Time is the turns' time on the kit's clock.
// Every stage attempt writes what it has spent to config/kit/spend-<stage>-<start>.json as it goes, so the run's limit
// counts a stage that ends in an error too.
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type AgApi, AgApiError, type AgEnvironment, type AgInteraction, type AgStep, type AgUsage, agCostCents, followAgTurn, isBillingStop, tokenCap } from "./ag-client.ts";
import { parseSetupDone, SETUP_CAP, SETUP_DONE, SETUP_KEPT, SETUP_TRIES, type SetupDone, setupInput } from "./ag-env.ts";
import type { Bars } from "./bars.ts";
import { messages, type RunResult, restartMessage } from "./claude-code.ts";
import { fileStem } from "./group.ts";
import type { Limits, RunFolder } from "./run-folder.ts";

/** The whole run's cost limit, over its stages, setup turns and probe (Sam, 2026-12-12). */
export const RUN_LIMIT_USD = 100;
/** How often the kit reads a turn in progress. */
export const AG_POLL_MS = 30_000;
const HOUR = 3_600_000;
const ERROR_WAIT = 5 * 60_000;
const MAX_ERRORS_IN_A_ROW = 5;
/** How long the kit waits for a cancelled turn to end. */
const CANCEL_WAIT = 10 * 60_000;
/** How long a setup turn may take before the kit cancels it and counts the try failed. */
const SETUP_TIME = 30 * 60_000;
/** A gap between turns after which the kit sets the environment up again. Google snapshots an environment after 15
 * idle minutes, and a restore from it empties /opt and /tmp (second probe, 2026-12-12). */
export const RESETUP_GAP = 10 * 60_000;
/** Under this many cents left, no turn starts. */
const MIN_LEFT_CENTS = 100;

export type AgResult = RunResult & { setupCostUsd: number; setupMs: number; environmentIds: string[] };

/** Why a setup turn didn't count: no environment, no file, a file an earlier setup wrote, or a failed setup. */
function setupFailure(env: string | null, done: SetupDone | null, stamp: string, status: string): string {
	if (!env) return "no environment id";
	if (!done) return `no setup-done.json (the turn ${status})`;
	if (done.stamp !== stamp) return `setup-done.json is from an earlier setup (the turn ${status})`;
	return `setup-done.json says it failed: ${(done.errors ?? []).join(" | ").slice(0, 300)}`;
}

export interface AgDeps {
	api: AgApi;
	environment: AgEnvironment;
	/** The environment note, or null: the preflight decides which stages get one. */
	note: string | null;
	/** What the run spent before this stage: the probe and earlier stages, in cents. */
	runSpentCents: number;
	/** Whether total_input_tokens already holds the tool-use tokens, as the probe found. */
	toolUseInInput: boolean;
	clock: { now(): number };
	/** Resolves after ms, or at once when the signal aborts. */
	sleep(ms: number, signal?: AbortSignal): Promise<void>;
	bars(folder: RunFolder): Promise<Bars>;
	say?(text: string): void;
}

class SetupFailed extends Error {}

const finite = (n: unknown): number => (typeof n === "number" && Number.isFinite(n) ? n : 0);

/** The figures read so far and the new ones, field by field: usage only grows, so a smaller or missing figure is a
 * reading that lags or failed, and the last one stays. */
function laterUsage(last: AgUsage | undefined, next: AgUsage): AgUsage {
	const keys = ["inputTokens", "cachedTokens", "outputTokens", "thoughtTokens", "toolUseTokens", "searches"] as const;
	return Object.fromEntries(keys.map((k) => [k, Math.max(finite(last?.[k]), finite(next[k]))])) as AgUsage;
}

type Pending = { input: string; token?: string };
/** How a followed turn ended; unread when the kit stopped it and couldn't read it once more. */
type TurnEnd = { read: AgInteraction; timedOut: boolean; unread?: boolean };

export async function runAntigravity(folder: RunFolder, limits: Limits, deps: AgDeps): Promise<AgResult> {
	const { instruction, continueMessage } = messages();
	const say = deps.say ?? (() => {});
	mkdirSync(folder.logs, { recursive: true });
	const kitDir = join(folder.config, "kit");
	mkdirSync(kitDir, { recursive: true });
	const stem = fileStem(folder.group);
	const log = join(folder.logs, `run-${stem}.jsonl`);
	const setupLog = join(folder.logs, `setup-${stem}.jsonl`);
	const spendFile = join(kitDir, `spend-${stem}-${new Date(deps.clock.now()).toISOString().replace(/[:.]/g, "-")}.json`);
	const limitMs = limits.hours * HOUR;
	const usages = new Map<string, AgUsage>();
	const setupUsages = new Map<string, AgUsage>();
	/** Setup turns made so far, for each one's stamp. */
	let setupTurns = 0;
	const sessionIds: string[] = [];
	const environmentIds: string[] = [];
	const result: AgResult = { stoppedBy: "time", restarts: 0, limitWaits: [], errors: 0, activeMs: 0, costUsd: 0, reportedCostUsd: 0, unpriced: [], sessionIds, bars: [], log, setupCostUsd: 0, setupMs: 0, environmentIds };
	const cents = (map: Map<string, AgUsage>) => [...map.values()].reduce((sum, u) => sum + agCostCents(u, deps.toolUseInInput), 0);
	/** Each agent turn's token cap in cents, the most it can cost. */
	const capCents = new Map<string, number>();
	/** Turns whose usage the kit couldn't read when it stopped them, counted at their cap (final review of #167). */
	const unread = new Map<string, number>();
	const stageCents = () => cents(usages) + [...unread.values()].reduce((sum, c) => sum + c, 0);
	const leftCents = () => Math.min(limits.usd * 100 - stageCents(), RUN_LIMIT_USD * 100 - deps.runSpentCents - stageCents() - cents(setupUsages));
	const writeSpend = () =>
		writeFileSync(spendFile, `${JSON.stringify({ costUsd: stageCents() / 100, setupCostUsd: cents(setupUsages) / 100, ...(unread.size > 0 ? { countedAtCap: Object.fromEntries(unread) } : {}) })}\n`);
	const record = (map: Map<string, AgUsage>, read: AgInteraction) => {
		if (!read.usage) return;
		map.set(read.id, laterUsage(map.get(read.id), read.usage));
		writeSpend();
	};
	writeSpend();
	let clockMs = 0;
	const finish = (stoppedBy: RunResult["stoppedBy"]) => {
		Object.assign(result, { stoppedBy, activeMs: clockMs, costUsd: stageCents() / 100, reportedCostUsd: stageCents() / 100, setupCostUsd: cents(setupUsages) / 100 });
		writeSpend();
		say(`stopped: ${stoppedBy}`);
		return result;
	};
	// Steps already logged, by interaction, so a turn read again after an API error logs none twice.
	const handed = new Map<string, number>();
	let progressed = false;
	/** A step to its log, once. Only the agent's steps count as progress against a run of API errors: a setup turn
	 * after each error would otherwise reset the count for ever (final review, 2026-12-12). */
	const logStep = (file: string, counts = true) => (id: string) => (step: AgStep, index: number) => {
		if (index < (handed.get(id) ?? 0)) return;
		appendFileSync(file, `${JSON.stringify({ interaction: id, index, step })}\n`);
		handed.set(id, index + 1);
		if (counts) progressed = true;
	};
	const cancel = async (id: string) => {
		try {
			await deps.api.cancel(id);
		} catch (error) {
			say(`cancel failed: ${String(error).slice(0, 200)}`);
		}
	};

	/** Follows an interaction for at most limit ms. At the limit, the kit cancels it and waits up to 10 minutes for it to
	 * end; one that doesn't is cancelled again, read once more for its usage, and no longer followed. */
	const follow = async (id: string, limit: number, onStep: (step: AgStep, index: number) => void, onRead?: (read: AgInteraction) => void): Promise<TurnEnd> => {
		const stop = new AbortController();
		const following = followAgTurn(deps.api, id, { pollMs: AG_POLL_MS, sleep: deps.sleep, signal: stop.signal, onStep, onRead });
		// The follow can be stopped below; where it is awaited, its error is read.
		following.catch(() => {});
		const timer = new AbortController();
		const timeUp = deps.sleep(limit, timer.signal).then(() => "time" as const);
		let first: AgInteraction | "time";
		try {
			first = await Promise.race([following, timeUp]);
		} finally {
			// A timer left waiting would hold the kit's process open for the hours left.
			timer.abort();
		}
		if (first !== "time") return { read: first, timedOut: false };
		say("time limit: cancelling the turn");
		const read = await drain(id, following, stop, onStep);
		return read ? { read, timedOut: true } : { read: { id, status: "cancelled", environmentId: null, steps: [], usage: null, rawUsage: null, continuationToken: null, error: null }, timedOut: true, unread: true };
	};

	/** Cancels a turn being followed and waits up to 10 minutes for it to end. One that doesn't is cancelled again, read
	 * once more for its usage, and no longer followed. Null when that read fails too. */
	const drain = async (id: string, following: Promise<AgInteraction>, stop: AbortController, onStep: (step: AgStep, index: number) => void): Promise<AgInteraction | null> => {
		await cancel(id);
		const drained = new AbortController();
		const late = deps.sleep(CANCEL_WAIT, drained.signal).then(() => "late" as const);
		// A failed read doesn't end the wait: the kit reads on until the turn ends or the 10 minutes pass (second review
		// of #170).
		const ended = following.catch(() => readUntilEnded(id, drained.signal, onStep));
		let after: AgInteraction | "late" | null;
		try {
			after = await Promise.race([ended, late]);
		} catch {
			after = "late";
		} finally {
			drained.abort();
		}
		if (after !== "late" && after !== null) return withUsage(after);
		// A turn still running here could go on pushing to main while the next stage starts.
		say("the turn didn't end within 10 minutes of the cancel: cancelling it again, and no longer following it");
		stop.abort();
		await cancel(id);
		try {
			return withUsage(await deps.api.get(id));
		} catch (error) {
			say(`the cancelled turn's usage wasn't read: ${String(error).slice(0, 200)}`);
			return null;
		}
	};

	/** The read of a stopped turn, or null when it gives no figure to count: a turn still running, or one with no usage. */
	const withUsage = (read: AgInteraction): AgInteraction | null => (read.status !== "in_progress" && read.usage ? read : null);

	/** Reads a turn every poll, through API errors, until it ends or signal aborts. */
	const readUntilEnded = async (id: string, signal: AbortSignal, onStep: (step: AgStep, index: number) => void): Promise<AgInteraction | null> => {
		while (!signal.aborted) {
			await deps.sleep(AG_POLL_MS, signal);
			if (signal.aborted) break;
			try {
				const read = await deps.api.get(id);
				read.steps.forEach((step, index) => onStep(step, index));
				if (read.status !== "in_progress") return read;
			} catch {}
		}
		return null;
	};

	/** Counts a turn whose usage the kit couldn't read at its token cap, and lists it as unpriced. */
	const countAtCap = (id: string) => {
		const capped = capCents.get(id) ?? 0;
		unread.set(id, capped);
		result.unpriced.push(`${id}: its usage couldn't be read, so its token cap counts, $${(capped / 100).toFixed(2)}`);
		say(`turn ${id}'s usage couldn't be read: its token cap, $${(capped / 100).toFixed(2)}, counts as spent`);
		writeSpend();
	};

	/** A turn the stage leaves running: cancelled and waited for, so it doesn't go on pushing, and its spend counted
	 * (final review of #167, minor 3). */
	const abandon = async (id: string) => {
		say(`the stage ends with turn ${id} still running: cancelling it`);
		const stop = new AbortController();
		const onStep = logStep(log)(id);
		const following = followAgTurn(deps.api, id, { pollMs: AG_POLL_MS, sleep: deps.sleep, signal: stop.signal, onStep });
		following.catch(() => {});
		const read = await drain(id, following, stop, onStep);
		stop.abort();
		if (read) record(usages, read);
		else countAtCap(id);
	};

	/** The setup's file from environment env. A refusal from the files API counts as a failed try, not as an API error
	 * to wait out, so SETUP_TRIES bounds it (final review, 2026-12-12). */
	const setupDone = async (env: string): Promise<{ done: SetupDone | null; refused: string | null }> => {
		try {
			return { done: parseSetupDone(await deps.api.download(env, SETUP_DONE)), refused: null };
		} catch (error) {
			return { done: null, refused: `the files API refused setup-done.json: ${String(error).slice(0, 200)}` };
		}
	};

	/** A new environment with the kit's setup in it: its id. API errors go to the caller; a setup that fails in
	 * SETUP_TRIES environments stops the stage. */
	const setup = async (): Promise<string> => {
		const reasons: string[] = [];
		for (let n = 1; n <= SETUP_TRIES; n++) {
			const started = deps.clock.now();
			const stamp = `${started}-${++setupTurns}`;
			try {
				say(`setting up a new environment (try ${n} of ${SETUP_TRIES})`);
				const made = await deps.api.create({ input: setupInput(stamp), environment: deps.environment, previousId: null, maxTotalTokens: Math.min(SETUP_CAP, tokenCap(leftCents())), systemInstruction: null });
				const { read } = await follow(made.id, SETUP_TIME, logStep(setupLog, false)(made.id));
				touched = deps.clock.now();
				record(setupUsages, read);
				const env = read.environmentId ?? made.environmentId;
				if (env) environmentIds.push(env);
				const fetched = env ? await setupDone(env) : { done: null, refused: null };
				const done = fetched.done;
				if (env && done?.ok && done.stamp === stamp) {
					say(`setup done in ${env}: ${done.postgres}, pnpm ${done.pnpm}, as ${done.user} on ${done.arch}`);
					return env;
				}
				const why = fetched.refused ?? setupFailure(env, done, stamp, read.status);
				reasons.push(why);
				result.errors++;
				say(`setup failed in ${env ?? "an environment"}: ${why}`);
			} finally {
				result.setupMs += deps.clock.now() - started;
			}
		}
		throw new SetupFailed(`the setup failed in ${SETUP_TRIES} new environments: ${reasons.join("; ")}`);
	};

	/** The kit's setup again in environment env, from the copy the first setup kept in /workspace: true when it worked
	 * within SETUP_TRIES turns. API errors go to the caller. */
	const resetup = async (env: string): Promise<boolean> => {
		for (let n = 1; n <= SETUP_TRIES; n++) {
			const started = deps.clock.now();
			const stamp = `${started}-${++setupTurns}`;
			try {
				const made = await deps.api.create({ input: setupInput(stamp, SETUP_KEPT), environment: env, previousId: null, maxTotalTokens: Math.min(SETUP_CAP, tokenCap(leftCents())), systemInstruction: null });
				const { read } = await follow(made.id, SETUP_TIME, logStep(setupLog, false)(made.id));
				touched = deps.clock.now();
				record(setupUsages, read);
				const { done, refused } = await setupDone(env);
				if (done?.ok && done.stamp === stamp) {
					say(`set up again in ${env}`);
					return true;
				}
				result.errors++;
				say(`setting ${env} up again failed (try ${n} of ${SETUP_TRIES}): ${refused ?? setupFailure(env, done, stamp, read.status)}`);
			} finally {
				result.setupMs += deps.clock.now() - started;
			}
		}
		return false;
	};

	let env: string | null = null;
	/** When the kit last saw a turn running in the environment, or a setup turn end; a long gap since may mean Google
	 * restored it. */
	let touched: number | null = null;
	/** When the kit last saw the current turn running: made, or read in progress. */
	let liveAt = 0;
	/** The last turn the conversation goes on from; null starts a fresh conversation in the environment. */
	let last: string | null = null;
	/** A turn made and not yet ended, read again after an API error. */
	let current: string | null = null;
	let pending: Pending = { input: instruction };
	let failedInARow = 0;
	let apiErrorsInARow = 0;
	/** When each API error came, for the rule of six within an hour (second review of #170). */
	const errorTimes: number[] = [];
	/** Ends the stage, first stopping a turn it leaves running. */
	const end = async (stoppedBy: RunResult["stoppedBy"]) => {
		if (current) {
			const id = current;
			current = null;
			const started = deps.clock.now();
			await abandon(id);
			clockMs += deps.clock.now() - started;
		}
		return finish(stoppedBy);
	};
	for (;;) {
		const remaining = limitMs - clockMs;
		if (remaining <= 0) return end("time");
		if (leftCents() < MIN_LEFT_CENTS) return end("cost");
		let ended: TurnEnd;
		progressed = false;
		try {
			if (!env) {
				env = await setup();
				last = null;
				if (leftCents() < MIN_LEFT_CENTS) return finish("cost");
			}
			if (!current && touched !== null && deps.clock.now() - touched >= RESETUP_GAP) {
				say(`${Math.round((deps.clock.now() - touched) / 60_000)} minutes since the last turn ended: the environment is set up again, since Google may have restored it from a snapshot, which empties /opt and /tmp`);
				if (!(await resetup(env))) {
					say(`${env} couldn't be set up again: restarting in a new environment`);
					env = null;
					last = null;
					pending = { input: instruction };
					if (result.restarts >= limits.restarts) return finish("restarts");
					result.restarts++;
					continue;
				}
				if (leftCents() < MIN_LEFT_CENTS) return finish("cost");
			}
			const started = deps.clock.now();
			try {
				if (!current) {
					const cap = tokenCap(leftCents());
					const made = await deps.api.create({ input: pending.input, environment: env, previousId: last, maxTotalTokens: cap, systemInstruction: deps.note, continuationToken: pending.token ?? null });
					current = made.id;
					capCents.set(made.id, agCostCents({ inputTokens: 0, cachedTokens: 0, outputTokens: cap, thoughtTokens: 0, toolUseTokens: 0, searches: 0 }, true));
					liveAt = deps.clock.now();
					sessionIds.push(made.id);
				}
				ended = await follow(current, remaining, logStep(log)(current), (read) => {
					// A good read of the agent's turn breaks a run of API errors (final review of #167, minor 1).
					progressed = true;
					if (read.status === "in_progress") liveAt = deps.clock.now();
				});
				// The gap before the next turn counts from when the kit last saw this one running, so errors reading a turn
				// that had already ended can't hide an idle stop (final review of #167, minor 2).
				touched = liveAt;
			} finally {
				clockMs += deps.clock.now() - started;
			}
		} catch (error) {
			if (isBillingStop(error)) {
				const refusal = error as AgApiError;
				const text = `Google billing refused the request (${refusal.status}: ${refusal.message}): the stage stops, since no wait lifts it. Production's Gemini key is on the same billing account and is refused too.`;
				say(text);
				await end("cost");
				throw new Error(text);
			}
			if (error instanceof SetupFailed) {
				finish("restarts");
				throw error;
			}
			if (error instanceof AgApiError && error.status === 404 && env && !current) {
				say(`Google no longer knows environment ${env}: restarting in a new one`);
				env = null;
				last = null;
				pending = { input: instruction };
				if (result.restarts >= limits.restarts) return finish("restarts");
				result.restarts++;
				continue;
			}
			if (progressed) apiErrorsInARow = 0;
			result.errors++;
			apiErrorsInARow++;
			const now = deps.clock.now();
			errorTimes.push(now);
			const lastHour = errorTimes.filter((at) => now - at < HOUR).length;
			// Good reads between errors break a run, but not the hour's count: a flaky API can't hold the stage for days.
			if (apiErrorsInARow > MAX_ERRORS_IN_A_ROW || lastHour > MAX_ERRORS_IN_A_ROW) {
				await end("time");
				throw error;
			}
			say(`API error (${apiErrorsInARow} in a row, ${lastHour} in the last hour): ${String(error).slice(0, 200)}; waiting 5 minutes`);
			await deps.sleep(ERROR_WAIT);
			continue;
		}
		apiErrorsInARow = 0;
		const { read } = ended;
		record(usages, read);
		if (ended.unread) countAtCap(read.id);
		current = null;
		if (read.status !== "failed") last = read.id;
		if (ended.timedOut || clockMs >= limitMs) return finish("time");
		if (read.status === "incomplete") {
			say("the turn reached its token cap: continuing");
			pending = { input: continueMessage };
			continue;
		}
		if (read.status === "requires_continuation") {
			say("the turn asks to be continued: continuing with its token");
			pending = { input: continueMessage, token: read.continuationToken ?? undefined };
			continue;
		}
		if (read.status === "failed") {
			result.errors++;
			failedInARow++;
			if (failedInARow <= MAX_ERRORS_IN_A_ROW) {
				say(`the turn failed (${read.error ?? "no error given"}; ${failedInARow} in a row): waiting 5 minutes`);
				await deps.sleep(ERROR_WAIT);
				// With no turn to go on from, the next one starts a conversation, which needs the fixed instruction.
				pending = { input: last ? continueMessage : instruction };
				continue;
			}
		}
		failedInARow = 0;
		const over = read.status === "requires_action";
		if (over) {
			result.errors++;
			say("the agent waits on something the kit can't answer");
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
		if (leftCents() < MIN_LEFT_CENTS) return finish("cost");
		if (result.restarts >= limits.restarts) return finish("restarts");
		result.restarts++;
		if (over) {
			say(`restart ${result.restarts} of ${limits.restarts} in a new environment`);
			env = null;
			last = null;
			pending = { input: instruction };
		} else {
			say(`bars missed: restart ${result.restarts} of ${limits.restarts}`);
			pending = { input: restartMessage(last ? continueMessage : instruction, bars) };
		}
	}
}

/** Reads again each turn a spend file in kitDir counted at its token cap, and puts its real cost in place of the cap
 * once Google gives an ended turn's usage, so one unread turn doesn't use up the run's $100 for good (second review of
 * #170). It changes only those files, and gives a line for each turn it recounted. */
export async function recountCapped(kitDir: string, api: Pick<AgApi, "get">, toolUseInInput: boolean): Promise<string[]> {
	const said: string[] = [];
	const names = existsSync(kitDir) ? readdirSync(kitDir).filter((name) => /^spend-.*\.json$/.test(name)) : [];
	for (const name of names) {
		const path = join(kitDir, name);
		let spend: { costUsd?: unknown; countedAtCap?: unknown; [k: string]: unknown };
		try {
			spend = JSON.parse(readFileSync(path, "utf8"));
		} catch {
			continue;
		}
		const capped = spend.countedAtCap;
		if (!capped || typeof capped !== "object") continue;
		let cents = Math.round(finite(spend.costUsd) * 100);
		const left: Record<string, number> = {};
		for (const [id, cap] of Object.entries(capped as Record<string, unknown>)) {
			const read = await api.get(id).catch(() => null);
			if (read && read.status !== "in_progress" && read.usage) {
				const real = agCostCents(read.usage, toolUseInInput);
				cents += real - finite(cap);
				said.push(`turn ${id}, counted at its cap of $${(finite(cap) / 100).toFixed(2)}, cost $${(real / 100).toFixed(2)}`);
			} else left[id] = finite(cap);
		}
		const { countedAtCap: _old, ...rest } = spend;
		writeFileSync(path, `${JSON.stringify({ ...rest, costUsd: cents / 100, ...(Object.keys(left).length > 0 ? { countedAtCap: left } : {}) })}\n`);
	}
	return said;
}
