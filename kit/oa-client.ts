// The OpenAI Agents API client for the harness trial (task #144; design 2026-12-11, section 7). It starts a session in
// an OpenAI-hosted sandbox and follows one turn of its events. The docs say streams "do not replay missed events.
// After a disconnect, retrieve the session and its saved items", so a stream that drops or ends without a stop is
// followed by the session's status and its saved items, and is opened again while the session still runs. The client
// reads no OPENAI_ variable: openAiEnvRefusal lets the kit refuse to start while one is set, because the SDK reads
// OPENAI_BASE_URL, OPENAI_LOG and OPENAI_CUSTOM_HEADERS by itself.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import OpenAI from "openai";

/** The model of a new run: gpt-6.3-astra from oa-3 (task #177). oa-1, oa-2 and their changes ran gpt-6.2-astra. */
export const OA_MODEL = "gpt-6.3-astra";

export type OaEvent = { type: string; [k: string]: unknown };
export type OaItem = { id: string; type: string; [k: string]: unknown };
export type OaUsage = { inputTokens: number; cachedTokens: number; outputTokens: number; consumedCents: number | null };
export type OaStatus = { status: "idle" | "in_progress" | "requires_action" | "failed" | "budget_reached"; error: string | null };
export type OaEnvironment = {
	/** Left out, the API version decides, as shipped. */
	network?: { access: "enabled" | "restricted"; allowed_domains?: string[] };
	packages?: { system?: string[]; npm?: string[] };
	setup_commands?: { command: string }[];
};
/** A file put in the sandbox before the agent starts: its path under /workspace and its contents in base64. */
export type OaFile = { path: string; data: string };

export interface OaApi {
	createSession(o: { instructions: string | null; environment: OaEnvironment; vaultId: string | null; budgetCents: number; instruction: string; files?: OaFile[] }): Promise<string>;
	/** The session's events from now on. Aborting the signal closes the stream. */
	stream(sessionId: string, signal: AbortSignal): Promise<AsyncIterable<OaEvent>>;
	status(sessionId: string): Promise<OaStatus>;
	items(sessionId: string): AsyncIterable<OaItem>;
	send(sessionId: string, text: string): Promise<void>;
	cancel(sessionId: string): Promise<void>;
	usage(sessionId: string): Promise<OaUsage>;
}

/** failed is a turn that failed in a session that goes on; session_failed and idle_timeout are a session that can't. */
export type OaTurnEnd = "completed" | "failed" | "cancelled" | "requires_action" | "budget_reached" | "session_failed" | "idle_timeout" | "aborted";

/** How long the kit waits before it opens a stream again. */
const REOPEN_WAIT = 5_000;

const abortableSleep = (ms: number, signal?: AbortSignal) =>
	new Promise<void>((resolve) => {
		if (signal?.aborted) return resolve();
		const timer = setTimeout(resolve, ms);
		signal?.addEventListener("abort", () => (clearTimeout(timer), resolve()), { once: true });
	});

/** A failed session's end: its idle_timeout is named apart, since the sandbox expired with it. */
function failedEnd(error: string | null): { stop: OaTurnEnd; error?: string } {
	const text = error ?? "the session failed";
	return { stop: /\bidle_timeout\b/.test(text) ? "idle_timeout" : "session_failed", error: text };
}

/** What a stream event means for the turn, or null when the turn goes on. */
function stopOf(event: OaEvent, rootTurn: string | null): { stop: OaTurnEnd; error?: string } | null {
	const ofRoot = rootTurn === null || event.turn_id === undefined || event.turn_id === rootTurn;
	switch (event.type) {
		case "agent.session.turn.completed":
			return ofRoot ? { stop: "completed" } : null;
		case "agent.session.turn.failed":
			return ofRoot ? { stop: "failed" } : null;
		case "agent.session.turn.cancelled":
			return ofRoot ? { stop: "cancelled" } : null;
		case "agent.session.requires_action":
			return { stop: "requires_action" };
		case "agent.session.budget_reached":
			return { stop: "budget_reached" };
		case "agent.session.failed":
			return failedEnd(((event.session as { error?: string | null } | undefined)?.error ?? null) as string | null);
		case "error": {
			const error = event.error as { code?: string; message?: string } | undefined;
			return { stop: "failed", error: [error?.code, error?.message].filter(Boolean).join(": ") || "an error event" };
		}
		default:
			return null;
	}
}

