// The plain Claude Code adapter: runs `claude -p` in a run's repository with the run's own config, counts active time
// and list-price cost from the stream, checks the visible bars when the agent stops, and restarts it with the fixed
// continue message, at most three times. A subscription usage limit waits for the reset and continues the same
// session; the wait counts as neither time nor a restart. The agent is never told which bar was missed.
import { spawn as nodeSpawn } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { replyCost } from "../lib/sessions.ts";
import type { Bars } from "./bars.ts";
import { agentEnv, claudeArgs, makeRunTemp } from "./claude-config.ts";
import { fileStem, type Group, hasAccounts, usesCompose } from "./group.ts";
import type { Limits, RunFolder } from "./run-folder.ts";

export const MODEL = "claude-opus-5-5";
const HOUR = 3_600_000;
const UNPARSED_LIMIT_WAIT = 60 * 60_000;
const LIMIT_MARGIN = 60_000;
const ERROR_WAIT = 5 * 60_000;
const MAX_ERRORS_IN_A_ROW = 5;
/** Web search is billed at $10 per 1,000 searches. */
const SEARCH_USD = 0.01;

export type Spawn = (
	cmd: string,
	args: string[],
	opts: { cwd: string; env: Record<string, string>; timeoutMs: number; signal: AbortSignal; onLine(line: string): void; onStderr?(text: string): void },
) => Promise<{ code: number; timedOut: boolean }>;

export interface RunDeps {
	spawn: Spawn;
	clock: { now(): number };
	sleep(ms: number): Promise<void>;
	bars(folder: RunFolder): Promise<Bars>;
	token: string;
	claude?: string;
	say?(text: string): void;
}

export interface RunResult {
	stoppedBy: "goal" | "time" | "cost" | "restarts";
	restarts: number;
	limitWaits: { at: number; ms: number; parsed: boolean }[];
	errors: number;
	activeMs: number;
	costUsd: number;
	/** Claude Code's own cost estimate, summed over its result events, as a check on ours. */
	reportedCostUsd: number;
	unpriced: string[];
	sessionIds: string[];
	bars: Bars[];
	log: string;
}

/** The note a plain run gets in its system prompt from group 2: the block quote under environment-note.md's "Note"
 * heading, as one line, and for group 3 the one under "Group 3" after it. A Managed Agents run reads "Managed Agents"
 * and "Managed Agents, group 3" instead, and an OpenAI Agents API run "OpenAI Agents API" and "OpenAI Agents API, group
 * 3", an Antigravity run "Antigravity agent" and "Antigravity agent, group 3", with "Antigravity agent, group 1"
 * alone in group 1, and an AgentCore harness run "AgentCore harness" and "AgentCore harness, group 3" (its
 * repository's note is added by ac-run.ts); each gets an error while its headings are missing. */
