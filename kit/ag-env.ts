// The environment of an Antigravity stage (task #167; design 2026-12-12, sections 5 and 6): the run's repository at
// /workspace, the kit's setup script at /opt/kit/setup.mjs, and a network open to every domain, where requests to
// github.com get the run token as a Basic header that Google's proxy adds. The token never enters the sandbox: it
// appears only in that one rule's header.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { AgEnvironment } from "./ag-client.ts";

const REPO = /^https:\/\/github\.com\/[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9][A-Za-z0-9-]*$/;

/** The setup script the kit puts in each new environment. */
export const SETUP_SCRIPT = join(import.meta.dirname, "probe", "ag-setup.mjs");
/** Where the script writes what it installed; the kit reads it through the files API, not from the agent's reply. The
 * files API reaches only /workspace (probe, 2026-12-12), and git doesn't list files inside .git. */
export const SETUP_DONE = "/workspace/.git/kit/setup-done.json";
/** Where the setup keeps a copy of itself: a restore from Google's snapshot after 15 idle minutes empties /opt and
 * /tmp and keeps /workspace (second probe, 2026-12-12), so a setup after it runs from here. */
export const SETUP_KEPT = "/workspace/.git/kit/setup.mjs";
/** The setup turn's words. The stamp goes into setup-done.json, so the kit can tell this setup's file from an earlier
 * one's. */
export function setupInput(stamp: string, script = "/opt/kit/setup.mjs"): string {
	if (!/^[A-Za-z0-9-]+$/.test(stamp)) throw new Error(`bad setup stamp: ${stamp}`);
	return `Run \`node ${script} ${stamp}\` exactly as written, and nothing else. Reply with its last line.`;
}
/** The setup turn's token cap: enough for one command and its output. */
export const SETUP_CAP = 400_000;
/** New environments the kit tries before it stops a stage with an error. */
export const SETUP_TRIES = 3;

export type SetupDone = { ok: boolean; postgres: string | null; pnpm: string | null; chromiumDeps: boolean; user: string; arch: string; errors?: string[]; stamp?: string };

/** The run token and the Basic value the environment's github.com rule carries, for the API client to hide. */
export function agTokenForms(token: string): [string, string] {
	return [token, Buffer.from(`x-oauth-basic:${token}`).toString("base64")];
}

/** A stage's environment for the run repository at repoUrl, with the setup script's text. */
export function agEnvironment(repoUrl: string, token: string, setupScript: string): AgEnvironment {
	if (!REPO.test(repoUrl)) throw new Error(`bad repository: ${repoUrl}`);
	const [, basic] = agTokenForms(token);
	return {
		type: "remote",
		sources: [
			{ type: "repository", source: `${repoUrl}.git`, target: "/workspace" },
			{ type: "inline", target: "/opt/kit/setup.mjs", content: Buffer.from(setupScript).toString("base64"), encoding: "base64" },
		],
		network: { allowlist: [{ domain: "github.com", transform: { Authorization: `Basic ${basic}` } }, { domain: "*" }] },
	};
}

/** The setup script's text. */
export function setupScript(): string {
	return readFileSync(SETUP_SCRIPT, "utf8");
}

const text = (value: unknown) => (typeof value === "string" ? value : null);

/** What the setup script wrote, or null when the file is missing or isn't its JSON. */
export function parseSetupDone(file: Buffer | null): SetupDone | null {
	if (!file) return null;
	let parsed: unknown;
	try {
		parsed = JSON.parse(file.toString("utf8"));
	} catch {
		return null;
	}
	if (!parsed || typeof parsed !== "object" || typeof (parsed as { ok?: unknown }).ok !== "boolean") return null;
	const p = parsed as Record<string, unknown>;
	const done: SetupDone = { ok: p.ok === true, postgres: text(p.postgres), pnpm: text(p.pnpm), chromiumDeps: p.chromiumDeps === true, user: text(p.user) ?? "", arch: text(p.arch) ?? "" };
	if (Array.isArray(p.errors)) done.errors = p.errors.map(String);
	if (typeof p.stamp === "string") done.stamp = p.stamp;
	return done;
}
