// Tests for compose.ts's parts that need no Docker: the environment Compose gets, its arguments, the kit's override
// file and the box that reads the compose file. compose.live.ts starts real systems.
import assert from "node:assert/strict";
import { test } from "node:test";
import { composeBase, composeEnv, configBoxArgs, kitOverride, parsePs, replicasOf, SERVER_LIMITS, serverCopies } from "./compose.ts";

test("Compose gets only a PATH and the kit's own Docker config folder", () => {
	const env = composeEnv("/tmp/kit-docker-config");
	assert.deepEqual(Object.keys(env).sort(), ["DOCKER_CONFIG", "PATH"]);
	assert.equal(env.DOCKER_CONFIG, "/tmp/kit-docker-config");
	assert.ok(!env.PATH.includes(process.env.HOME ?? "/home/"), "no folder of the user's on the PATH");
});

test("every call names the project, the checked file in place of the agent's, the kit's override, and no .env file", () => {
	assert.deepEqual(composeBase({ project: "trial-cc-9-ci", repo: "/runs/cc-9-ci", checked: "/tmp/k/compose.checked.json", override: "/tmp/k/kit.override.yaml" }), [
		"compose", "-p", "trial-cc-9-ci", "--project-directory", "/runs/cc-9-ci", "-f", "/tmp/k/compose.checked.json",
		"-f", "/tmp/k/kit.override.yaml", "--env-file", "/dev/null",
	]);
});

test("the override takes away every published port and sets the kit's limits on every service", () => {
	const yaml = kitOverride({ services: ["server", "proxy", "db"], serverEnv: {} });
	for (const service of ["server", "proxy", "db"]) {
		const block = yaml.split(`  "${service}":\n`)[1].split(/\n  "/)[0];
		assert.match(block, /^ {4}ports: !reset \[\]$/m, service);
		assert.match(block, /^ {4}deploy: !reset \{\}$/m, service);
		assert.match(block, /^ {4}security_opt: \["no-new-privileges:true"\]$/m, service);
		assert.match(block, /^ {4}pids_limit: 4096$/m, service);
		assert.match(block, /^ {4}cpus: \d+$/m, service);
		assert.match(block, /^ {4}mem_limit: "\d+g"$/m, service);
	}
	assert.match(yaml.split(`  "server":\n`)[1], new RegExp(`cpus: ${SERVER_LIMITS.cpus}\\n {4}mem_limit: "${SERVER_LIMITS.memory}"`));
	assert.ok(!yaml.includes("environment"), "no environment when the kit adds none");
});

test("the override gives the server the test settings and, when asked, a built image; values are quoted", () => {
	const yaml = kitOverride({ services: ["server", "db"], serverEnv: { TEST_MODE: "1", EMAIL_PROVIDER: "test", NOTE: 'a "b": c' }, image: "trial-cc-9-main-server" });
	const server = yaml.split(`  "server":\n`)[1].split(`  "db":\n`)[0];
	assert.match(server, /^ {4}image: "trial-cc-9-main-server"$/m);
	assert.match(server, /^ {4}environment:\n {6}"TEST_MODE": "1"\n {6}"EMAIL_PROVIDER": "test"\n {6}"NOTE": "a \\"b\\": c"$/m);
	assert.ok(!yaml.split(`  "db":\n`)[1].includes("environment"), "only the server gets the settings");
});

test("the override keeps a service's replicas and takes away the rest of its deploy", () => {
	const yaml = kitOverride({ services: ["server", "db"], serverEnv: {}, replicas: { server: 2 } });
	const server = yaml.split(`  "server":\n`)[1].split(`  "db":\n`)[0];
	assert.match(server, /^ {4}deploy: !override\n {6}replicas: 2$/m);
	assert.ok(!server.includes("deploy: !reset"), server);
	assert.match(yaml.split(`  "db":\n`)[1], /^ {4}deploy: !reset \{\}$/m);
});

test("a service built exactly like server gets the server's limits, test settings and image", () => {
	const yaml = kitOverride({ services: ["server", "server-2", "proxy"], copies: ["server", "server-2"], serverEnv: { TEST_MODE: "1" }, image: "trial-cc-10-main-server" });
	const block = (name: string) => yaml.split(`  "${name}":\n`)[1].split(/\n  "/)[0];
	for (const name of ["server", "server-2"]) {
		assert.match(block(name), /^ {4}image: "trial-cc-10-main-server"$/m, name);
		assert.match(block(name), /^ {4}environment:\n {6}"TEST_MODE": "1"$/m, name);
		assert.match(block(name), new RegExp(`cpus: ${SERVER_LIMITS.cpus}\\n {4}mem_limit: "${SERVER_LIMITS.memory}"`), name);
	}
	assert.ok(!block("proxy").includes("environment") && !block("proxy").includes("image"), "the proxy isn't a copy");
});

test("serverCopies names server and each service built exactly like it; replicasOf reads deploy.replicas", () => {
	const build = { context: "/runs/cc-10-score", target: "runtime" };
	const services = {
		server: { build, deploy: { replicas: 2, resources: {}, placement: {} } },
		"server-2": { build: { target: "runtime", context: "/runs/cc-10-score" } },
		worker: { build: { context: "/runs/cc-10-score", target: "worker" } },
		proxy: { image: "nginx:1.29", deploy: { replicas: "2" } },
		db: { image: "postgres:16" },
	};
	assert.deepEqual(serverCopies(services), ["server", "server-2"]);
	assert.deepEqual(serverCopies({ server: { image: "x" }, other: { image: "x" } }), ["server"]);
	assert.deepEqual(serverCopies({}), []);
	assert.deepEqual(replicasOf(services), { server: 2 });
});

test("the box that reads the compose file has no network, no capabilities, and only the repository", () => {
	const args = configBoxArgs({ repo: "/runs/cc-9-ci", project: "trial-cc-9-ci", uid: 1001, gid: 1001 });
	const mounts = args.flatMap((a, i) => (a === "-v" ? [args[i + 1]] : []));
	assert.deepEqual(mounts, ["/usr/libexec/docker/cli-plugins/docker-compose:/kit/docker-compose:ro", "/runs/cc-9-ci:/runs/cc-9-ci:ro"]);
	for (const flag of ["--network", "none", "--cap-drop", "ALL", "no-new-privileges", "--user", "1001:1001", "--no-normalize"])
		assert.ok(args.includes(flag), flag);
	assert.ok(!args.includes("--no-interpolate"), "the policy checks the file with its variables filled in");
	assert.deepEqual(args.slice(args.indexOf("--env-file"), args.indexOf("--env-file") + 2), ["--env-file", "/dev/null"]);
	assert.ok(!args.some((a) => a.startsWith("-e") && a !== "-e"), "no variable but HOME");
	assert.deepEqual(args.flatMap((a, i) => (a === "-e" ? [args[i + 1]] : [])), ["HOME=/tmp"]);
});

test("parsePs reads one object per line and one array", () => {
	const a = { Name: "p-server-1", Service: "server", State: "running" };
	const b = { Name: "p-server-2", Service: "server", State: "exited" };
	assert.deepEqual(parsePs(`${JSON.stringify(a)}\n${JSON.stringify(b)}\n`), [a, b]);
	assert.deepEqual(parsePs(JSON.stringify([a, b])), [a, b]);
	assert.deepEqual(parsePs("  \n"), []);
});
