// The kit's commit ids from before its move to its own repository (task #179,
// docs/superpowers/specs/2026-12-13-harness-kit-repository-design.md, section 5). `git subtree split` gives every
// ai-native commit that changed docs/research/harness-trial a new commit in the kit's repository. Runs, results and
// hidden/since.json keep the old ids, so the kit reads them through legacy-commits.json, which this writes.
//   pnpm trial:legacy-map <old repo> <old ref> <new repo> <split ref>
// writes <new repo>/legacy-commits.json, after checking that every new commit's tree is its old commit's folder.
import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { exec as realExec } from "../lib/exec.ts";
import type { Exec } from "../lib/types.ts";

export const LEGACY_FILE = "legacy-commits.json";

type Where = { oldRepo: string; oldRef: string; newRepo: string; newRef: string; prefix: string };

async function git(exec: Exec, cwd: string, ...args: string[]): Promise<string> {
	const r = await exec("git", ["-c", "core.hooksPath=/dev/null", "-C", cwd, ...args]);
	if (r.code !== 0) throw new Error(`git ${args.join(" ")} failed in ${cwd}: ${r.stderr.trim()}`);
	return r.stdout.trim();
}

const lines = (text: string) => text.split("\n").filter(Boolean);

/** Old commit id to new, oldest first: the old commits on `oldRef` that changed `prefix`, paired in order with the
 * commits on `newRef`. Every pair must have the same tree, or it throws. */
export async function legacyMap(w: Where, exec: Exec = realExec): Promise<Record<string, string>> {
	const old = lines(await git(exec, w.oldRepo, "rev-list", "--reverse", w.oldRef, "--", w.prefix));
	const fresh = lines(await git(exec, w.newRepo, "rev-list", "--reverse", w.newRef));
	if (old.length !== fresh.length) throw new Error(`${w.oldRef} has ${old.length} commits that changed ${w.prefix}, but ${w.newRef} has ${fresh.length}`);
	const map: Record<string, string> = {};
	for (const [i, from] of old.entries()) {
		const to = fresh[i] ?? "";
		const before = await git(exec, w.oldRepo, "rev-parse", `${from}:${w.prefix}`);
		const after = await git(exec, w.newRepo, "rev-parse", `${to}^{tree}`);
		if (before !== after) throw new Error(`${to.slice(0, 8)}'s tree isn't ${from.slice(0, 8)}'s ${w.prefix}: ${after.slice(0, 8)}, not ${before.slice(0, 8)}`);
		map[from] = to;
	}
	return map;
}

async function main(): Promise<number> {
	const [oldRepo, oldRef, newRepo, newRef] = process.argv.slice(2);
	if (!oldRepo || !oldRef || !newRepo || !newRef) {
		console.error("Use: pnpm trial:legacy-map <old repo> <old ref> <new repo> <split ref>");
		return 2;
	}
	const map = await legacyMap({ oldRepo: resolve(oldRepo), oldRef, newRepo: resolve(newRepo), newRef, prefix: "docs/research/harness-trial" });
	writeFileSync(join(resolve(newRepo), LEGACY_FILE), `${JSON.stringify(map, null, "\t")}\n`);
	console.log(`${Object.keys(map).length} commits mapped, each tree checked: ${join(resolve(newRepo), LEGACY_FILE)}`);
	return 0;
}

if (process.argv[1] === import.meta.filename) process.exit(await main());
