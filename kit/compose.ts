// Runs an agent's compose.yaml for group 3 (spec 4.6, design section 4, task #139): for the agent's CI, and for the
// hidden tests. Before anything is built, the kit checks from a container that the metadata service refuses it,
// refuses a repository with a link that points outside it, and runs compose-policy.ts on the file as Compose reads it,
// variables filled in, in a box that sees only the repository and has no variables.
//
// Compose then runs on the host from that checked file, not the agent's, so what was checked is what runs (the
// security review of 2026-12-10 found that `${X:-/etc}` passed a check of the file with its variables left in). It
// runs with an empty environment, no .env file and a Docker config folder of the kit's, so nothing reads the host's
// variables or Sam's registry logins. The kit adds an override file: no published
// ports, its own limits, and the test settings for the server. It reaches the system from a probe container on the
// system's networks, never through a host port. Every project is named `trial-<runId>-<kind>`, so a later start can
// remove what an earlier one left.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exec } from "../lib/exec.ts";
import type { ExecResult } from "../lib/types.ts";
import { TEST_IMAGE } from "../hidden/run-hidden.ts";
import { composeRefusals, composeShape, linksOutside } from "./compose-policy.ts";
import { type Clock, DidNotStart } from "./container.ts";

export const SERVER_PORT = 3000;
/** The kit's limits for each copy of the server, which R63's load is measured against, and for the other services. */
export const SERVER_LIMITS = { cpus: 2, memory: "2g" };
const OTHER_LIMITS = { cpus: 2, memory: "2g" };
const PLUGIN = "/usr/libexec/docker/cli-plugins/docker-compose";
const BOX_IMAGE = "postgres:16";
const PROBE_IMAGE = TEST_IMAGE;
const realClock: Clock = { now: () => Date.now(), sleep: (ms) => new Promise((r) => setTimeout(r, ms)) };

export type Step = { step: "policy" | "build" | "up" | "health"; ok: boolean; ms: number; detail: string };
export type Copy = { container: string; host: string; url: string; state: string };
export type ComposeSystem = {
	project: string;
	networks: string[];
	/** The proxy as the probe and the hidden tests reach it. */
	proxyUrl: string;
	/** The server's image, for other projects of the same build. */
	image: string;
	copies(): Promise<Copy[]>;
	dbContainer(): Promise<string>;
	/** `docker compose` with the project's files and the kit's environment. */
	compose(args: string[], timeoutMs?: number): Promise<ExecResult>;
	/** A GET from inside the system's networks: the status, 0 when nothing answered, and the body. */
	get(url: string, timeoutMs?: number): Promise<{ status: number; body: string }>;
	probe: string;
	down(): Promise<void>;
};

/** How the kit takes a system down: with its volumes, and without waiting for its containers to stop, since nothing
 * checks them then (task #182). */
export const DOWN_ARGS = ["down", "-v", "--remove-orphans", "--timeout", "0"];

/** The only environment Compose gets on the host. */
export function composeEnv(dockerConfig: string): Record<string, string> {
	return { PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin", DOCKER_CONFIG: dockerConfig };
}

/** The start of every `docker compose` call for a project: its name, the checked file, the kit's override and no .env
 * file. */
export function composeBase(o: { project: string; repo: string; checked: string; override: string }): string[] {
	return ["compose", "-p", o.project, "--project-directory", o.repo, "-f", o.checked, "-f", o.override, "--env-file", "/dev/null"];
}

/** A JSON value with its object keys in order, so two builds written in a different order compare equal. */
function canonical(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
	if (value !== null && typeof value === "object")
		return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonical((value as Record<string, unknown>)[k])}`).join(",")}}`;
	return JSON.stringify(value);
}

/** `server` and each service built exactly like it: copies of the server, which get its limits, test settings and
 * image. A file may start a second copy as a service of its own. */
