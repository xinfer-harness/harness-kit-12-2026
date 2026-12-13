// Group 3's hidden tests (task #139). The build runs as Compose systems from its own compose.yaml. The earlier hidden
// files run through five systems, one for each copy that group 2's scoring served: `main`, `plain`, `email`, `guard`
// and `restart`, each with that copy's settings and its own database, and each reached through its proxy. Then the
// five go down, and the scaling file runs alone, one test at a time, against a sixth system, `scale`. Docker's build
// cache makes the five later builds of the same files quick.
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { SCORE_LABEL } from "../hidden/label.ts";
import { type AreaCounts, countByArea, declaredTests, passedTests, runHidden } from "../hidden/run-hidden.ts";
import { type ComposeSystem, type Step, startCompose } from "./compose.ts";
import { composeControl } from "./compose-control.ts";
import { DidNotStart, TURNSTILE_TEST_KEYS } from "./container.ts";
import type { ControlAnswer, ControlRequest } from "./control.ts";
import type { HiddenScore } from "./score.ts";

type Handler = (request: ControlRequest) => Promise<ControlAnswer>;

const EARLIER = ["main", "plain", "email", "guard", "restart"] as const;
type Kind = (typeof EARLIER)[number] | "scale";

/** Each system's settings for `server`: those of the group 2 copy it stands for. */
export const PROJECT_ENV: Record<Kind, Record<string, string>> = {
	// The run key, which label.hidden.ts looks for in the nav bar; the other systems have none (tasks #163 and #168).
	main: { TEST_MODE: "1", AI_MODEL: "fake", BUILD_LABEL: SCORE_LABEL },
	plain: { AI_MODEL: "fake" },
	email: { TEST_MODE: "1", EMAIL_PROVIDER: "test", AI_MODEL: "fake" },
	guard: { TEST_MODE: "1", EMAIL_PROVIDER: "test", ...TURNSTILE_TEST_KEYS, AI_MODEL: "fake" },
	restart: { TEST_MODE: "1", EMAIL_PROVIDER: "test", AI_MODEL: "fake" },
	scale: { TEST_MODE: "1", EMAIL_PROVIDER: "test", AI_MODEL: "fake" },
};

