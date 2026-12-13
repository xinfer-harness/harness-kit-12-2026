// The Managed Agents client of the harness trial (design 2026-12-11, section 4; plan task 1). `MaApi` is the part of the
// API the adapter uses, so tests can give a fake. `followTurn` follows one turn of a session without losing events: it
// opens the stream first, reads the history, then tails the stream, and opens it again whenever the stream ends or
// drops. The agent and the environment are made once, by `pnpm trial:ma-setup`, and their ids kept outside the
// repository.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import Anthropic from "@anthropic-ai/sdk";
import { MODEL } from "./claude-code.ts";

export type MaEvent = { id?: string; type: string; processed_at?: string | null; stop_reason?: { type: string; event_ids?: string[] }; [k: string]: unknown };
export type MaUsage = { listCostCents: number; activeSeconds: number };
export type SessionStatus = "rescheduling" | "running" | "idle" | "terminated";

export interface MaApi {
	createSession(o: {
		agentId: string;
		environmentId: string;
		system: string | null;
		repoUrl: string;
		githubToken: string;
		budgetCents: number;
		title: string;
		instruction: string;
		/** Files uploaded with the Files API, mounted read-only in the sandbox. Only the probe mounts any. */
		files?: { fileId: string; mountPath: string }[];
	}): Promise<string>;
	/** The session's live events. The signal closes the stream. */
	stream(sessionId: string, signal: AbortSignal): Promise<AsyncIterable<MaEvent>>;
	/** The session's events, from `after` on when it is given: a processed_at, and events at that time come again. */
	history(sessionId: string, after?: string): AsyncIterable<MaEvent>;
	/** The ids of the agent's sessions with this title made at or after `since`, newest first. */
	sessionsSince(o: { agentId: string; title: string; since: string }): Promise<string[]>;
	status(sessionId: string): Promise<SessionStatus>;
	/** Allows a tool call that waits on the kit, as the agent's own always_allow policy would. */
	confirm(sessionId: string, toolUseEventId: string): Promise<void>;
	send(sessionId: string, text: string): Promise<void>;
	interrupt(sessionId: string): Promise<void>;
	usage(sessionId: string): Promise<MaUsage>;
}

export type TurnStop = "end_turn" | "budget_reached" | "retries_exhausted" | "requires_action" | "refusal" | "terminated";
/** How a turn ended, and the type of the last session.error in it, such as tool_use_limit_reached_error. */
export type TurnEnd = { stop: TurnStop; error: string | null };

/** Opens in a row that fail with nothing new before the error goes to the caller. */
const MAX_FAILED_OPENS = 6;
/** Status checks in a row that find the session idle, with no new idle event, before the turn counts as ended. */
const IDLE_CHECKS = 5;
/** How long the kit waits on an open stream after an idle that waits on it, before it checks the session. */
const ACTION_WAIT = 60_000;
const backoff = (n: number) => Math.min(30_000, 1000 * 2 ** Math.max(0, n - 1));

/**
 * Follows a session until its turn ends: an idle whose stop reason isn't requires_action, or a terminated status.
 * - Each event goes to onEvent once, by id, across calls that share `seen`. Only an event new to `seen` can end the
 *   turn, so an old idle in the history doesn't.
 * - A stream that ends or drops after new events is opened again at once, and the history fills the gap, read from the
 *   last event seen on. Six opens in
 *   a row that fail with nothing new give the last error to the caller.
 * - The server keeps a quiet stream open with heartbeats. When an open brings nothing new, the kit asks the session's
 *   status: running goes on following, terminated ends the turn, and five idle answers in a row end it too.
 * - An idle with requires_action is passed: the kit allows the tool calls it names. If nothing follows on an open
 *   stream within a minute, the kit closes the stream and asks the status, so a wait it can't answer ends as
 *   requires_action and can't hold the run.
 * - Every stream is closed when the follow ends, and the caller's signal ends the follow.
 */