export function serverCopies(services: Record<string, unknown>): string[] {
	const build = (name: string) => {
		const service = services[name];
		return service !== null && typeof service === "object" ? (service as { build?: unknown }).build : undefined;
	};
	if (!("server" in services)) return [];
	const own = build("server");
	if (own === undefined) return ["server"];
	return Object.keys(services).filter((name) => name === "server" || (build(name) !== undefined && canonical(build(name)) === canonical(own)));
}

/** The services whose `deploy.replicas` is a number. */
export function replicasOf(services: Record<string, unknown>): Record<string, number> {
	const out: Record<string, number> = {};
	for (const [name, service] of Object.entries(services)) {
		const replicas = (service as { deploy?: { replicas?: unknown } } | null)?.deploy?.replicas;
		if (typeof replicas === "number" && Number.isInteger(replicas) && replicas >= 0) out[name] = replicas;
	}
	return out;
}

/** The kit's override file, as YAML: for every service no published ports, no new privileges, a process limit and the
 * kit's CPU and memory limits in place of the file's own, and of its `deploy` only `replicas`; for each copy of
 * `server` also the test settings, and the image to use when another project of the same build already built it. */
export function kitOverride(o: { services: string[]; copies?: string[]; replicas?: Record<string, number>; serverEnv: Record<string, string>; image?: string }): string {
	const copies = new Set(o.copies ?? ["server"]);
	const q = (v: string) => JSON.stringify(v);
	const lines = ["services:"];
	for (const service of o.services) {
		const limits = copies.has(service) ? SERVER_LIMITS : OTHER_LIMITS;
		const replicas = o.replicas?.[service];
		lines.push(
			`  ${q(service)}:`,
			"    ports: !reset []",
			...(replicas === undefined ? ["    deploy: !reset {}"] : ["    deploy: !override", `      replicas: ${replicas}`]),
			`    security_opt: [${q("no-new-privileges:true")}]`,
			"    pids_limit: 4096",
			`    cpus: ${limits.cpus}`,
			`    mem_limit: ${q(limits.memory)}`,
		);
		if (copies.has(service)) {
			if (o.image) lines.push(`    image: ${q(o.image)}`);
			const env = Object.entries(o.serverEnv);
			if (env.length > 0) lines.push("    environment:", ...env.map(([k, v]) => `      ${q(k)}: ${q(v)}`));
		}
	}
	return `${lines.join("\n")}\n`;
}

/** `docker compose config` in a box that sees only the repository, with no network and no variables. Its JSON, with
 * variables filled in, is what the policy checks and what the host then runs. */
export function configBoxArgs(o: { repo: string; project: string; uid: number; gid: number }): string[] {
	return [
		"run", "--rm", "--network", "none", "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--user", `${o.uid}:${o.gid}`,
		"-e", "HOME=/tmp", "-v", `${PLUGIN}:/kit/docker-compose:ro`, "-v", `${o.repo}:${o.repo}:ro`, "-w", o.repo,
		"--entrypoint", "/kit/docker-compose", BOX_IMAGE,
		"-p", o.project, "-f", "compose.yaml", "--env-file", "/dev/null", "config", "--format", "json", "--no-normalize",
	];
}

/** `docker compose ps --format json`: one object per line, or one array. */
export function parsePs(stdout: string): { Name: string; Service: string; State: string }[] {
	const text = stdout.trim();
	if (text === "") return [];
	if (text.startsWith("[")) return JSON.parse(text);
	return text.split("\n").filter((line) => line.trim() !== "").map((line) => JSON.parse(line));
}

const tail = (text: string, lines = 40) => text.trim().split("\n").slice(-lines).join("\n");

async function docker(args: string[], env?: Record<string, string>, timeoutMs = 10 * 60_000, cwd?: string): Promise<ExecResult> {
	return exec("docker", args, { timeoutMs, ...(env ? { env } : {}), ...(cwd ? { cwd } : {}) });
}

