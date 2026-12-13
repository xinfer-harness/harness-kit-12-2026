// What the sandbox probe found that blocks a remote run, shared by the Managed Agents probe (ma-probe.ts) and the
// OpenAI Agents API probe (oa-probe.ts). It sits apart from ma-probe.ts, which loads oa-probe.ts from its top-level
// await: an import back from oa-probe.ts would wait on that await for ever.
export type Check = { ok: boolean; detail: string };
export type Probe = { nonce: string; checks: Record<string, Check>; later?: Record<string, Check> };

/** What stops the first run: the push, Postgres or Chromium. The other checks are information for the write-up. `where`
 * is where the push should have landed: GitHub for the hosted harnesses, the sandbox's own repository for AgentCore. */
export function probeBlockers(probe: Probe | null, nonce: string, where = "main on GitHub"): string[] {
	if (!probe || probe.nonce !== nonce) return [`the push failed: ${where} has no probe.json from this session`];
	const blockers: string[] = [];
	const failed = (id: string) => (probe.checks[id]?.ok ? null : (probe.checks[id]?.detail ?? "didn't run"));
	const pg = failed("postgres");
	if (pg !== null) blockers.push(`Postgres didn't start, or select 1 failed through DATABASE_URL: ${pg}`);
	const chromium = failed("chromium");
	if (chromium !== null) blockers.push(`Chromium didn't load a page from a local server: ${chromium}`);
	return blockers;
}
