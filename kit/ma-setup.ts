// pnpm trial:ma-setup: makes the Managed Agents agent and environment once, as shipped (design 2026-12-11, section 4),
// and keeps their ids in ~/.config/ai-native-harness/managed-agents.json. When the file exists it only prints the ids.
// The key is HARNESS_ANTHROPIC_API_KEY in the kit's .env (docs/SETUP.md section 5); nothing here prints it.
import { ENV_FILE, MA_SETUP_FILE, readHarnessEnv } from "./harness-env.ts";
import { ensureSetup } from "./ma-client.ts";

async function main() {
	const { HARNESS_ANTHROPIC_API_KEY } = readHarnessEnv(ENV_FILE, ["HARNESS_ANTHROPIC_API_KEY"]);
	const ids = await ensureSetup(HARNESS_ANTHROPIC_API_KEY, MA_SETUP_FILE);
	console.log(`agent ${ids.agentId}, environment ${ids.environmentId} (${MA_SETUP_FILE})`);
}

if (process.argv[1] === import.meta.filename) await main();