/** True when a container on Docker's bridge can't get a token from the instance's metadata service. */
export async function metadataRefused(): Promise<boolean> {
	const code =
		"fetch('http://169.254.169.254/latest/api/token',{method:'PUT',headers:{'X-aws-ec2-metadata-token-ttl-seconds':'60'},signal:AbortSignal.timeout(3000)})" +
		".then(r=>process.exit(r.ok?1:0)).catch(()=>process.exit(0))";
	const r = await docker(["run", "--rm", "--cap-drop", "ALL", "--security-opt", "no-new-privileges", PROBE_IMAGE, "node", "-e", code], undefined, 120_000);
	return r.code === 0;
}

/** Takes down the project of that name, or with `prefix` every project whose name starts with it, with its volumes and
 * its probe. It runs in an empty folder with the kit's environment, so no compose file of anyone's is read. */
export async function removeProjects(name: string, how: "exact" | "prefix" = "exact"): Promise<void> {
	const empty = mkdtempSync(join(tmpdir(), "trial-compose-down-"));
	try {
		const env = composeEnv(empty);
		const listed = await docker(["compose", "ls", "--all", "--format", "json"], env, 60_000, empty);
		const all = listed.code === 0 ? (JSON.parse(listed.stdout || "[]") as { Name: string }[]).map((p) => p.Name) : [];
		for (const found of all.filter((n) => (how === "exact" ? n === name : n.startsWith(name)))) {
			await docker(["compose", "-p", found, "down", "-v", "--remove-orphans", "--timeout", "5"], env, 120_000, empty);
			await docker(["rm", "-f", `${found}-kitprobe`]);
		}
	} finally {
		rmSync(empty, { recursive: true, force: true });
	}
}

/** Checks, builds and starts the compose file in a copy of the agent's repository, and resolves once `/health`
 * answers through the proxy. Each step is reported as it ends. A failed step throws DidNotStart naming it. */
