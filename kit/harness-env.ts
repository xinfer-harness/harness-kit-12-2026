// The keys of the harness trial's API runs (docs/SETUP.md section 5). They sit in the kit's .env under HARNESS_ names, so
// Claude Code and the Agent SDK never take one for their own login, as they would an ANTHROPIC_API_KEY. The kit reads
// only the names it needs from the file and never puts them in its own environment: a GH_TOKEN there, for one, would
// replace Sam's gh login. No message here holds a value.
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseEnv } from "node:util";
import { KIT_ROOT } from "./root.ts";

/** The kit's .env, at the root of the clone or worktree the kit runs from. A worktree's is a link to the main clone's. */
export const ENV_FILE = join(KIT_ROOT, ".env");
const CONFIG = join(homedir(), ".config", "ai-native-harness");
/** The Managed Agents agent and environment, made once by pnpm trial:ma-setup. */
export const MA_SETUP_FILE = join(CONFIG, "managed-agents.json");
/** Written by pnpm trial:probe managed-agents when the probe found nothing that blocks a run. */
export const MA_PROBE_PASS = join(CONFIG, "managed-agents-probe.json");

export const MA_KEYS = ["HARNESS_ANTHROPIC_API_KEY", "HARNESS_GITHUB_TOKEN", "HARNESS_GITHUB_ORG"] as const;
/** The OpenAI Agents API vault, made once by pnpm trial:oa-setup (task #144). */
export const OA_SETUP_FILE = join(CONFIG, "openai-agents.json");
/** Written by pnpm trial:probe openai-agents when the probe found nothing that blocks a run: the push form. */
export const OA_PROBE_PASS = join(CONFIG, "openai-agents-probe.json");
export const OA_KEYS = ["HARNESS_OPENAI_API_KEY", "HARNESS_GITHUB_TOKEN", "HARNESS_GITHUB_ORG"] as const;
/** Written by pnpm trial:probe antigravity when the probe found nothing that blocks a run (task #167): its ruling and
 * what the probe cost. */
export const AG_PROBE_PASS = join(CONFIG, "antigravity-probe.json");
/** The Gemini key sits in XInfer's production Google Cloud project and is deleted on 2027-03-12 (docs/SETUP.md section 7). */
export const AG_KEYS = ["HARNESS_GEMINI_API_KEY", "HARNESS_GITHUB_TOKEN", "HARNESS_GITHUB_ORG"] as const;
/** What a plain run needs for its repository in the organization (task #169). */
export const GITHUB_KEYS = ["HARNESS_GITHUB_TOKEN", "HARNESS_GITHUB_ORG"] as const;
/** The AgentCore run's AWS names, made once by pnpm trial:ac-setup (task #166); the image is added by pnpm trial:ac-image. */
export const AC_SETUP_FILE = join(CONFIG, "agentcore.json");
/** Written by pnpm trial:probe agentcore when the probe found nothing that blocks a run. */
export const AC_PROBE_PASS = join(CONFIG, "agentcore-probe.json");

/** The named values, or an error that names every one that is unset or empty. */
export function harnessEnv(names: readonly string[], env: Record<string, string | undefined>): Record<string, string> {
	const missing = names.filter((name) => !env[name]);
	if (missing.length > 0) throw new Error(`missing in .env: ${missing.join(", ")} (docs/SETUP.md section 5)`);
	return Object.fromEntries(names.map((name) => [name, env[name] as string]));
}

/** The named values from a .env file, without loading the file into the process's environment. */
export function readHarnessEnv(file: string, names: readonly string[]): Record<string, string> {
	if (!existsSync(file)) throw new Error(`no .env at ${file}`);
	const env = parseEnv(readFileSync(file, "utf8"));
	const missing = names.filter((name) => !env[name]);
	if (missing.length > 0) throw new Error(`missing in ${file}: ${missing.join(", ")} (docs/SETUP.md section 5)`);
	return harnessEnv(names, env);
}
