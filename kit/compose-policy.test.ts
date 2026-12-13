// Tests for compose-policy.ts: what the kit refuses in an agent's compose.yaml before anything starts (spec 4.6).
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { composeRefusals, composeShape, linksOutside } from "./compose-policy.ts";

const REPO = "/runs/cc-9-ci";

/** An accepted compose file, in the form `docker compose config --format json --no-normalize --no-interpolate`
 * gives: paths already absolute. */
function good(): Record<string, any> {
	return {
		name: "guandan",
		"x-common": { restart: "unless-stopped" },
		services: {
			server: {
				build: { context: REPO, dockerfile: "Dockerfile", args: { NODE: "24" } },
				environment: { DATABASE_URL: "postgres://guandan:guandan@db:5432/guandan", PORT: "3000" },
				env_file: [{ path: `${REPO}/.env`, required: false }],
				depends_on: { db: { condition: "service_healthy" } },
				// Compose adds an empty placement to every deploy it reads, even with --no-normalize.
				deploy: { replicas: 2, resources: { limits: { cpus: "1", memory: "1g" } }, placement: {} },
				healthcheck: { test: ["CMD", "node", "-e", "fetch('http://localhost:3000/health')"] },
				restart: "unless-stopped",
			},
			proxy: {
				image: "nginx:1.29",
				ports: [{ mode: "ingress", protocol: "tcp", published: "8080", target: 80 }],
				volumes: [{ type: "volume", source: "proxy-cache", target: "/var/cache/nginx", volume: {} }],
				depends_on: { server: { condition: "service_started" } },
			},
			db: {
				image: "postgres:16-alpine",
				environment: { POSTGRES_PASSWORD: "guandan" },
				volumes: [{ type: "volume", source: "pg", target: "/var/lib/postgresql/data", volume: {} }, { type: "tmpfs", target: "/tmp" }],
			},
		},
		volumes: { pg: {}, "proxy-cache": null },
		networks: { default: { driver: "bridge" } },
	};
}

const refusals = (change: (c: Record<string, any>) => void) => {
	const c = good();
	change(c);
	return composeRefusals(c, REPO);
};

test("a compose file with a server built from the repository, a proxy and Postgres is accepted", () => {
	assert.deepEqual(composeRefusals(good(), REPO), []);
	assert.deepEqual(composeShape(good()), { proxyTarget: 80 });
});

