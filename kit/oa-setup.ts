// pnpm trial:oa-setup: makes the OpenAI Agents API vault once (task #144; design 2026-12-11, section 7) and keeps its
// ids in ~/.config/ai-native-harness/openai-agents.json. When the file exists it only prints the ids. Its one
// credential gives the sandbox GITHUB_TOKEN as a placeholder, swapped for the trial's GitHub token on the way to
// github.com. The keys are HARNESS_OPENAI_API_KEY and HARNESS_GITHUB_TOKEN in the kit's .env (docs/SETUP.md section 5);
// nothing here prints them.
import { ENV_FILE, OA_SETUP_FILE, readHarnessEnv } from "./harness-env.ts";
import { ensureOaSetup, openAiEnvRefusal } from "./oa-client.ts";

async function main() {
	const refusal = openAiEnvRefusal(process.env);
	if (refusal) throw new Error(refusal);
	const { HARNESS_OPENAI_API_KEY, HARNESS_GITHUB_TOKEN } = readHarnessEnv(ENV_FILE, ["HARNESS_OPENAI_API_KEY", "HARNESS_GITHUB_TOKEN"]);
	const ids = await ensureOaSetup(HARNESS_OPENAI_API_KEY, HARNESS_GITHUB_TOKEN, OA_SETUP_FILE);
	console.log(`vault ${ids.vaultId}, credential ${ids.credentialId} (${OA_SETUP_FILE})`);
}

if (process.argv[1] === import.meta.filename) await main();
