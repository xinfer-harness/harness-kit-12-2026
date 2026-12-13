// The pre-push hook's check (.githooks/pre-push, task #179): a push to main must come from pnpm ship, which refuses a
// task without a passing done check. Pushes to other refs pass: a task branch, and the kept runs' refs that
// pnpm trial:score pushes.
import { SHIP_ENV } from "./ship.ts";

const MAIN = "refs/heads/main";
const REFUSAL = "Push to main with pnpm ship: it refuses a task whose last commit has no passing done check.";

/** Whether git may push these refs. Each line is "<local ref> <local sha> <remote ref> <remote sha>". */
export function pushAllowed(refLines: string[], env: Record<string, string | undefined>): { ok: boolean; reason: string } {
	const toMain = refLines.some((line) => line.trim().split(/\s+/)[2] === MAIN);
	if (!toMain || env[SHIP_ENV] === "1") return { ok: true, reason: "" };
	return { ok: false, reason: REFUSAL };
}

/** Reads git's ref lines from stdin; 0 to allow the push, 1 to refuse it. */
export async function run(): Promise<number> {
	let input = "";
	for await (const chunk of process.stdin) input += chunk;
	const verdict = pushAllowed(input.split("\n").filter((line) => line.trim()), process.env);
	if (!verdict.ok) console.error(verdict.reason);
	return verdict.ok ? 0 : 1;
}