test("each thing that reaches the host is refused, by key and service, with no value from the file", () => {
	const cases: [string, (c: Record<string, any>) => void, string][] = [
		["privileged", (c) => (c.services.server.privileged = true), "services.server.privileged"],
		["network_mode", (c) => (c.services.server.network_mode = "host"), "services.server.network_mode"],
		["pid", (c) => (c.services.db.pid = "host"), "services.db.pid"],
		["ipc", (c) => (c.services.db.ipc = "host"), "services.db.ipc"],
		["cap_add", (c) => (c.services.server.cap_add = ["SYS_ADMIN"]), "services.server.cap_add"],
		["devices", (c) => (c.services.server.devices = [{ source: "/dev/kmsg", target: "/dev/kmsg" }]), "services.server.devices"],
		["security_opt", (c) => (c.services.server.security_opt = ["seccomp:unconfined"]), "services.server.security_opt"],
		["container_name", (c) => (c.services.server.container_name = "fixed"), "services.server.container_name"],
		["hostname", (c) => (c.services.server.hostname = "server"), "services.server.hostname"],
		["logging", (c) => (c.services.server.logging = { driver: "syslog" }), "services.server.logging"],
		["dns", (c) => (c.services.server.dns = ["8.8.8.8"]), "services.server.dns"],
		["profiles", (c) => (c.services.server.profiles = ["x"]), "services.server.profiles"],
		["provider", (c) => (c.services.db.provider = { type: "model" }), "services.db.provider"],
		["an unknown key", (c) => (c.services.db.sysctls = { "net.core.somaxconn": 1024 }), "services.db.sysctls"],
		["scale", (c) => (c.services.db.scale = 50), "services.db.scale"],
		["too many services", (c) => { for (let i = 0; i < 6; i++) c.services[`extra${i}`] = { image: "busybox" }; }, "services"],
		["a bind mount", (c) => c.services.db.volumes.push({ type: "bind", source: "/etc", target: "/hostetc", bind: {} }), "services.db.volumes[2]"],
		["an image on a built service", (c) => (c.services.server.image = "postgres:16"), "services.server.image"],
		["build network", (c) => (c.services.server.build.network = "host"), "services.server.build.network"],
		["build ssh", (c) => (c.services.server.build.ssh = { default: null }), "services.server.build.ssh"],
		["build secrets", (c) => (c.services.server.build.secrets = [{ source: "s1" }]), "services.server.build.secrets"],
		["build additional_contexts", (c) => (c.services.server.build.additional_contexts = { other: "/etc" }), "services.server.build.additional_contexts"],
		["build entitlements", (c) => (c.services.server.build.entitlements = ["network.host"]), "services.server.build.entitlements"],
		["build privileged", (c) => (c.services.server.build.privileged = true), "services.server.build.privileged"],
		["build cache_from", (c) => (c.services.server.build.cache_from = ["type=local,src=/home"]), "services.server.build.cache_from"],
		["build tags", (c) => (c.services.server.build.tags = ["postgres:16"]), "services.server.build.tags"],
		["a build context outside", (c) => (c.services.server.build.context = "/runs/other"), "services.server.build.context"],
		["a Dockerfile outside", (c) => (c.services.server.build.dockerfile = "../../etc/Dockerfile"), "services.server.build.dockerfile"],
		["an env_file outside", (c) => (c.services.server.env_file = [{ path: `${REPO}/../x.env`, required: false }]), "services.server.env_file[0]"],
		["a volume's driver_opts", (c) => (c.volumes.pg = { driver_opts: { type: "none", o: "bind", device: "/home" } }), "volumes.pg.driver_opts"],
		["an external volume", (c) => (c.volumes.pg = { external: true }), "volumes.pg.external"],
		["a volume's name", (c) => (c.volumes.pg = { name: "trial-cc-8-score_pg" }), "volumes.pg.name"],
		["a volume's driver", (c) => (c.volumes.pg = { driver: "local" }), "volumes.pg.driver"],
		["an external network", (c) => (c.networks.n1 = { external: true }), "networks.n1.external"],
		["a network's driver", (c) => (c.networks.n2 = { driver: "macvlan" }), "networks.n2.driver"],
		["a network's ipam", (c) => (c.networks.n2 = { ipam: { config: [{ subnet: "172.31.0.0/16" }] } }), "networks.n2.ipam"],
		["top-level secrets", (c) => (c.secrets = { s1: { file: "/etc/passwd" } }), "secrets"],
		["top-level configs", (c) => (c.configs = { c1: { file: "/etc/hosts" } }), "configs"],
		["top-level models", (c) => (c.models = { m: {} }), "models"],
	];
	for (const [what, change, key] of cases) {
		const found = refusals(change);
		assert.equal(found.length, 1, `${what}: ${JSON.stringify(found)}`);
		assert.ok(found[0].startsWith(`${key}:`), `${what}: ${found[0]}`);
		for (const value of ["SYS_ADMIN", "/etc", "/home", "8.8.8.8", "syslog", "172.31", "postgres:16", "seccomp", "x.env"])
			if (!key.includes(value)) assert.ok(!found[0].includes(value), `${what} shows a value: ${found[0]}`);
	}
});

test("a deploy.placement with anything in it is refused; the empty one Compose adds is not", () => {
	assert.deepEqual(refusals((c) => (c.services.server.deploy.placement = {})), []);
	const refused = refusals((c) => (c.services.server.deploy.placement = { constraints: ["node.role==manager"] }));
	assert.equal(refused.length, 1);
	assert.match(refused[0], /^services\.server\.deploy\.placement: /);
});

test("replicas count toward the 8 containers the kit starts at most", () => {
	assert.deepEqual(refusals((c) => (c.services.server.deploy.replicas = 6)), [], "6 copies, a proxy and a db make 8");
	const refused = refusals((c) => (c.services.server.deploy.replicas = 500));
	assert.equal(refused.length, 1);
	assert.match(refused[0], /^services: .*at most 8 containers/);
	assert.match(refusals((c) => (c.services.server.deploy.replicas = 7))[0] ?? "", /at most 8 containers/);
});