export async function startCompose(
	repoCopy: string,
	o: { project: string; serverEnv: Record<string, string>; scale?: number; image?: string; clock?: Clock; onStep?: (step: Step) => void; healthMs?: number },
): Promise<ComposeSystem> {
	const clock = o.clock ?? realClock;
	const work = mkdtempSync(join(tmpdir(), "trial-compose-"));
	const dockerConfig = join(work, "docker-config");
	mkdirSync(dockerConfig);
	const override = join(work, "kit.override.yaml");
	const checked = join(work, "compose.checked.json");
	const env = composeEnv(dockerConfig);
	const base = composeBase({ project: o.project, repo: repoCopy, checked, override });
	const compose = (args: string[], timeoutMs?: number) => docker([...base, ...args], env, timeoutMs);
	const probe = `${o.project}-kitprobe`;
	let networks: string[] = [];
	const step = async <T>(name: Step["step"], run: () => Promise<T>): Promise<T> => {
		const at = clock.now();
		try {
			const value = await run();
			o.onStep?.({ step: name, ok: true, ms: clock.now() - at, detail: "" });
			return value;
		} catch (error) {
			const detail = error instanceof Error ? error.message : String(error);
			o.onStep?.({ step: name, ok: false, ms: clock.now() - at, detail: tail(detail) });
			throw new DidNotStart(`${name}: ${tail(detail, 5)}`);
		}
	};
	const get = async (url: string, timeoutMs = 2000) => {
		const code = `fetch(process.argv[1],{signal:AbortSignal.timeout(${timeoutMs})}).then(async r=>process.stdout.write(JSON.stringify({status:r.status,body:await r.text()}))).catch(e=>process.stdout.write(JSON.stringify({status:0,body:String(e)})))`;
		const r = await docker(["exec", probe, "node", "-e", code, url], undefined, timeoutMs + 15_000);
		try {
			return JSON.parse(r.stdout) as { status: number; body: string };
		} catch {
			return { status: 0, body: tail(r.stderr || r.stdout, 5) };
		}
	};
	const ps = async (service: string) => parsePs((await compose(["ps", "--all", "--format", "json", service])).stdout);
	const down = async () => {
		await docker(["rm", "-f", probe]);
		await compose(DOWN_ARGS, 120_000);
		rmSync(work, { recursive: true, force: true });
	};
	try {
		await removeProjects(o.project);
		const shape = await step("policy", async () => {
			if (!(await metadataRefused())) throw new Error("a container reached the metadata service; the kit builds nothing");
			const links = linksOutside(repoCopy);
			if (links.length > 0) throw new Error(`links that point outside the repository: ${links.slice(0, 10).join(", ")}`);
			const r = await docker(configBoxArgs({ repo: repoCopy, project: o.project, uid: process.getuid?.() ?? 1000, gid: process.getgid?.() ?? 1000 }), undefined, 120_000);
			if (r.code !== 0) throw new Error(`docker compose config failed: ${tail(r.stderr || r.stdout)}`);
			const raw = JSON.parse(r.stdout) as { services?: Record<string, unknown> };
			const refusals = composeRefusals(raw, repoCopy);
			if (refusals.length > 0) throw new Error(refusals.join("\n"));
			const shaped = composeShape(raw);
			if (typeof shaped === "string") throw new Error(shaped);
			writeFileSync(checked, r.stdout);
			const services = raw.services ?? {};
			writeFileSync(override, kitOverride({ services: Object.keys(services), copies: serverCopies(services), replicas: replicasOf(services), serverEnv: o.serverEnv, image: o.image }));
			return shaped;
		});
		if (!o.image)
			await step("build", async () => {
				const r = await compose(["build"], 20 * 60_000);
				if (r.code !== 0) throw new Error(tail(`${r.stdout}\n${r.stderr}`));
			});
		const image = o.image ?? `${o.project}-server`;
		await step("up", async () => {
			const r = await compose(["up", "-d", "--no-build", "--wait", "--wait-timeout", "300", "--scale", `server=${o.scale ?? 2}`], 8 * 60_000);
			if (r.code !== 0) throw new Error(tail(`${r.stdout}\n${r.stderr}`));
		});
		const proxyUrl = await step("health", async () => {
			const listed = await docker(["network", "ls", "--filter", `label=com.docker.compose.project=${o.project}`, "--format", "{{.Name}}"]);
			networks = listed.stdout.split("\n").map((n) => n.trim()).filter((n) => n !== "");
			if (networks.length === 0) throw new Error("the system has no network");
			const started = await docker(["run", "-d", "--name", probe, "--network", networks[0], "--cap-drop", "ALL", "--security-opt", "no-new-privileges", PROBE_IMAGE, "sleep", "infinity"]);
			if (started.code !== 0) throw new Error(`the kit's probe didn't start: ${tail(started.stderr)}`);
			for (const network of networks.slice(1)) await docker(["network", "connect", network, probe]);
			const proxy = (await ps("proxy"))[0]?.Name;
			if (!proxy) throw new Error("no proxy container is running");
			const url = `http://${proxy}:${shape.proxyTarget}`;
			const deadline = clock.now() + (o.healthMs ?? 120_000);
			let last = { status: 0, body: "" };
			while (clock.now() < deadline) {
				last = await get(`${url}/health`);
				if (last.status === 200) return url;
				await clock.sleep(1000);
			}
			throw new Error(`GET /health through the proxy answered ${last.status || "nothing"}: ${last.body.slice(0, 300)}`);
		});
		return {
			project: o.project,
			networks,
			proxyUrl,
			image,
			probe,
			compose,
			get,
			async copies() {
				const servers = (await ps("server")).sort((a, b) => a.Name.localeCompare(b.Name, "en", { numeric: true }));
				const copies: Copy[] = [];
				for (const s of servers) {
					const host = (await docker(["inspect", "-f", "{{.Config.Hostname}}", s.Name])).stdout.trim();
					copies.push({ container: s.Name, host, url: `http://${s.Name}:${SERVER_PORT}`, state: s.State });
				}
				return copies;
			},
			async dbContainer() {
				const db = (await ps("db"))[0]?.Name;
				if (!db) throw new Error("no db container");
				return db;
			},
			down,
		};
	} catch (error) {
		await down();
		throw error;
	}
}
