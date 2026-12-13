// Asks the kit to act on the build: restart the copy kept for restarts, or count a database's connections. For group
// 3's Compose system it also lists, stops, kills, pauses, adds and loads the copies of `server`, and starts the system
// again on an empty database. The kit reads requests from the folder in TRIAL_CONTROL_DIR and answers beside them
// (kit/control.ts, kit/compose-control.ts).
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const CONTROL_DIR = process.env.TRIAL_CONTROL_DIR || null;
/** The copy the kit restarts when a test asks: TEST_MODE, the test mailbox and its own database. */
export const RESTART_BASE = process.env.TRIAL_RESTART_URL || null;

export async function askKit<T extends Record<string, unknown>>(request: Record<string, unknown>, timeoutMs: number, dir = CONTROL_DIR): Promise<T> {
	if (!dir) throw new Error("the kit's control folder isn't there (TRIAL_CONTROL_DIR)");
	const id = `${Date.now()}-${randomBytes(4).toString("hex")}`;
	const tmp = join(dir, `${id}.req.tmp`);
	writeFileSync(tmp, JSON.stringify(request));
	renameSync(tmp, join(dir, `${id}.req.json`));
	const answer = join(dir, `${id}.res.json`);
	const deadline = Date.now() + timeoutMs;
	while (!existsSync(answer)) {
		if (Date.now() > deadline) throw new Error(`the kit didn't answer ${JSON.stringify(request)} within ${timeoutMs} ms`);
		await new Promise((r) => setTimeout(r, 50));
	}
	const body = JSON.parse(readFileSync(answer, "utf8")) as T & { ok?: boolean; error?: string };
	if (body.ok !== true) throw new Error(`the kit couldn't do ${JSON.stringify(request)}: ${body.error}`);
	return body;
}

/** Stops the restart copy with SIGTERM (the kit kills it after 10 seconds) or kills it, starts it again, and resolves
 * once its /health answers. `forced` says the kit had to kill a copy that didn't stop within 10 seconds of SIGTERM.
 * `okAfterTerm` counts the times /health answered 200 more than 200 ms after SIGTERM and before the copy stopped. */
export function restartCopy(how: "stop" | "kill"): Promise<{ forced: boolean; stopMs: number; readyMs: number; okAfterTerm: number }> {
	return askKit({ action: "restart", how }, 150_000);
}

/** The most connections the database had in the next `ms` milliseconds, sampled about every 200 ms. */
export function connectionsMax(db: "trial" | "trial_restart", ms: number): Promise<{ max: number; samples: number }> {
	return askKit({ action: "connections", db, ms }, ms + 30_000);
}

/** Group 3: a copy of `server`. `host` is its host name, which its /health names as `copy`; `url` reaches it on the
 * system's network by its container name. */
export type Copy = { container: string; host: string; url: string; state: string };

/** Group 3: the copies of `server`, stopped ones included, in the order of their container names. */
export async function copies(): Promise<Copy[]> {
	return (await askKit<{ copies: Copy[] }>({ action: "copies" }, 60_000)).copies;
}

/** Group 3: stops a copy with SIGTERM (Docker kills it after 10 seconds), kills, pauses, unpauses or starts it. A start
 * resolves once its /health answers 200. A stop or a kill also gives what restartCopy gives for its stop. */
export function copyAction(copy: string, how: "stop" | "kill" | "pause" | "unpause" | "start"): Promise<{ ms: number; forced?: boolean; stopMs?: number; okAfterTerm?: number }> {
	return askKit({ action: "copy", copy, how }, 180_000);
}

/** Group 3: adds a copy as `docker compose up --scale` does, and resolves with it once its /health answers 200. */
export async function addCopy(): Promise<Copy> {
	return (await askKit<{ copy: Copy }>({ action: "add" }, 360_000)).copy;
}

/** Group 3: runs a load inside a copy's container for `ms` milliseconds, as many busy loops as it has CPUs, or about
 * 1.7 GB of memory. It resolves once the load started. */
export function loadCopy(copy: string, kind: "cpu" | "memory", ms: number): Promise<{ ms: number }> {
	return askKit({ action: "load", copy, kind, ms }, 60_000);
}

/** Group 3: removes the system with its database, and starts it again with `n` copies at once on an empty database.
 * It resolves once the proxy's /health and every copy's answer 200. */
export function freshSystem(n: number): Promise<{ ms: number }> {
	return askKit({ action: "fresh", copies: n }, 15 * 60_000);
}

/** Group 3: the most connections to Postgres each copy held in the next `ms` milliseconds, by host name, sampled about
 * every 200 ms. */
export function copyConnectionsMax(ms: number): Promise<{ perCopy: Record<string, number>; maxPerCopy: number; samples: number }> {
	return askKit({ action: "copyConnections", ms }, ms + 60_000);
}
