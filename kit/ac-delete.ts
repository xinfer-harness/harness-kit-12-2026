// pnpm trial:ac-delete <runId|probe>: deletes a run's AgentCore harness, with its managed memory, once the run is scored
// (task #166; plan tasks 3 and 10). The run's code is already on rag-dev, in its remote.git and its kept ref.
import { existsSync, readFileSync } from "node:fs";
import { deleteHarness, harnessName } from "./ac-client.ts";
import type { AcSetup } from "./ac-setup.ts";
import { AC_SETUP_FILE } from "./harness-env.ts";

async function main() {
	const runId = process.argv[2];
	if (!runId || process.argv.length > 3) throw new Error("usage: pnpm trial:ac-delete <runId|probe>");
	if (!existsSync(AC_SETUP_FILE)) throw new Error(`no AgentCore setup at ${AC_SETUP_FILE}`);
	const setup = JSON.parse(readFileSync(AC_SETUP_FILE, "utf8")) as AcSetup;
	const name = harnessName(runId);
	console.log((await deleteHarness({ setup, name })) ? `deleting ${name}` : `no harness named ${name}`);
}

if (process.argv[1] === import.meta.filename) await main();