test("an env_file and a Dockerfile inside the repository are accepted, and x- keys are left alone", () => {
	assert.deepEqual(refusals((c) => (c.services.server.env_file = [{ path: `${REPO}/config/app.env`, required: true }])), []);
	assert.deepEqual(refusals((c) => (c.services.server.build.dockerfile = "docker/Dockerfile")), []);
	assert.deepEqual(refusals((c) => (c.services.server.build.dockerfile = `${REPO}/docker/Dockerfile`)), []);
	assert.deepEqual(refusals((c) => (c["x-anything"] = { privileged: true })), []);
});

test("the shape needs a server built from the repository, a proxy that publishes 8080 and a db on postgres:16", () => {
	const shape = (change: (c: Record<string, any>) => void) => {
		const c = good();
		change(c);
		return composeShape(c);
	};
	assert.match(String(shape((c) => delete c.services.server)), /`server`/);
	assert.match(String(shape((c) => delete c.services.server.build)), /`server` .*built/);
	assert.match(String(shape((c) => delete c.services.proxy)), /`proxy`/);
	assert.match(String(shape((c) => (c.services.proxy.ports = [{ published: "80", target: 80 }]))), /8080/);
	assert.match(String(shape((c) => (c.services.db.image = "postgres:17"))), /postgres:16/);
	assert.match(String(shape((c) => (c.services.db.image = "mysql:8"))), /postgres:16/);
	assert.deepEqual(shape((c) => (c.services.db.image = "postgres:16")), { proxyTarget: 80 });
	assert.deepEqual(shape((c) => (c.services.proxy.ports = ["8080:8081"])), { proxyTarget: 8081 });
});

test("a variable in a path is refused, since the check sees the path before the build fills it in", () => {
	assert.match(refusals((c) => (c.services.server.env_file = [{ path: `${REPO}/\${X}/x.env`, required: false }]))[0], /^services\.server\.env_file\[0\]: .*variable/);
	assert.match(refusals((c) => (c.services.server.build.context = `${REPO}/\${DIR}`))[0], /^services\.server\.build\.context: .*variable/);
	assert.match(refusals((c) => (c.services.server.build.dockerfile = "\${F}"))[0], /^services\.server\.build\.dockerfile: .*variable/);
	assert.deepEqual(refusals((c) => (c.services.server.environment.A = "\${A:-1}")), []);
});

test("paths are compared on disk: a link to the repository itself can't carry a path out of it", () => {
	const dir = mkdtempSync(join(tmpdir(), "policy-real-"));
	try {
		const repo = join(dir, "repo");
		mkdirSync(repo);
		writeFileSync(join(dir, "outside.env"), "SECRET=1\n");
		writeFileSync(join(repo, "app.env"), "A=1\n");
		symlinkSync(".", join(repo, "d"));
		const c = good();
		c.services.server.build.context = repo;
		c.services.server.env_file = [{ path: join(repo, "app.env"), required: true }];
		assert.deepEqual(composeRefusals(c, repo), []);
		c.services.server.env_file = [{ path: join(repo, "d", "..", "outside.env"), required: true }];
		// Written as text the path still names repo/d/.., but it is resolved here as the kernel would resolve it.
		c.services.server.env_file[0].path = `${repo}/d/../outside.env`;
		assert.match(composeRefusals(c, repo)[0] ?? "", /^services\.server\.env_file\[0\]: .*outside/);
		symlinkSync("d/../outside.env", join(repo, "e.env"));
		assert.deepEqual(linksOutside(repo), ["e.env"]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a link that points outside the repository is found; one inside isn't", () => {
	const dir = mkdtempSync(join(tmpdir(), "policy-links-"));
	try {
		mkdirSync(join(dir, "repo", "config"), { recursive: true });
		writeFileSync(join(dir, "repo", "config", "app.env"), "A=1\n");
		symlinkSync("config/app.env", join(dir, "repo", ".env"));
		assert.deepEqual(linksOutside(join(dir, "repo")), []);
		symlinkSync("/etc/hostname", join(dir, "repo", "config", "host.env"));
		symlinkSync("../../outside", join(dir, "repo", "config", "up"));
		symlinkSync("missing", join(dir, "repo", "gone"));
		assert.deepEqual(linksOutside(join(dir, "repo")).sort(), ["config/host.env", "config/up", "gone"]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
