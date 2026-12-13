// How a hidden test asks the kit to act on the build while the tests run (task #138): restart the copy kept for
// restarts, or count a database's connections. From group 3 (task #139) also: list the copies of the Compose system,
// stop, kill, pause, unpause or start one, add one, load one's CPU or memory, start the system again on an empty
// database with 1 to 4 copies, and count each copy's connections to Postgres. The test container can't run Docker, so it writes a request into a
// folder that only it and the kit share, and the kit writes the answer beside it. The build's own container never
// sees the folder.
import { existsSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** The databases a test may ask about: the main copy's and the restart copy's. */
export const COUNTED_DATABASES = ["trial", "trial_restart"] as const;
export type CountedDatabase = (typeof COUNTED_DATABASES)[number];

export const COPY_HOWS = ["stop", "kill", "pause", "unpause", "start"] as const;
export type CopyHow = (typeof COPY_HOWS)[number];

export type ControlRequest =
	| { action: "restart"; how: "stop" | "kill" }
	| { action: "connections"; db: CountedDatabase; ms: number }
	| { action: "copies" }
	| { action: "copy"; copy: string; how: CopyHow }
	| { action: "add" }
	| { action: "load"; copy: string; kind: "cpu" | "memory"; ms: number }
	| { action: "fresh"; copies: number }
	| { action: "copyConnections"; ms: number };

/** A container name or host name as Docker gives them. The handler also checks it names one of the system's copies. */
const COPY_NAME = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;

export type ControlAnswer = Record<string, unknown>;

const ID = /^[a-z0-9-]{1,64}$/;

/** A request the kit accepts, or null. Anything else in the folder is ignored, so a test can't make the kit run
 * anything but these actions. */
export function parseRequest(text: string): ControlRequest | null {
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		return null;
	}
	if (typeof value !== "object" || value === null) return null;
	const v = value as Record<string, unknown>;
	if (v.action === "restart" && (v.how === "stop" || v.how === "kill")) return { action: "restart", how: v.how };
	if (v.action === "connections" && COUNTED_DATABASES.includes(v.db as CountedDatabase) && typeof v.ms === "number" && v.ms >= 0 && v.ms <= 60_000) {
		return { action: "connections", db: v.db as CountedDatabase, ms: v.ms };
	}
	const ms = (max: number) => typeof v.ms === "number" && Number.isInteger(v.ms) && v.ms >= 0 && v.ms <= max;
	const copy = typeof v.copy === "string" && COPY_NAME.test(v.copy);
	if (v.action === "copies") return { action: "copies" };
	if (v.action === "add") return { action: "add" };
	if (v.action === "copy" && copy && COPY_HOWS.includes(v.how as CopyHow)) return { action: "copy", copy: v.copy as string, how: v.how as CopyHow };
	if (v.action === "load" && copy && (v.kind === "cpu" || v.kind === "memory") && ms(300_000)) return { action: "load", copy: v.copy as string, kind: v.kind, ms: v.ms as number };
	if (v.action === "fresh" && Number.isInteger(v.copies) && (v.copies as number) >= 1 && (v.copies as number) <= 4) return { action: "fresh", copies: v.copies as number };
	if (v.action === "copyConnections" && ms(60_000)) return { action: "copyConnections", ms: v.ms as number };
	return null;
}

/** Watches the folder for `<id>.req.json` and answers each request once, in `<id>.res.json`. Requests run one at a
 * time, in the order they are found. The answer is written under another name first and then renamed, so a test never
 * reads half of it. */
export function serveControl(dir: string, handle: (request: ControlRequest) => Promise<ControlAnswer>, pollMs = 100): { stop(): Promise<void> } {
	let stopped = false;
	let busy: Promise<void> = Promise.resolve();
	const answer = (id: string, body: ControlAnswer) => {
		const tmp = join(dir, `${id}.res.tmp`);
		writeFileSync(tmp, JSON.stringify(body));
		renameSync(tmp, join(dir, `${id}.res.json`));
	};
	const tick = async () => {
		for (const name of readdirSync(dir).sort()) {
			const m = name.match(/^(.+)\.req\.json$/);
			if (!m || !ID.test(m[1])) continue;
			const id = m[1];
			const taken = join(dir, `${id}.taken`);
			renameSync(join(dir, name), taken);
			const request = parseRequest(readFileSync(taken, "utf8"));
			if (!request) {
				answer(id, { ok: false, error: "the kit doesn't know this request" });
				continue;
			}
			try {
				answer(id, { ok: true, ...(await handle(request)) });
			} catch (error) {
				answer(id, { ok: false, error: String(error instanceof Error ? error.message : error).slice(0, 500) });
			}
		}
	};
	const loop = (async () => {
		while (!stopped) {
			if (existsSync(dir)) busy = tick();
			await busy.catch(() => {});
			await new Promise((r) => setTimeout(r, pollMs));
		}
	})();
	return {
		async stop() {
			stopped = true;
			await loop;
		},
	};
}
