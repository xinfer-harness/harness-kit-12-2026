// The hidden tests each kept run is held back from, as sorted JSON (task #179). The kit's move to its own repository
// changes every commit id, so the move checks that this output is the same before and after it:
//   pnpm -s trial:held-sets > before.json   (in ai-native)   and   > after.json   (in the kit's clone), then diff them.
import { readDocs } from "./docs-commit.ts";
import { folderFor } from "./run-folder.ts";
import { heldFiles } from "./score.ts";
import { readResults } from "./table.ts";

type Run = { agent: string; runId: string };
export type HeldSets = Record<string, { docs: string | null; held: string[] }>;

/** Each run once, keyed "<agent>/<runId>" in sorted order, with its documents' commit and its held-back files. */
export async function heldSets(rows: Run[], docsOf: (agent: string, runId: string) => string | null, held: (docs: string | null) => Promise<Set<string>>): Promise<HeldSets> {
	const keys = [...new Set(rows.map((r) => `${r.agent}/${r.runId}`))].sort();
	const out: HeldSets = {};
	for (const key of keys) {
		const [agent = "", runId = ""] = key.split("/");
		const docs = docsOf(agent, runId);
		out[key] = { docs, held: [...(await held(docs))].sort() };
	}
	return out;
}

async function main(): Promise<number> {
	const sets = await heldSets(readResults(), (agent, runId) => readDocs(folderFor(agent, runId, 1)), heldFiles);
	console.log(JSON.stringify(sets, null, "\t"));
	return 0;
}

if (process.argv[1] === import.meta.filename) process.exit(await main());
