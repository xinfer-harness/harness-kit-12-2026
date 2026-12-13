// pnpm trial:ac-image: builds the AgentCore sandbox's image on rag-dev for linux/arm64 and pushes it to the trial's ECR
// repository (task #166; design 2026-12-12, section 6; plan task 2). The tag is a hash of the Dockerfile, so the same
// file gives the same tag. It pushes as the kit's role, with a Docker config of its own that is removed afterwards, so
// no registry login stays on rag-dev. It writes the image's address to agentcore.json, where trial:run reads it.
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exec } from "../lib/exec.ts";
import type { AcSetup } from "./ac-setup.ts";
import { AC_SETUP_FILE } from "./harness-env.ts";

const CONTEXT = join(import.meta.dirname, "agentcore");
const DOCKERFILE = join(CONTEXT, "Dockerfile");

/** The first 12 hex characters of the Dockerfile's SHA-256. */
export function imageTag(dockerfile: string): string {
	return createHash("sha256").update(dockerfile).digest("hex").slice(0, 12);
}

/** Builds the image for linux/arm64 into the local Docker, and returns its name. */
export async function buildImage(name: string): Promise<string> {
	const r = await exec("docker", ["buildx", "build", "--platform", "linux/arm64", "--load", "-t", name, "-f", DOCKERFILE, CONTEXT], { timeoutMs: 30 * 60_000 });
	if (r.code !== 0) throw new Error(`docker buildx build failed: ${r.stderr.trim().slice(-800)}`);
	return name;
}

/** The kit role's temporary credentials, as environment variables for the AWS CLI. */
async function kitRoleEnv(setup: AcSetup): Promise<NodeJS.ProcessEnv> {
	const r = await exec("aws", ["sts", "assume-role", "--region", setup.region, "--role-arn", setup.kitRoleArn, "--role-session-name", "ac-image", "--output", "json"], { timeoutMs: 60_000 });
	if (r.code !== 0) throw new Error(`assuming the kit's role failed: ${r.stderr.trim().slice(-300)}`);
	const c = (JSON.parse(r.stdout) as { Credentials: { AccessKeyId: string; SecretAccessKey: string; SessionToken: string } }).Credentials;
	return { ...process.env, AWS_ACCESS_KEY_ID: c.AccessKeyId, AWS_SECRET_ACCESS_KEY: c.SecretAccessKey, AWS_SESSION_TOKEN: c.SessionToken };
}

async function main() {
	if (!existsSync(AC_SETUP_FILE)) throw new Error(`no AgentCore setup at ${AC_SETUP_FILE}: run pnpm trial:ac-setup first`);
	const setup = JSON.parse(readFileSync(AC_SETUP_FILE, "utf8")) as AcSetup;
	const image = `${setup.repositoryUri}:${imageTag(readFileSync(DOCKERFILE, "utf8"))}`;
	console.log(`building ${image}`);
	await buildImage(image);
	const env = await kitRoleEnv(setup);
	const password = await exec("aws", ["ecr", "get-login-password", "--region", setup.region], { env, timeoutMs: 60_000 });
	if (password.code !== 0) throw new Error(`ecr get-login-password failed: ${password.stderr.trim().slice(-300)}`);
	const config = mkdtempSync(join(tmpdir(), "ac-image-docker-"));
	try {
		const dockerEnv = { ...process.env, DOCKER_CONFIG: config };
		const registry = setup.repositoryUri.split("/")[0];
		const login = await exec("docker", ["login", "--username", "AWS", "--password-stdin", registry], { env: dockerEnv, input: password.stdout.trim(), timeoutMs: 60_000 });
		if (login.code !== 0) throw new Error(`docker login failed: ${login.stderr.trim().slice(-300)}`);
		const push = await exec("docker", ["push", image], { env: dockerEnv, timeoutMs: 30 * 60_000 });
		if (push.code !== 0) throw new Error(`docker push failed: ${push.stderr.trim().slice(-500)}`);
	} finally {
		rmSync(config, { recursive: true, force: true });
	}
	writeFileSync(AC_SETUP_FILE, `${JSON.stringify({ ...setup, imageUri: image }, null, 2)}\n`);
	console.log(`pushed ${image}, written to ${AC_SETUP_FILE}`);
}

if (process.argv[1] === import.meta.filename) await main();