export function environmentNote(group: Group, agent: "plain-claude-code" | "managed-agents" | "openai-agents" | "antigravity" | "agentcore" = "plain-claude-code"): string {
	const text = readFileSync(join(import.meta.dirname, "..", "docs", "environment-note.md"), "utf8");
	const quote = (heading: string) => {
		const section = text.split(/^## /m).find((part) => part.startsWith(`${heading}\n`)) ?? "";
		const lines = section.split("\n").filter((line) => line.startsWith(">"));
		if (lines.length === 0) throw new Error(`environment-note.md needs a block quote under "## ${heading}"`);
		return lines.map((line) => line.replace(/^> ?/, "")).join(" ").trim();
	};
	const headings = { "plain-claude-code": ["Note", "Group 3"], "managed-agents": ["Managed Agents", "Managed Agents, group 3"], "openai-agents": ["OpenAI Agents API", "OpenAI Agents API, group 3"], antigravity: ["Antigravity agent", "Antigravity agent, group 3"], agentcore: ["AgentCore harness", "AgentCore harness, group 3"] };
	const [note, third] = headings[agent];
	// An Antigravity agent's shell starts outside its repository (probe, 2026-12-12), so its group 1 gets a note too.
	if (agent === "antigravity" && group === 1) return quote("Antigravity agent, group 1");
	return usesCompose(group) ? `${quote(note)} ${quote(third)}` : quote(note);
}

/** The fixed instruction and continue message, from instruction.md's two block quotes. */
export function messages(): { instruction: string; continueMessage: string } {
	const text = readFileSync(join(import.meta.dirname, "..", "docs", "instruction.md"), "utf8");
	const quotes = text
		.split(/\n## /)
		.map((part) => part.split("\n").filter((line) => line.startsWith(">")))
		.filter((lines) => lines.length > 0)
		.map((lines) => lines.map((line) => line.replace(/^> ?/, "")).join(" ").trim());
	if (quotes.length !== 2) throw new Error("instruction.md needs exactly two block quotes");
	return { instruction: quotes[0], continueMessage: quotes[1] };
}

/** The message on a restart after missed bars: the fixed continue message, then the bars the kit's check missed and the
 * tests that failed in its run of pnpm test:all, or, when the output names none, the end of that output. The check runs
 * the agent's own tests on a fresh clone of what it pushed, so an agent whose own run passes still learns what failed. */
export function restartMessage(continueMessage: string, bars: Bars): string {
	if (bars.unchecked) return [continueMessage, "", `The kit couldn't check what you pushed: ${bars.unchecked}.`].join("\n");
	const lines = [continueMessage, "", "The kit ran `pnpm test:all` on a fresh clone of what you pushed. It missed these bars:"];
	lines.push(...bars.misses.map((miss) => `- ${miss}`));
	if (bars.failed.length > 0) lines.push("", "These tests failed in that run:", ...bars.failed.map((name) => `- ${name}`));
	else if (bars.outputEnd.length > 0) lines.push("", "The end of its output:", "```", ...bars.outputEnd, "```");
	return lines.join("\n");
}

type Event = { type?: string; subtype?: string; is_error?: boolean; result?: unknown; session_id?: string; total_cost_usd?: number; rate_limit_info?: { status?: string; resetsAt?: number }; message?: { id?: string; model?: string; usage?: Record<string, unknown> }; event?: { type?: string; message?: { id?: string; model?: string; usage?: Record<string, unknown> }; usage?: Record<string, unknown> } };

const LIMIT_TEXT = /usage limit|hit your (usage )?limit|out of (extra )?usage/i;

/** A usage limit in one process's events: the reset time when the stream or the text gives one. */
export function parseLimit(events: Event[]): { resetAtMs: number | null } | null {
	const rejected = events.filter((e) => e.type === "rate_limit_event" && e.rate_limit_info?.status === "rejected").at(-1);
	const result = events.filter((e) => e.type === "result").at(-1);
	if (rejected && (!result || result.is_error) && typeof rejected.rate_limit_info?.resetsAt === "number") {
		return { resetAtMs: rejected.rate_limit_info.resetsAt * 1000 };
	}
	const text = typeof result?.result === "string" ? result.result : "";
	if (!result?.is_error || !LIMIT_TEXT.test(text)) return null;
	const epoch = text.match(/\|(\d{10})\b/);
	return { resetAtMs: epoch ? Number(epoch[1]) * 1000 : null };
}

type Usage = Record<string, unknown>;

/**
 * A run's cost, counted from its stream. Each session costs the larger of two counts:
 * - Claude Code's own total, from the session's last result event. It covers the whole session, resumed processes and
 *   subagents included. A -p process can report it twice, when background work ends after its first result.
 * - The kit's count of the session's replies at list prices. A reply's output tokens are known only at its end, from the
 *   message_delta event that --include-partial-messages adds: assistant events carry the usage from the reply's start.
 *   Subagents' replies aren't streamed, so this count misses their output. It holds the cost while a process runs, and
 *   when a process ends without a result.
 */
export function costCounter() {
	const sessions = new Map<string, { total: number | null; replies: Map<string, { model: string; usage: Usage; usd: number }> }>();
	const unpriced = new Set<string>();
	let current: { id: string; model: string } | null = null;
	const of = (id: string) => {
		let one = sessions.get(id);
		if (!one) sessions.set(id, (one = { total: null, replies: new Map() }));
		return one;
	};
	const reply = (session: string, id: string, model: string, usage: Usage) => {
		const replies = of(session).replies;
		const before = replies.get(id)?.usage ?? {};
		// Later events of a reply bring its final output tokens; the cache-write split comes only with its start.
		const merged: Usage = {
			...before,
			...usage,
			cache_creation: usage.cache_creation ?? before.cache_creation,
			output_tokens: Math.max(Number(before.output_tokens ?? 0), Number(usage.output_tokens ?? 0)),
		};
		const one = replyCost(model, merged as Parameters<typeof replyCost>[1]);
		if (one === null) unpriced.add(model);
		const searches = Number((merged.server_tool_use as { web_search_requests?: number } | undefined)?.web_search_requests ?? 0);
		replies.set(id, { model, usage: merged, usd: (one ?? 0) + searches * SEARCH_USD });
	};
	const sum = (values: Iterable<number>) => [...values].reduce((a, b) => a + b, 0);
	return {
		add(event: Event, session: string) {
			const id = event.session_id ?? session;
			if (event.type === "result" && typeof event.total_cost_usd === "number") of(id).total = event.total_cost_usd;
			const m = event.message;
			if (event.type === "assistant" && m?.id && m.model && m.usage) reply(id, m.id, m.model, m.usage);
			const e = event.type === "stream_event" ? event.event : undefined;
			if (e?.type === "message_start" && e.message?.id && e.message.model) {
				current = { id: e.message.id, model: e.message.model };
				if (e.message.usage) reply(id, current.id, current.model, e.message.usage);
			}
			if (e?.type === "message_delta" && e.usage && current) reply(id, current.id, current.model, e.usage);
		},
		usd: () => sum([...sessions.values()].map((one) => Math.max(one.total ?? 0, sum([...one.replies.values()].map((r) => r.usd))))),
		reportedUsd: () => sum([...sessions.values()].map((one) => one.total ?? 0)),
		unpriced: () => [...unpriced].sort(),
	};
}

export async function runClaudeCode(folder: RunFolder, limits: Limits, deps: RunDeps): Promise<RunResult> {
	const temp = makeRunTemp(folder.runId);
	try {
		return await runSessions(folder, limits, deps, temp);
	} finally {
		rmSync(temp, { recursive: true, force: true });
	}
}

async function runSessions(folder: RunFolder, limits: Limits, deps: RunDeps, temp: string): Promise<RunResult> {
	const { instruction, continueMessage } = messages();
	const say = deps.say ?? (() => {});
	mkdirSync(folder.logs, { recursive: true });
	const log = join(folder.logs, `run-${fileStem(folder.group)}.jsonl`);
	const env = agentEnv(folder.dir, deps.token, temp);
	// From group 2, the system prompt says how the agent's commands get a Postgres server; the instruction stays the same.
	const note = hasAccounts(folder.group) ? ["--append-system-prompt", environmentNote(folder.group)] : [];
	const limitMs = limits.hours * HOUR;
	const count = costCounter();
	const sessionIds: string[] = [];
	const result: RunResult = { stoppedBy: "time", restarts: 0, limitWaits: [], errors: 0, activeMs: 0, costUsd: 0, reportedCostUsd: 0, unpriced: [], sessionIds, bars: [], log };
	const cost = () => count.usd();
	const finish = (stoppedBy: RunResult["stoppedBy"]) => {
		const round = (usd: number) => Math.round(usd * 1e6) / 1e6;
		Object.assign(result, { stoppedBy, costUsd: round(cost()), reportedCostUsd: round(count.reportedUsd()), unpriced: count.unpriced() });
		say(`stopped: ${stoppedBy}`);
		return result;
	};
	let prompt = instruction;
	let session: string | null = null;
	let errorsInARow = 0;
	for (;;) {
		const remaining = limitMs - result.activeMs;
		if (remaining <= 0) return finish("time");
		if (cost() >= limits.usd) return finish("cost");
		const args = ["-p", prompt, ...(session ? ["--resume", session] : []), "--output-format", "stream-json", "--verbose", "--include-partial-messages", "--model", MODEL, ...claudeArgs(folder.config), ...note];
		const events: Event[] = [];
		const stop = new AbortController();
		const started = deps.clock.now();
		say(session ? `resuming session ${session}` : "starting a new session");
		const ended = await deps.spawn(deps.claude ?? "claude", args, {
			cwd: folder.repo,
			env,
			timeoutMs: remaining,
			signal: stop.signal,
			onStderr: (text) => appendFileSync(join(folder.logs, `stderr-${fileStem(folder.group)}.log`), text),
			onLine: (line) => {
				let event: Event | null = null;
				try {
					event = JSON.parse(line) as Event;
				} catch {}
				// A streamed reply's text pieces repeat what its assistant event holds, so the log and the event list keep
				// only the stream's message events, which carry each reply's usage.
				const piece = event?.type === "stream_event" && Boolean(event.event?.type?.startsWith("content_block_"));
				if (!piece) appendFileSync(log, `${line}\n`);
				if (!event || piece) return;
				if (event.type !== "stream_event") events.push(event);
				if (event.session_id && !sessionIds.includes(event.session_id)) sessionIds.push(event.session_id);
				if (event.type === "system" && event.subtype === "init" && event.session_id) session = event.session_id;
				count.add(event, session ?? "");
				if (cost() >= limits.usd) stop.abort();
			},
		});
		result.activeMs += deps.clock.now() - started;
		if (stop.signal.aborted) return finish("cost");
		if (ended.timedOut || result.activeMs >= limitMs) return finish("time");
		const limit = parseLimit(events);
		if (limit) {
			const now = deps.clock.now();
			const ms = limit.resetAtMs === null ? UNPARSED_LIMIT_WAIT : Math.max(0, limit.resetAtMs - now) + LIMIT_MARGIN;
			result.limitWaits.push({ at: now, ms, parsed: limit.resetAtMs !== null });
			say(`usage limit: waiting ${Math.round(ms / 60_000)} minutes`);
			await deps.sleep(ms);
			// With no session yet, a new one starts, and it needs the instruction.
			prompt = session ? continueMessage : instruction;
			continue;
		}
		const outcome = events.filter((e) => e.type === "result").at(-1);
		if ((!outcome && ended.code !== 0) || outcome?.is_error) {
			result.errors++;
			errorsInARow++;
			if (errorsInARow <= MAX_ERRORS_IN_A_ROW) {
				say(`the process ended with an error (${errorsInARow} in a row): waiting 5 minutes`);
				await deps.sleep(ERROR_WAIT);
				prompt = session ? continueMessage : instruction;
				continue;
			}
		}
		errorsInARow = 0;
		const bars = await deps.bars(folder);
		result.bars.push(bars);
		if (bars.met) return finish("goal");
		if (result.restarts >= limits.restarts) return finish("restarts");
		result.restarts++;
		say(`bars missed: restart ${result.restarts} of ${limits.restarts}`);
		prompt = restartMessage(continueMessage, bars);
	}
}

/** Runs a process in a group of its own, so the time limit or the cost limit stops everything it started. */
export const realSpawn: Spawn = (cmd, args, opts) =>
	new Promise((resolve, reject) => {
		const child = nodeSpawn(cmd, args, { cwd: opts.cwd, env: opts.env, stdio: ["ignore", "pipe", "pipe"], detached: true });
		createInterface({ input: child.stdout }).on("line", (line) => opts.onLine(line));
		child.stderr.setEncoding("utf8").on("data", (text: string) => opts.onStderr?.(text));
		let timedOut = false;
		const kill = () => {
			for (const [signal, delay] of [["SIGTERM", 0], ["SIGKILL", 15_000]] as const) {
				setTimeout(() => {
					try {
						if (child.pid) process.kill(-child.pid, signal);
					} catch {}
				}, delay).unref();
			}
		};
		const timer = setTimeout(() => {
			timedOut = true;
			kill();
		}, opts.timeoutMs);
		opts.signal.addEventListener("abort", kill);
		// When the main process exits, whatever it left running in its group goes too. A leftover process would keep the
		// output open, so the call would wait for the time limit, and it could change the run's folder while the kit works.
		child.on("exit", kill);
		child.on("error", (error) => {
			clearTimeout(timer);
			reject(error);
		});
		child.on("close", (code) => {
			clearTimeout(timer);
			resolve({ code: code ?? 1, timedOut });
		});
	});