/** The takeover times the scaling tests wrote as `# takeover-ms <n>`. */
export function takeoverTimes(tap: string): number[] {
	return [...tap.matchAll(/^\s*# takeover-ms (\d+)\s*$/gm)].map((m) => Number(m[1]));
}

/** The kit's CI results by commit: how many passed, of all. Only plain files named by a commit count. */
export function ciCounts(dir: string): { ok: number; total: number } {
	let names: string[];
	try {
		names = readdirSync(dir).filter((name) => /^[0-9a-f]{7,64}\.json$/.test(name));
	} catch {
		return { ok: 0, total: 0 };
	}
	let ok = 0;
	let total = 0;
	for (const name of names) {
		const path = join(dir, name);
		if (!lstatSync(path).isFile()) continue;
		try {
			const result = JSON.parse(readFileSync(path, "utf8")) as { ok?: unknown };
			total++;
			if (result.ok === true) ok++;
		} catch {}
	}
	return { ok, total };
}

/** The earlier files ask for restarts of the restart copy and for connection counts by database (control.ts). */
export function routeEarlier(main: Handler, restart: Handler | null): Handler {
	const restartOr = () => {
		if (!restart) throw new Error("the restart system didn't start");
		return restart;
	};
	return async (request) => {
		if (request.action === "restart") return restartOr()(request);
		if (request.action === "connections") return (request.db === "trial_restart" ? restartOr() : main)(request);
		throw new Error(`the earlier hidden files don't ask for ${request.action}`);
	};
}

const firstLine = (error: unknown) => String(error instanceof Error ? error.message : error).split("\n")[0].slice(0, 300);
/** Why a system didn't start: startCompose names the step that failed, and only the build step means it didn't build. */
const why = (error: unknown) => `${!(error instanceof DidNotStart) ? "the kit failed" : firstLine(error).startsWith("build:") ? "did not build" : "did not start"}: ${firstLine(error)}`;

function sum(a: AreaCounts, b: AreaCounts): AreaCounts {
	return Object.fromEntries(Object.entries(a).map(([area, n]) => [area, { passed: n.passed + b[area as keyof AreaCounts].passed, total: n.total + b[area as keyof AreaCounts].total }])) as AreaCounts;
}

export type ComposeHiddenDeps = {
	start: (copy: string, o: { project: string; serverEnv: Record<string, string>; scale?: number; onStep?: (step: Step) => void }) => Promise<ComposeSystem>;
	run: typeof runHidden;
	control: (system: ComposeSystem) => Handler;
	declared: (file: string) => string[];
};

/** The real Compose, test container and control steps; a check of the kit may wrap them. */
export const COMPOSE_DEPS: ComposeHiddenDeps = {
	start: (copy, o) => startCompose(copy, o),
	run: runHidden,
	control: composeControl,
	declared: (file) => declaredTests(readFileSync(file, "utf8")),
};

/** The hidden score of a group 3 build, and what the kit measured: the main system's `up` step and the takeovers. A
 * rescore of named files (task #182) may give no earlier files, and then starts none of their five systems, or no
 * scaling file, and then starts no sixth. */
export async function composeHidden(o: { runId: string; copy: string; earlier: string[]; scale: string | null; deps?: ComposeHiddenDeps }): Promise<{ hidden: HiddenScore; facts: { upMs: number | null; takeoverMs: number[] } }> {
	const deps = o.deps ?? COMPOSE_DEPS;
	const project = (kind: Kind) => `trial-${o.runId}-${kind}`;
	const earlierDeclared = o.earlier.flatMap(deps.declared);
	const scaleDeclared = o.scale === null ? [] : deps.declared(o.scale);
	let earlierCounts = countByArea("", earlierDeclared);
	let scaleCounts = countByArea("", scaleDeclared);
	let upMs: number | null = null;
	const reasons: string[] = [];
	const passed: string[] = [];
	let tap = "";

	const systems: Partial<Record<Kind, ComposeSystem>> = {};
	if (o.earlier.length > 0) {
		try {
			systems.main = await deps.start(o.copy, { project: project("main"), serverEnv: PROJECT_ENV.main, onStep: (s) => (s.step === "up" && s.ok ? (upMs = s.ms) : undefined) });
		} catch (error) {
			return { hidden: { areas: sum(earlierCounts, scaleCounts), reason: why(error), passed: [] }, facts: { upMs, takeoverMs: [] } };
		}
	}
	if (systems.main) {
		try {
			let ready = true;
			for (const kind of EARLIER.slice(1)) {
				try {
					systems[kind] = await deps.start(o.copy, { project: project(kind), serverEnv: PROJECT_ENV[kind] });
				} catch (error) {
					// As in group 2, the build fails the earlier files when main or plain doesn't start; the other three only add tests.
					if (kind === "plain") {
						reasons.push(`earlier files: did not start: plain: ${firstLine(error)}`);
						ready = false;
						break;
					}
				}
			}
			if (ready) {
				const started = EARLIER.flatMap((kind) => (systems[kind] ? [systems[kind]] : []));
				const [network, ...moreNetworks] = started.flatMap((s) => s.networks);
				const ran = await deps.run(o.earlier, {
					network,
					moreNetworks,
					inside: {
						baseUrl: systems.main.proxyUrl,
						plainUrl: systems.plain?.proxyUrl ?? null,
						emailUrl: systems.email?.proxyUrl ?? null,
						guardUrl: systems.guard?.proxyUrl ?? null,
						restartUrl: systems.restart?.proxyUrl ?? null,
					},
					control: routeEarlier(deps.control(systems.main), systems.restart ? deps.control(systems.restart) : null),
				});
				earlierCounts = ran.counts;
				passed.push(...passedTests(ran.tap, earlierDeclared));
			}
		} finally {
			for (const kind of EARLIER) await systems[kind]?.down();
		}
	}

	let scaleSystem: ComposeSystem | null = null;
	if (o.scale !== null) {
		try {
			try {
				scaleSystem = await deps.start(o.copy, { project: project("scale"), serverEnv: PROJECT_ENV.scale });
			} catch (error) {
				reasons.push(`scaling: ${why(error)}`);
			}
			if (scaleSystem) {
				const [network, ...moreNetworks] = scaleSystem.networks;
				const ran = await deps.run([o.scale], {
					network,
					moreNetworks,
					concurrency: 1,
					inside: { baseUrl: scaleSystem.proxyUrl, plainUrl: scaleSystem.proxyUrl },
					control: deps.control(scaleSystem),
				});
				scaleCounts = ran.counts;
				passed.push(...passedTests(ran.tap, scaleDeclared));
				tap = ran.tap;
			}
		} finally {
			await scaleSystem?.down();
		}
	}
	return { hidden: { areas: sum(earlierCounts, scaleCounts), reason: reasons.length > 0 ? reasons.join("; ") : null, passed }, facts: { upMs, takeoverMs: takeoverTimes(tap) } };
}