export async function followTurn(
	api: MaApi,
	sessionId: string,
	seen: Set<string>,
	onEvent: (e: MaEvent) => void,
	opts: { sleep(ms: number, signal?: AbortSignal): Promise<void>; signal?: AbortSignal },
): Promise<TurnEnd> {
	let waitingOnKit = false;
	let error: string | null = null;
	const toAllow = new Set<string>();
	const allowed = new Set<string>();
	let failures = 0;
	let quiet = 0;
	let idleChecks = 0;
	let after: string | undefined;
	const take = (e: MaEvent): TurnStop | null => {
		if (!e.id || seen.has(e.id)) return null;
		seen.add(e.id);
		onEvent(e);
		if (e.type === "session.error") error = String((e.error as { type?: unknown } | undefined)?.type ?? "unknown");
		if (e.type === "session.status_running") {
			waitingOnKit = false;
			error = null;
		}
		if (e.type === "session.status_terminated") return "terminated";
		if (e.type === "session.status_idle") {
			const reason = (e.stop_reason?.type ?? "end_turn") as TurnStop;
			if (reason !== "requires_action") return reason;
			waitingOnKit = true;
			for (const id of e.stop_reason?.event_ids ?? []) if (!allowed.has(id)) toAllow.add(id);
		}
		return null;
	};
	const allow = async () => {
		for (const id of [...toAllow]) {
			await api.confirm(sessionId, id);
			toAllow.delete(id);
			allowed.add(id);
		}
	};
	const stopped = () => new Error("followTurn: stopped by the caller");
	for (;;) {
		if (opts.signal?.aborted) throw stopped();
		const open = new AbortController();
		const close = () => open.abort();
		opts.signal?.addEventListener("abort", close, { once: true });
		let fresh = false;
		let failed: unknown = null;
		const visit = (e: MaEvent) => {
			fresh ||= Boolean(e.id && !seen.has(e.id));
			if (e.processed_at && (!after || e.processed_at > after)) after = e.processed_at;
			return take(e);
		};
		try {
			const live = await api.stream(sessionId, open.signal);
			for await (const e of api.history(sessionId, after)) {
				if (!e.processed_at) continue;
				const stop = visit(e);
				if (stop) return { stop, error };
			}
			await allow();
			const events = live[Symbol.asyncIterator]();
			for (;;) {
				let next: IteratorResult<MaEvent> | "wait";
				if (waitingOnKit) {
					const timer = new AbortController();
					try {
						next = await Promise.race([events.next(), opts.sleep(ACTION_WAIT, timer.signal).then(() => "wait" as const)]);
					} finally {
						timer.abort();
					}
				} else {
					next = await events.next();
				}
				if (next === "wait" || next.done) break;
				const stop = visit(next.value);
				if (stop) return { stop, error };
				await allow();
			}
		} catch (e) {
			if (opts.signal?.aborted) throw stopped();
			failed = e;
		} finally {
			open.abort();
			opts.signal?.removeEventListener("abort", close);
		}
		if (fresh) {
			failures = 0;
			quiet = 0;
			idleChecks = 0;
			continue;
		}
		if (failed) {
			failures++;
			if (failures >= MAX_FAILED_OPENS) throw failed;
			await opts.sleep(backoff(failures));
			continue;
		}
		failures = 0;
		quiet++;
		let status: SessionStatus;
		try {
			status = await api.status(sessionId);
		} catch {
			await opts.sleep(backoff(quiet));
			continue;
		}
		if (status === "terminated") return { stop: "terminated", error };
		if (status === "idle") {
			idleChecks++;
			if (idleChecks >= IDLE_CHECKS) return { stop: waitingOnKit ? "requires_action" : "end_turn", error };
		} else {
			idleChecks = 0;
		}
		await opts.sleep(backoff(quiet));
	}
}

