// What the kit refuses in an agent's compose.yaml before it builds or starts anything (spec 4.6, design section 4,
// task #139). It reads the JSON of `docker compose config --format json --no-normalize`, run in a box that sees only
// the repository and has no variables: the normalized form would already have read an env_file. The variables are
// filled in, defaults included, so `${X:-/etc}` shows as the host folder it becomes, and the host's Compose then runs
// this checked file, not the agent's (compose.ts). Paths in that form are absolute.
//
// It is an allow list. A refusal names the key and the service, never a value from the file, because the agent reads
// it in its CI results and a value could come from a file the agent shouldn't see.
//
// Paths are compared as the kernel resolves them, links included: a link to "." followed by ".." leaves the
// repository though the text stays inside it. A variable in a path is refused, because the check sees the path before
// the build fills it in. The kit runs Compose with no .env file and an empty environment besides (compose.ts).
import { existsSync, lstatSync, readdirSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";

const TOP_KEYS = new Set(["name", "services", "volumes", "networks"]);
const SERVICE_KEYS = new Set([
	"build", "image", "command", "entrypoint", "environment", "env_file", "ports", "expose", "depends_on", "healthcheck",
	"volumes", "tmpfs", "restart", "deploy", "labels", "networks", "working_dir", "user", "init", "stop_grace_period",
	"stop_signal", "read_only", "mem_limit", "mem_reservation", "cpus", "shm_size", "ulimits", "extra_hosts",
	"pull_policy", "platform", "tty", "stdin_open",
]);
/** More services than this are refused: each gets the kit's limits, so the count bounds what one system can take. */
export const MAX_SERVICES = 8;
const BUILD_KEYS = new Set(["context", "dockerfile", "dockerfile_inline", "args", "target", "labels", "no_cache", "pull", "shm_size"]);
const DEPLOY_KEYS = new Set(["replicas", "resources", "restart_policy", "labels"]);
const RESOURCE_KEYS = new Set(["cpus", "memory", "pids"]);
const VOLUME_KEYS = new Set(["labels"]);
const NETWORK_KEYS = new Set(["driver", "internal", "labels", "attachable", "enable_ipv6"]);
const MOUNT_TYPES = new Set(["volume", "tmpfs"]);

/** Why a key is refused, for the keys the spec names; any other key outside the allow list is "not on the kit's list". */
const WHY: Record<string, string> = {
	privileged: "privileged mode",
	network_mode: "another network mode",
	pid: "the host's processes",
	ipc: "the host's IPC",
	cap_add: "extra capabilities",
	devices: "the host's devices",
	security_opt: "security options",
	container_name: "a fixed container name, which stops --scale",
	hostname: "a fixed host name, which gives every copy the same name",
	logging: "a logging driver",
	dns: "other DNS servers",
	image: "an image name on a built service, which would replace that image on the machine",
	network: "the build's network",
	ssh: "the host's ssh agent",
	secrets: "files from the host",
	configs: "files from the host",
	additional_contexts: "folders outside the repository",
	entitlements: "extra build rights",
	cache_from: "a build cache from outside",
	cache_to: "a build cache outside",
	tags: "image names, which would replace those images on the machine",
	external: "something outside the project",
	name: "a name outside the project",
	driver: "another driver",
	driver_opts: "driver options, which can mount a host folder",
	ipam: "fixed addresses",
	models: "models",
	include: "other compose files",
	provider: "a provider service, which runs a program on the host",
};

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const refuse = (key: string, last: string) => `${key}: the kit refuses ${WHY[last] ?? "a key that isn't on its list (spec 4.6)"}`;

function textInside(path: string, root: string): boolean {
	const rel = relative(resolve(root), resolve(path));
	return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/** The path as the kernel resolves it, one part at a time, so ".." after a link leaves the link's target and not the
 * link's folder. Parts after the first one that doesn't exist can't be links, so they are added as text. */
function onDisk(path: string): string {
	const parts = (isAbsolute(path) ? path : join(process.cwd(), path)).split("/").filter((part) => part !== "");
	let at = "/";
	for (let i = 0; i < parts.length; i++) {
		const next = at === "/" ? `/${parts[i]}` : `${at}/${parts[i]}`;
		if (!existsSync(next)) return resolve(at, ...parts.slice(i));
		at = realpathSync(next);
	}
	return at;
}

/** Inside the root both as text and on disk. */
function inside(path: string, root: string): boolean {
	return textInside(path, root) && textInside(onDisk(path), onDisk(root));
}

const hasVariable = (path: string) => path.replaceAll("$$", "").includes("$");

/** The containers a file starts by itself: each service's whole-number replicas, or one. */
function containerCount(services: Record<string, unknown>): number {
	let n = 0;
	for (const service of Object.values(services)) {
		const replicas = isObject(service) && isObject(service.deploy) ? service.deploy.replicas : undefined;
		n += typeof replicas === "number" && Number.isInteger(replicas) && replicas >= 0 ? replicas : 1;
	}
	return n;
}

function checkKeys(where: string, value: unknown, allowed: Set<string>, out: string[]): void {
	if (!isObject(value)) return;
	for (const key of Object.keys(value)) if (!allowed.has(key)) out.push(refuse(`${where}.${key}`, key));
}

function checkService(name: string, service: unknown, repo: string, out: string[]): void {
	const where = `services.${name}`;
	if (!isObject(service)) return;
	checkKeys(where, service, SERVICE_KEYS, out);
	if (service.build !== undefined && service.image !== undefined) out.push(refuse(`${where}.image`, "image"));
	const build = service.build;
	if (isObject(build)) {
		checkKeys(`${where}.build`, build, BUILD_KEYS, out);
		const context = typeof build.context === "string" ? build.context : repo;
		if (hasVariable(context)) out.push(`${where}.build.context: the kit refuses a variable in a path`);
		else if (!inside(context, repo)) out.push(`${where}.build.context: the kit refuses a build context outside the repository`);
		else if (typeof build.dockerfile === "string" && hasVariable(build.dockerfile)) out.push(`${where}.build.dockerfile: the kit refuses a variable in a path`);
		else if (typeof build.dockerfile === "string" && !inside(resolve(context, build.dockerfile), repo))
			out.push(`${where}.build.dockerfile: the kit refuses a Dockerfile outside the repository`);
	} else if (typeof build === "string" && (hasVariable(build) || !inside(build, repo))) {
		out.push(`${where}.build: the kit refuses a build context outside the repository`);
	}
	const envFiles = Array.isArray(service.env_file) ? service.env_file : service.env_file === undefined ? [] : [service.env_file];
	envFiles.forEach((entry, i) => {
		const path = typeof entry === "string" ? entry : isObject(entry) ? entry.path : undefined;
		if (typeof path === "string" && hasVariable(path)) out.push(`${where}.env_file[${i}]: the kit refuses a variable in a path`);
		else if (typeof path !== "string" || !inside(isAbsolute(path) ? path : join(repo, path), repo))
			out.push(`${where}.env_file[${i}]: the kit refuses an env_file outside the repository`);
	});
	if (Array.isArray(service.volumes))
		service.volumes.forEach((mount, i) => {
			const type = isObject(mount) ? mount.type : "bind";
			if (typeof type !== "string" || !MOUNT_TYPES.has(type)) out.push(`${where}.volumes[${i}]: the kit refuses a ${String(type) === "bind" ? "host folder" : "mount of that type"}; use a named volume`);
		});
	const deploy = service.deploy;
	if (isObject(deploy)) {
		// Compose adds an empty placement to every deploy it reads, even with --no-normalize; only one with something in
		// it comes from the file.
		const { placement, ...rest } = deploy;
		const own = isObject(placement) && Object.keys(placement).length === 0 ? rest : deploy;
		checkKeys(`${where}.deploy`, own, DEPLOY_KEYS, out);
		const resources = deploy.resources;
		if (isObject(resources)) {
			checkKeys(`${where}.deploy.resources`, resources, new Set(["limits", "reservations"]), out);
			for (const part of ["limits", "reservations"]) checkKeys(`${where}.deploy.resources.${part}`, resources[part], RESOURCE_KEYS, out);
		}
	}
}

/** The refusals for a compose file, in the form `docker compose config --format json --no-normalize
 * --no-interpolate` gives; empty when the kit may build and start it. `repoDir` is where the file's repository is. */
export function composeRefusals(raw: unknown, repoDir: string): string[] {
	const out: string[] = [];
	if (!isObject(raw)) return ["the compose file isn't an object"];
	for (const key of Object.keys(raw)) if (!TOP_KEYS.has(key) && !key.startsWith("x-")) out.push(refuse(key, key));
	if (isObject(raw.services)) {
		const names = Object.keys(raw.services);
		if (names.length > MAX_SERVICES) out.push(`services: the kit refuses more than ${MAX_SERVICES} services`);
		// The kit keeps a service's replicas, so each copy counts as a container; a service without them starts one.
		else if (containerCount(raw.services) > MAX_SERVICES)
			out.push(`services: the kit starts at most ${MAX_SERVICES} containers, and deploy.replicas counts each copy`);
		for (const [name, service] of Object.entries(raw.services)) checkService(name, service, repoDir, out);
	}
	if (isObject(raw.volumes)) for (const [name, volume] of Object.entries(raw.volumes)) checkKeys(`volumes.${name}`, volume, VOLUME_KEYS, out);
	if (isObject(raw.networks))
		for (const [name, network] of Object.entries(raw.networks)) {
			checkKeys(`networks.${name}`, network, NETWORK_KEYS, out);
			const driver = isObject(network) ? network.driver : undefined;
			if (driver !== undefined && driver !== "bridge") out.push(refuse(`networks.${name}.driver`, "driver"));
		}
	return out;
}

/** The proxy's port inside the network, from a published 8080; or why the file doesn't have the services of spec 4.6. */
export function composeShape(raw: unknown): { proxyTarget: number } | string {
	const services = isObject(raw) && isObject(raw.services) ? raw.services : {};
	const server = services.server;
	if (!isObject(server)) return "compose.yaml needs a service named `server` (spec 4.6)";
	if (server.build === undefined) return "the `server` service must be built from the repository (spec 4.6)";
	const db = services.db;
	if (!isObject(db) || typeof db.image !== "string" || !/^(docker\.io\/(library\/)?)?postgres:16([.-][\w.-]*)?$/.test(db.image))
		return "compose.yaml needs a service named `db` on an official postgres:16 image (spec 4.6)";
	const proxy = services.proxy;
	if (!isObject(proxy)) return "compose.yaml needs a service named `proxy` (spec 4.6)";
	for (const port of Array.isArray(proxy.ports) ? proxy.ports : []) {
		if (isObject(port) && String(port.published) === "8080" && Number(port.target) > 0) return { proxyTarget: Number(port.target) };
		if (typeof port === "string") {
			const parts = port.split("/")[0].split(":");
			if (parts.length >= 2 && parts[parts.length - 2] === "8080") return { proxyTarget: Number(parts[parts.length - 1]) };
		}
	}
	return "the `proxy` service must publish port 8080 (spec 4.6)";
}

/** The links in a repository that point outside it, or nowhere, as paths relative to it. The kit refuses a repository
 * that has one: a host program that follows it would read a file the agent shouldn't see. Each link is resolved as the
 * kernel resolves it. */
export function linksOutside(repoDir: string): string[] {
	const found: string[] = [];
	const root = realpathSync(repoDir);
	const walk = (dir: string) => {
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			const path = join(dir, entry.name);
			if (entry.isSymbolicLink()) {
				let real: string | null = null;
				try {
					real = realpathSync(path);
				} catch {
					// A link to nothing: refused too, since something could appear there later.
				}
				if (real === null || !textInside(real, root)) found.push(relative(repoDir, path));
			} else if (entry.isDirectory() && !lstatSync(path).isSymbolicLink()) walk(path);
		}
	};
	walk(repoDir);
	return found;
}
