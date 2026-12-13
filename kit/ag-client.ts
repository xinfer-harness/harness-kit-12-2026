// The Gemini API client for the harness trial's Antigravity run (task #167; design 2026-12-12, sections 4, 6 and 7).
// It calls Google's Interactions and Environments endpoints with plain fetch, not Google's SDK, which reads
// GEMINI_API_KEY and GOOGLE_API_KEY by itself: the kit refuses to start while either is set (agEnvRefusal). The key
// goes only in the x-goog-api-key header, never in an address, a body or an error message.

export const AG_AGENT = "antigravity-preview-09-2026";
export const AG_MODEL = "gemini-4-neon";
/** The trial key is deleted on this day (Sam, 2026-12-12): Google's API keys can't be set to expire. */
export const KEY_END = "2027-03-12";

const BASE = "https://generativelanguage.googleapis.com/v1beta";

/** requires_continuation is in the API reference, with a token to pass back unchanged on the next interaction. */
export type AgStatus = "in_progress" | "requires_action" | "requires_continuation" | "completed" | "failed" | "cancelled" | "incomplete";
export type AgUsage = { inputTokens: number; cachedTokens: number; outputTokens: number; thoughtTokens: number; toolUseTokens: number; searches: number };
export type AgStep = { type: string; [k: string]: unknown };
export type AgInteraction = {
	id: string;
	status: AgStatus;
	environmentId: string | null;
	steps: AgStep[];
	usage: AgUsage | null;
	/** The usage object as Google sent it, which the probe keeps to see what total_tokens counts. */
	rawUsage: Record<string, unknown> | null;
	continuationToken: string | null;
	error: string | null;
};
export type AgSource = { type: "repository"; source: string; target: string } | { type: "inline"; target: string; content: string; encoding?: "base64" };
export type AgEnvironment = { type: "remote"; sources: AgSource[]; network: { allowlist: { domain: string; transform?: Record<string, string> }[] } };

export interface AgApi {
	create(o: { input: string; environment: AgEnvironment | string; previousId: string | null; maxTotalTokens: number; systemInstruction: string | null; continuationToken?: string | null }): Promise<AgInteraction>;
	get(id: string): Promise<AgInteraction>;
	cancel(id: string): Promise<void>;
	/** A file from the environment, or null when it isn't there. */
	download(environmentId: string, path: string): Promise<Buffer | null>;
}

/** A refusal from the API: its HTTP status and Google's message. */
export class AgApiError extends Error {
	readonly status: number;
	constructor(status: number, message: string) {
		super(message);
		this.status = status;
		this.name = "AgApiError";
	}
}

const count = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : 0);

function usageOf(raw: unknown): AgUsage | null {
	if (!raw || typeof raw !== "object") return null;
	const u = raw as Record<string, unknown>;
	const grounding = Array.isArray(u.grounding_tool_count) ? (u.grounding_tool_count as { type?: string; count?: unknown }[]) : [];
	return {
		inputTokens: count(u.total_input_tokens),
		cachedTokens: count(u.total_cached_tokens),
		outputTokens: count(u.total_output_tokens),
		thoughtTokens: count(u.total_thought_tokens),
		toolUseTokens: count(u.total_tool_use_tokens),
		searches: grounding.filter((g) => g.type === "google_search").reduce((sum, g) => sum + count(g.count), 0),
	};
}

function interactionOf(body: Record<string, unknown>): AgInteraction {
	const error = body.error && typeof body.error === "object" ? (body.error as { message?: unknown }).message : null;
	const raw = body.usage && typeof body.usage === "object" ? (body.usage as Record<string, unknown>) : null;
	return {
		id: String(body.id ?? ""),
		status: String(body.status ?? "in_progress") as AgStatus,
		environmentId: typeof body.environment_id === "string" ? body.environment_id : null,
		steps: Array.isArray(body.steps) ? (body.steps as AgStep[]) : [],
		usage: usageOf(raw),
		rawUsage: raw,
		continuationToken: typeof body.continuation_token === "string" ? body.continuation_token : null,
		error: typeof error === "string" ? error : null,
	};
}

/** Polls an interaction until it leaves in_progress, handing each new step once, by its index, and each successful
 * read to onRead. An aborted signal ends the wait and gives the last read. */
export async function followAgTurn(
	api: AgApi,
	id: string,
	o: { pollMs: number; sleep(ms: number, signal?: AbortSignal): Promise<void>; signal: AbortSignal; onStep(step: AgStep, index: number): void; onRead?(read: AgInteraction): void },
): Promise<AgInteraction> {
	let handed = 0;
	for (;;) {
		const read = await api.get(id);
		o.onRead?.(read);
		for (; handed < read.steps.length; handed++) o.onStep(read.steps[handed], handed);
		if (read.status !== "in_progress" || o.signal.aborted) return read;
		await o.sleep(o.pollMs, o.signal);
		if (o.signal.aborted) return read;
	}
}

/** Refuses a kit environment holding a variable Google's tools read by themselves, by name only. */
export function agEnvRefusal(env: NodeJS.ProcessEnv): string | null {
	const names = ["GEMINI_API_KEY", "GOOGLE_API_KEY"].filter((name) => env[name] !== undefined);
	return names.length === 0 ? null : `unset ${names.join(", ")} first: Google's SDK and CLI read them by themselves`;
}

