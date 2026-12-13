// The cost of an AgentCore stage (task #166; design 2026-12-12, section 8; plan task 5): its model tokens at list price,
// counted from the stream and from CloudWatch, the larger of the two, plus the sandbox's whole life at AgentCore's rates.
//
// Prices, read on 2026-12-12 from AWS's Price List API (`aws pricing get-products`, region us-east-2), which matches the
// model card at https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-amazon-ergo-1-0.html:
// - Amazon Ergo 1.0 through the global route (service AmazonBedrock, the *-global-standard usage types): $0.001 per 1K
//   input tokens, $0.003 per 1K output, $0.00003 per 1K cache reads, $0.00125 per 1K cache writes (30-minute TTL).
// - AgentCore Runtime, consumption-based (service AmazonBedrockAgentCore): vCPU $0.0895 and memory $0.00945 per GB, an
//   hour each, or "v2" at $0.1276 and $0.0169 (x86 dearer still; the image is arm64). Which one a harness session bills
//   at isn't shown, so the kit takes v2, the higher: the sandbox figure is an upper bound anyway, because AWS bills only
//   the CPU used. https://aws.amazon.com/bedrock/agentcore/pricing/
// Managed Memory is billed apart and isn't counted here; the write-up says so.
import type { AcUsage } from "./ac-client.ts";

/** Dollars per million tokens, and per vCPU-hour and GB-hour. */
export const PRICES = { inputPerMTok: 1, outputPerMTok: 3, cacheReadPerMTok: 0.03, cacheWritePerMTok: 1.25, vcpuHour: 0.1276, gbHour: 0.0169 } as const;
/** The harness sandbox's default size. */
export const SANDBOX = { vcpu: 2, gb: 8 } as const;

const count = (n: number) => {
	if (!Number.isFinite(n) || n < 0) throw new Error(`bad token count: ${n}`);
	return n;
};

export function tokenCents(u: AcUsage): number {
	const dollars =
		(count(u.inputTokens) * PRICES.inputPerMTok + count(u.outputTokens) * PRICES.outputPerMTok + count(u.cacheReadTokens) * PRICES.cacheReadPerMTok + count(u.cacheWriteTokens) * PRICES.cacheWritePerMTok) / 1e6;
	return dollars * 100;
}

export function sandboxCents(seconds: number): number {
	if (!Number.isFinite(seconds) || seconds < 0) throw new Error(`bad sandbox seconds: ${seconds}`);
	return ((seconds / 3600) * (SANDBOX.vcpu * PRICES.vcpuHour + SANDBOX.gb * PRICES.gbHour)) * 100;
}

/** A stage's cost: the larger of the stream's and CloudWatch's token counts at list price, plus the sandbox. */
export function stageCents(o: { stream: AcUsage; metric: AcUsage | null; sandboxSeconds: number }): { cents: number; streamCents: number; metricCents: number | null } {
	const streamCents = tokenCents(o.stream);
	const metricCents = o.metric ? tokenCents(o.metric) : null;
	return { cents: Math.max(streamCents, metricCents ?? 0) + sandboxCents(o.sandboxSeconds), streamCents, metricCents };
}
