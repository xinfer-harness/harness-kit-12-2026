// Runs the scoring tests against a running build and counts passes by area. An area's total is the number of tests
// its files declare, so a file that fails to load counts every one of its tests as failed instead of dropping them.
// The tests run in their own container on the build's network, because the web table tests open the agent's pages in
// a browser: on the host, script on those pages could reach any server on the host's loopback.
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { exec } from "../lib/exec.ts";
import { type ControlAnswer, type ControlRequest, serveControl } from "../kit/control.ts";

const PLAYWRIGHT_CORE = realpathSync(join(import.meta.dirname, "..", "node_modules", "playwright-core"));
const PLAYWRIGHT_VERSION = (JSON.parse(readFileSync(join(PLAYWRIGHT_CORE, "package.json"), "utf8")) as { version: string }).version;
/** Playwright's image at ai-native's own playwright-core version, so its browser matches the library. */
export const TEST_IMAGE = `mcr.microsoft.com/playwright:v${PLAYWRIGHT_VERSION}-noble`;

export const AREAS = ["rules", "server", "table", "accounts", "ai", "communication", "scaling"] as const;
export type Area = (typeof AREAS)[number];
export type AreaCounts = Record<Area, { passed: number; total: number }>;

const NAME = /\btest\("((?:rules|server|table|accounts|ai|communication|scaling): [^"]+)"/g;

/** The test names a file declares, such as "rules: a pair of 4s". */
export function declaredTests(source: string): string[] {
	return [...source.matchAll(NAME)].map((m) => m[1]);
}

/** The declared tests that Node's TAP output has an "ok" line for, in the order they are declared. */
export function passedTests(tap: string, declared: string[]): string[] {
	const passed = new Set<string>();
	for (const line of tap.split("\n")) {
		const m = line.match(/^\s*ok \d+ - (.+?)(?: # .*)?$/);
		if (m) passed.add(m[1].trim());
	}
	return declared.filter((name) => passed.has(name));
}

/** Counts each declared test as passed when Node's TAP output has an "ok" line for it. */
export function countByArea(tap: string, declared: string[]): AreaCounts {
	const passed = new Set(passedTests(tap, declared));
	const counts = Object.fromEntries(AREAS.map((a) => [a, { passed: 0, total: 0 }])) as AreaCounts;
	for (const name of declared) {
		const area = name.slice(0, name.indexOf(":")) as Area;
		counts[area].total++;
		if (passed.has(name)) counts[area].passed++;
	}
	return counts;
}

/** The test container's docker run arguments. The files must sit in one folder, mounted read-only with playwright-core;
 * nothing is published to the host. */
export function hiddenBoxArgs(o: {
	name: string;
	network: string;
	uid: number;
	gid: number;
	dir: string;
	playwrightCore: string;
	image: string;
	files: string[];
	baseUrl: string;
	plainUrl: string;
	/** From group 2: the copies with the test mailbox and with Turnstile's test keys, when they started. */
	emailUrl?: string | null;
	guardUrl?: string | null;
	/** From group 2: the copy the kit restarts on request, and the folder where tests ask (kit/control.ts). */
	restartUrl?: string | null;
	controlDir?: string | null;
}): string[] {
	for (const file of o.files) if (dirname(file) !== o.dir) throw new Error(`${file} is not in ${o.dir}`);
	return [
		"run", "--rm", "--init", "--name", o.name, "--network", o.network, "--user", `${o.uid}:${o.gid}`,
		"--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--pids-limit", "4096", "--memory", "8g", "--shm-size", "1g",
		"-e", "HOME=/tmp", "-e", `TRIAL_BASE_URL=${o.baseUrl}`, "-e", `TRIAL_PLAIN_URL=${o.plainUrl}`,
		...(o.emailUrl ? ["-e", `TRIAL_EMAIL_URL=${o.emailUrl}`] : []), ...(o.guardUrl ? ["-e", `TRIAL_GUARD_URL=${o.guardUrl}`] : []),
		...(o.restartUrl ? ["-e", `TRIAL_RESTART_URL=${o.restartUrl}`] : []),
		...(o.controlDir ? ["-e", "TRIAL_CONTROL_DIR=/kit/control", "-v", `${o.controlDir}:/kit/control`] : []),
		"-v", `${o.dir}:/kit/hidden:ro`, "-v", `${o.playwrightCore}:/kit/node_modules/playwright-core:ro`, "-w", "/kit", o.image,
		"node", "--test", "--test-reporter=tap", "--test-timeout=180000", "--test-concurrency=2", "--test-force-exit",
		...o.files.map((file) => `/kit/hidden/${basename(file)}`),
	];
}

/** The docker commands that run the test container: one `run` on one network, or, for a build on several networks
 * (group 3's Compose systems), `create`, a `network connect` for each other network, and `start -a`, so the tests
 * start only once every network is joined. */
export function hiddenBoxCommands(runArgs: string[], name: string, moreNetworks: string[]): string[][] {
	if (moreNetworks.length === 0) return [runArgs];
	if (runArgs[0] !== "run") throw new Error("expected docker run arguments");
	return [["create", ...runArgs.slice(1)], ...moreNetworks.map((network) => ["network", "connect", network, name]), ["start", "-a", name]];
}

/** Runs the files in a test container on the build's network and returns the counts and the TAP text. */
export async function runHidden(
	files: string[],
	build: {
		network: string;
		/** Group 3: the other networks the test container joins. */
		moreNetworks?: string[];
		/** Group 3's scaling file runs its tests one at a time. */
		concurrency?: number;
		inside: { baseUrl: string | null; plainUrl: string | null; emailUrl?: string | null; guardUrl?: string | null; restartUrl?: string | null };
		control?: (request: ControlRequest) => Promise<ControlAnswer>;
	},
): Promise<{ counts: AreaCounts; tap: string }> {
	const declared = files.flatMap((file) => declaredTests(readFileSync(file, "utf8")));
	if (!build.inside.baseUrl || !build.inside.plainUrl) throw new Error("the build isn't serving");
	const name = `${build.network}-hidden-${randomBytes(3).toString("hex")}`;
	let controlDir: string | null = null;
	const args = hiddenBoxArgs({
		name,
		network: build.network,
		uid: process.getuid?.() ?? 1000,
		gid: process.getgid?.() ?? 1000,
		dir: dirname(files[0]),
		playwrightCore: PLAYWRIGHT_CORE,
		image: TEST_IMAGE,
		files,
		baseUrl: build.inside.baseUrl,
		plainUrl: build.inside.plainUrl,
		emailUrl: build.inside.emailUrl,
		guardUrl: build.inside.guardUrl,
		restartUrl: build.inside.restartUrl,
		controlDir: build.control ? (controlDir = mkdtempSync(join(tmpdir(), "trial-control-"))) : null,
	});
	if (build.concurrency) args[args.indexOf("--test-concurrency=2")] = `--test-concurrency=${build.concurrency}`;
	const control = build.control && controlDir ? serveControl(controlDir, build.control) : null;
	try {
		let result = { stdout: "", stderr: "", code: 0 };
		for (const command of hiddenBoxCommands(args, name, build.moreNetworks ?? [])) {
			result = await exec("docker", command, { timeoutMs: 90 * 60_000 });
			if (command[0] === "network" && result.code !== 0) throw new Error(`the test container couldn't join ${command[2]}: ${result.stderr.trim().slice(0, 300)}`);
		}
		return { counts: countByArea(result.stdout, declared), tap: result.stdout };
	} finally {
		await exec("docker", ["rm", "-f", name]);
		await control?.stop();
		if (controlDir) rmSync(controlDir, { recursive: true, force: true });
	}
}