/** Refuses the trial key on and after its end date, UTC. */
export function keyEndRefusal(now: Date): string | null {
	return now.toISOString().slice(0, 10) < KEY_END ? null : `the trial's Gemini key ends on ${KEY_END}: delete it in AI Studio and remove HARNESS_GEMINI_API_KEY from .env`;
}

/** Gemini 4 Neon's prices in cents for a million tokens, and a Google Search's in cents. total_input_tokens includes
 * the cached tokens; thinking is priced as output. */
const CENTS = { input: 300, cached: 15, output: 1500, search: 1.4 };

/** The cost of an interaction's usage, rounded up to a cent. Tool-use tokens are priced as input unless the probe
 * showed they are already in total_input_tokens. */
export function agCostCents(u: AgUsage, toolUseInInput: boolean): number {
	const fresh = Math.max(0, u.inputTokens - u.cachedTokens) + (toolUseInInput ? 0 : u.toolUseTokens);
	const cents = (fresh * CENTS.input + u.cachedTokens * CENTS.cached + (u.outputTokens + u.thoughtTokens) * CENTS.output) / 1_000_000 + u.searches * CENTS.search;
	return Math.max(0, Math.ceil(cents - 1e-9));
}

/** The most tokens a turn may use with this many cents left, at the output price, the highest. */
export function tokenCap(leftCents: number): number {
	return Math.max(0, Math.floor((leftCents * 1_000_000) / CENTS.output));
}

/** A refusal that waiting doesn't lift: no credit (402), or a 429 for a monthly spend cap. Google's usual rate-limit
 * 429 asks to "check your plan and billing details", so only a cap's own words count (final review, 2026-12-12). */
export function isBillingStop(error: unknown): boolean {
	if (!(error instanceof AgApiError)) return false;
	return error.status === 402 || (error.status === 429 && /spend(ing)? cap|monthly|tier limit|service is paused/i.test(error.message));
}

type Fetch = typeof globalThis.fetch;

/** The client for the Gemini API. The key, and each value in hide, such as the run's GitHub token and the Basic value
 * the environment carries, never leave it in an error or an interaction's text (final review of #167, minor 4). */
export function realAgApi(apiKey: string, o: { fetch?: Fetch; hide?: string[] } = {}): AgApi {
	const fetch = o.fetch ?? globalThis.fetch;
	const hidden = (o.hide ?? []).filter((secret) => secret.length >= 8);
	const scrub = (text: string) => hidden.reduce((out, secret) => out.split(secret).join("[secret]"), text.split(apiKey).join("[key]"));
	/** Every string in a decoded JSON value, scrubbed. Google's JSON may escape a character such as = as \u003d, so the
	 * raw text can hide a secret that the decoded text shows (second review of #170). */
	const scrubbed = (value: unknown): unknown =>
		typeof value === "string" ? scrub(value) : Array.isArray(value) ? value.map(scrubbed) : value && typeof value === "object" ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, scrubbed(v)])) : value;
	const call = async (url: string, init: RequestInit = {}): Promise<Response> => {
		const response = await fetch(url, { ...init, headers: { "x-goog-api-key": apiKey, ...(init.body ? { "content-type": "application/json" } : {}) } });
		return response;
	};
	const refusal = async (response: Response): Promise<AgApiError> => {
		const text = await response.text().catch(() => "");
		let message = scrub(text).slice(0, 500);
		try {
			const parsed = scrubbed(JSON.parse(text)) as { error?: { message?: unknown } };
			message = typeof parsed.error?.message === "string" ? parsed.error.message : JSON.stringify(parsed).slice(0, 500);
		} catch {}
		return new AgApiError(response.status, message || scrub(response.statusText));
	};
	const json = async (url: string, init?: RequestInit) => {
		const response = await call(url, init);
		if (!response.ok) throw await refusal(response);
		return scrubbed(JSON.parse(await response.text())) as Record<string, unknown>;
	};
	return {
		async create(c) {
			const body: Record<string, unknown> = {
				agent: AG_AGENT,
				input: c.input,
				agent_config: { type: "antigravity", model: AG_MODEL, max_total_tokens: String(c.maxTotalTokens) },
				environment: c.environment,
				background: true,
				store: true,
			};
			if (c.previousId) body.previous_interaction_id = c.previousId;
			if (c.systemInstruction) body.system_instruction = c.systemInstruction;
			if (c.continuationToken) body.continuation_token = c.continuationToken;
			return interactionOf(await json(`${BASE}/interactions`, { method: "POST", body: JSON.stringify(body) }));
		},
		async get(id) {
			return interactionOf(await json(`${BASE}/interactions/${encodeURIComponent(id)}`));
		},
		async cancel(id) {
			await json(`${BASE}/interactions/${encodeURIComponent(id)}/cancel`, { method: "POST", body: "{}" });
		},
		async download(environmentId, path) {
			const parts = path.split("/").filter(Boolean).map(encodeURIComponent).join("/");
			const response = await call(`${BASE}/environments/${encodeURIComponent(environmentId)}/files/${parts}?alt=media`);
			if (response.status === 404) return null;
			if (!response.ok) throw await refusal(response);
			return Buffer.from(await response.arrayBuffer());
		},
	};
}