/** The end a session's status gives, when a stream ended without one. Null while the session still runs. */
function stopOfStatus(s: OaStatus): { stop: OaTurnEnd; error?: string } | null {
	if (s.status === "in_progress") return null;
	if (s.status === "idle") return { stop: "completed" };
	if (s.status === "failed") return failedEnd(s.error);
	return { stop: s.status };
}

/** Follows one turn: hands each item to onItem once, when it is done, and returns how the turn ended. A stream that
 * drops or ends without a stop is followed by the session's status and its saved items that are done; while the
 * session runs, it is opened again after a short wait, as often as it takes, since a long command can keep a stream
 * quiet. The caller's signal ends the follow with "aborted". Each stream is closed before this returns. */
export async function followOaTurn(
	api: OaApi,
	sessionId: string,
	seen: Set<string>,
	onItem: (item: OaItem) => void,
	o: { signal?: AbortSignal; sleep?: (ms: number, signal?: AbortSignal) => Promise<void> } = {},
): Promise<{ stop: OaTurnEnd; error?: string }> {
	const sleep = o.sleep ?? abortableSleep;
	const hand = (item: OaItem) => {
		if (seen.has(item.id)) return;
		seen.add(item.id);
		onItem(item);
	};
	let rootTurn: string | null = null;
	for (;;) {
		if (o.signal?.aborted) return { stop: "aborted" };
		const close = new AbortController();
		const onAbort = () => close.abort();
		o.signal?.addEventListener("abort", onAbort, { once: true });
		try {
			const events = await api.stream(sessionId, close.signal);
			for await (const event of events) {
				if (o.signal?.aborted) return { stop: "aborted" };
				if (event.type === "agent.session.turn.created" && rootTurn === null && !event.subagent_id) rootTurn = (event.turn_id as string | undefined) ?? null;
				// item.added carries an item as it starts; item.done carries it finished, with a command's output and exit
				// code, so items are handed when they are done.
				if (event.type === "agent.session.turn.item.done" && event.item) hand(event.item as OaItem);
				const stop = stopOf(event, rootTurn);
				if (stop) return stop;
			}
		} catch (error) {
			if (o.signal?.aborted) return { stop: "aborted" };
			if (!isDrop(error)) throw error;
		} finally {
			close.abort();
			o.signal?.removeEventListener("abort", onAbort);
		}
		// The stream ended without a stop: the status says whether the turn did, and the saved items fill the gap.
		const status = await api.status(sessionId);
		for await (const item of api.items(sessionId)) if (item.status !== "in_progress") hand(item);
		const stop = stopOfStatus(status);
		if (stop) return stop;
		// No signal: the wait is short, and the loop's first line reads the caller's signal after it.
		await sleep(REOPEN_WAIT);
	}
}

/** OpenAI's codes for a usage or billing limit. Waiting doesn't lift one: on 2026-12-11 oa-1's turns were refused with
 * usage_limit_exceeded for two hours, until the organization's credit was raised. A rate limit isn't one of them. */
const BILLING = /\b(usage_limit_exceeded|insufficient_quota|billing_hard_limit_reached|billing_not_active)\b/;

/** Whether a turn's error text, or an API error, is a refusal for a usage or billing limit. */
export function isBillingRefusal(error: unknown): boolean {
	const text = error instanceof OpenAI.APIError ? `${error.code ?? ""} ${error.message}` : String(error ?? "");
	return BILLING.test(text);
}

/** A stream that broke off, as opposed to a request the API refused. The SDK's API errors carry a status; a dropped
 * connection doesn't. */
function isDrop(error: unknown): boolean {
	return !(error instanceof OpenAI.APIError && typeof error.status === "number");
}

/** Refuses a kit environment holding any OPENAI_ variable, by name only: the SDK would read some of them itself. */
export function openAiEnvRefusal(env: NodeJS.ProcessEnv): string | null {
	const names = Object.keys(env).filter((name) => name.startsWith("OPENAI_")).sort();
	return names.length === 0 ? null : `unset ${names.join(", ")} first: the openai SDK reads OPENAI_ variables by itself`;
}

/** gpt-6.3-astra's list prices in cents for a million tokens, the same as gpt-6.2-astra's, and a 4 GB container's in
 * cents for 20 minutes. */
const CENTS = { input: 800, cached: 40, output: 4000, container20Min: 12 };

/** The list cost of a stage: tokens at the model's rates plus the container's time, rounded up to a cent.
 * input_tokens includes the cached tokens. */
