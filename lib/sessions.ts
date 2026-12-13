// What a Claude reply cost, copied from ai-native's ops/record/sessions.ts when the kit moved to its own repository
// (task #179). The prices are ai-native's, read 2026-12-06.

export interface Price {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite5m: number;
	cacheWrite1h: number;
}

/**
 * US dollars per million tokens, from the claude-api skill (cached 2026-11-03), read 2026-12-06. Cache writes cost
 * 1.25 times the input price for 5 minutes and 2 times for 1 hour. Haiku 5.5 costs more when the prompt is over 100K
 * tokens. These are the four models in rag-dev's transcripts from 2026-11-06 to 2026-12-06. Fast mode (`usage.speed`
 * "fast") on Opus 5.5 is "$8 / $40 per MTok (2x the standard price)"; its cache prices are taken as twice the standard
 * ones too. A model with no fast price here is named as unpriced at fast speed (task #71).
 */
export const PRICES: Record<string, Price & { over?: { tokens: number; price: Price }; fast?: Price }> = {
	"claude-opus-5-5": { input: 4, output: 20, cacheRead: 0.2, cacheWrite5m: 5, cacheWrite1h: 8, fast: { input: 8, output: 40, cacheRead: 0.4, cacheWrite5m: 10, cacheWrite1h: 16 } },
	"claude-sonnet-5-5": { input: 2, output: 10, cacheRead: 0.1, cacheWrite5m: 2.5, cacheWrite1h: 4 },
	"claude-fable-5-2": { input: 8, output: 40, cacheRead: 0.2, cacheWrite5m: 10, cacheWrite1h: 16 },
	"claude-haiku-5-5": {
		input: 0.1,
		output: 0.5,
		cacheRead: 0.01,
		cacheWrite5m: 0.125,
		cacheWrite1h: 0.2,
		over: { tokens: 100_000, price: { input: 0.5, output: 2.5, cacheRead: 0.05, cacheWrite5m: 0.625, cacheWrite1h: 1 } },
	},
};

interface Usage {
	input_tokens?: number;
	output_tokens?: number;
	cache_read_input_tokens?: number;
	cache_creation_input_tokens?: number;
	cache_creation?: { ephemeral_5m_input_tokens?: number; ephemeral_1h_input_tokens?: number };
	/** "standard" or "fast". */
	speed?: string;
}

/** What one reply cost, or null when its model has no price at the reply's speed. */
export function replyCost(model: string, u: Usage): number | null {
	const known = PRICES[model];
	if (!known) return null;
	const fast = u.speed === "fast";
	const base = fast ? known.fast : known;
	if (!base) return null;
	const input = u.input_tokens ?? 0;
	const output = u.output_tokens ?? 0;
	const read = u.cache_read_input_tokens ?? 0;
	const split = u.cache_creation;
	const has = split && (split.ephemeral_5m_input_tokens !== undefined || split.ephemeral_1h_input_tokens !== undefined);
	const write5m = has ? (split.ephemeral_5m_input_tokens ?? 0) : (u.cache_creation_input_tokens ?? 0);
	const write1h = has ? (split.ephemeral_1h_input_tokens ?? 0) : 0;
	const prompt = input + read + write5m + write1h;
	const p = !fast && known.over && prompt > known.over.tokens ? known.over.price : base;
	return (input * p.input + output * p.output + read * p.cacheRead + write5m * p.cacheWrite5m + write1h * p.cacheWrite1h) / 1e6;
}