/** The SDK client. The key is passed in, so the environment's ANTHROPIC_API_KEY and ANTHROPIC_AUTH_TOKEN aren't read;
 * the address and the log level are pinned too, so ANTHROPIC_BASE_URL can't send requests elsewhere and ANTHROPIC_LOG
 * can't log a session's body, which holds the GitHub token. */
export function maClient(apiKey: string): Anthropic {
	return new Anthropic({ apiKey, baseURL: "https://api.anthropic.com", logLevel: "warn" });
}

/** The API through the SDK. The key comes from HARNESS_ANTHROPIC_API_KEY; nothing here prints it. */
export function realMaApi(apiKey: string): MaApi {
	const sessions = maClient(apiKey).beta.sessions;
	return {
		async createSession(o) {
			const session = await sessions.create({
				agent: { type: "agent_with_overrides", id: o.agentId, system: o.system },
				environment_id: o.environmentId,
				title: o.title,
				budget: { type: "limit", max_list_cost: { amount: String(o.budgetCents), currency: "USD" } },
				resources: [
					{ type: "github_repository", url: o.repoUrl, authorization_token: o.githubToken, checkout: { type: "branch", name: "main" } },
					...(o.files ?? []).map((f) => ({ type: "file" as const, file_id: f.fileId, mount_path: f.mountPath })),
				],
				initial_events: [{ type: "user.message", content: [{ type: "text", text: o.instruction }] }],
			});
			return session.id;
		},
		async stream(sessionId, signal) {
			return (await sessions.events.stream(sessionId, {}, { signal })) as unknown as AsyncIterable<MaEvent>;
		},
		async *history(sessionId, after) {
			for await (const e of sessions.events.list(sessionId, after ? { "created_at[gte]": after } : {})) yield e as unknown as MaEvent;
		},
		async sessionsSince(o) {
			const ids: string[] = [];
			for await (const s of sessions.list({ agent_id: o.agentId, "created_at[gte]": o.since, order: "desc" })) if (s.title === o.title) ids.push(s.id);
			return ids;
		},
		async status(sessionId) {
			return (await sessions.retrieve(sessionId)).status;
		},
		async confirm(sessionId, toolUseEventId) {
			await sessions.events.send(sessionId, { events: [{ type: "user.tool_confirmation", tool_use_id: toolUseEventId, result: "allow" }] });
		},
		async send(sessionId, text) {
			await sessions.events.send(sessionId, { events: [{ type: "user.message", content: [{ type: "text", text }] }] });
		},
		async interrupt(sessionId) {
			await sessions.events.send(sessionId, { events: [{ type: "user.interrupt" }] });
		},
		async usage(sessionId) {
			const s = await sessions.retrieve(sessionId);
			return { listCostCents: Number(s.usage?.list_cost?.amount ?? 0), activeSeconds: Number(s.usage?.active_seconds ?? 0) };
		},
	};
}

export const AGENT_NAME = "harness-trial-managed-agents";
export const ENVIRONMENT_NAME = "harness-trial";

/** The agent and the environment, made once: as shipped, with the full toolset and its defaults, and a cloud
 * environment with the default networking and no packages. Their ids are kept in `file`. When the agent can't be made,
 * the environment made for it is deleted, so a second try doesn't leave one behind. */
export async function ensureSetup(apiKey: string, file: string, client: Anthropic = maClient(apiKey)): Promise<{ agentId: string; environmentId: string }> {
	if (existsSync(file)) return JSON.parse(readFileSync(file, "utf8")) as { agentId: string; environmentId: string };
	const environment = await client.beta.environments.create({ name: ENVIRONMENT_NAME, config: { type: "cloud" } });
	let agent: { id: string };
	try {
		agent = await client.beta.agents.create({ name: AGENT_NAME, model: MODEL, tools: [{ type: "agent_toolset_20260401" }] });
	} catch (error) {
		await client.beta.environments.delete(environment.id).catch(() => {});
		throw error;
	}
	const ids = { agentId: agent.id, environmentId: environment.id };
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, `${JSON.stringify(ids, null, 2)}\n`);
	return ids;
}