export function listCostCents(usage: OaUsage, containerMinutes: number): number {
	const fresh = Math.max(0, usage.inputTokens - usage.cachedTokens);
	const tokens = (fresh * CENTS.input + usage.cachedTokens * CENTS.cached + usage.outputTokens * CENTS.output) / 1_000_000;
	return Math.ceil(tokens + (containerMinutes / 20) * CENTS.container20Min - 1e-9);
}

type Fetch = (url: string | URL | Request, init?: RequestInit) => Promise<Response>;

/** The SDK's client with every setting given, so nothing comes from the environment; the kit also refuses to start
 * while an OPENAI_ variable is set. */
export function oaClient(apiKey: string, o: { fetch?: Fetch } = {}): OpenAI {
	return new OpenAI({
		apiKey,
		adminAPIKey: null,
		organization: null,
		project: null,
		webhookSecret: null,
		baseURL: "https://api.openai.com/v1",
		logLevel: "off",
		maxRetries: 2,
		...(o.fetch ? { fetch: o.fetch } : {}),
	});
}

export const VAULT_NAME = "harness-trial";

/** The vault, made once: one credential that gives the sandbox GITHUB_TOKEN as a placeholder, which OpenAI's egress
 * proxy swaps for the trial's GitHub token on the way to github.com only. Its ids are kept in `file`. */
export async function ensureOaSetup(apiKey: string, githubToken: string, file: string, o: { fetch?: Fetch } = {}): Promise<{ vaultId: string; credentialId: string }> {
	if (existsSync(file)) return JSON.parse(readFileSync(file, "utf8")) as { vaultId: string; credentialId: string };
	const vaults = oaClient(apiKey, o).beta.agents.vaults;
	const vault = await vaults.create({ name: VAULT_NAME });
	const credential = await vaults.credentials.create(vault.id, {
		name: "github",
		auth: { type: "environment_variable", secret_name: "GITHUB_TOKEN", secret_value: githubToken, networking: { type: "limited", allowed_hosts: ["github.com"] } },
	} as unknown as Parameters<typeof vaults.credentials.create>[1]);
	const ids = { vaultId: vault.id, credentialId: (credential as { id: string }).id };
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, `${JSON.stringify(ids, null, 2)}\n`);
	return ids;
}

/** The real API, over the openai SDK's client.beta.agents. */
export function realOaApi(apiKey: string, o: { fetch?: Fetch } = {}): OaApi {
	const sessions = oaClient(apiKey, o).beta.agents.sessions;
	return {
		async createSession(s) {
			const body = {
				agent: { model: OA_MODEL, ...(s.instructions === null ? {} : { instructions: s.instructions }), tools: [{ type: "web_search" as const }] },
				environment: { type: "openai_hosted" as const, ...s.environment, ...(s.files?.length ? { files: s.files.map((f) => ({ type: "inline" as const, path: f.path, data: f.data })) } : {}) },
				spend_control: { limit: s.budgetCents },
				...(s.vaultId === null ? {} : { vault_ids: [s.vaultId] }),
				input: [{ role: "user" as const, content: [{ type: "input_text" as const, text: s.instruction }] }],
			};
			const session = await sessions.create(body as unknown as Parameters<typeof sessions.create>[0]);
			return (session as { id: string }).id;
		},
		async stream(sessionId, signal) {
			return (await sessions.events.stream(sessionId, undefined, { signal })) as unknown as AsyncIterable<OaEvent>;
		},
		async status(sessionId) {
			const session = await sessions.retrieve(sessionId);
			return { status: session.status, error: session.error ?? null };
		},
		async *items(sessionId) {
			for await (const item of sessions.items.list(sessionId)) yield item as unknown as OaItem;
		},
		async send(sessionId, text) {
			await sessions.events.create(sessionId, { events: [{ type: "agent.session.input.message", input: [{ role: "user", content: [{ type: "input_text", text }] }] }] } as unknown as Parameters<typeof sessions.events.create>[1]);
		},
		async cancel(sessionId) {
			await sessions.events.create(sessionId, { events: [{ type: "agent.session.input.cancel" }] } as unknown as Parameters<typeof sessions.events.create>[1]);
		},
		async usage(sessionId) {
			const session = await sessions.retrieve(sessionId);
			const u = session.usage;
			return {
				inputTokens: u?.input_tokens ?? 0,
				cachedTokens: u?.input_tokens_details?.cached_tokens ?? 0,
				outputTokens: u?.output_tokens ?? 0,
				consumedCents: session.spend_control?.consumed ?? null,
			};
		},
	};
}
