// Git on a repository the agent controls runs in a throwaway container, never on the host. The agent can write its
// repository's hooks and config, and its bare remote's, so git run there as the host's user could run the agent's code
// outside the sandbox. In the box, anything they run sees only the mounted paths, with no network.
import { lstatSync, realpathSync } from "node:fs";
import type { ExecResult } from "../lib/types.ts";
import { exec } from "../lib/exec.ts";

export const GIT_IMAGE = "alpine/git:2.56.1";

export type Mount = { path: string; readOnly?: boolean };

/** docker run arguments for one command in the box. Each path is mounted at the same place inside. */
export function boxArgs(mounts: Mount[], cwd: string, entrypoint: "git" | "sh", args: string[]): string[] {
	for (const m of [...mounts.map((x) => x.path), cwd]) {
		if (!m.startsWith("/") || m.includes(":") || m.includes(",")) throw new Error(`git box: bad path ${m}`);
	}
	const uid = process.getuid?.() ?? 1000;
	const gid = process.getgid?.() ?? 1000;
	return [
		"run", "--rm", "--network", "none", "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--pids-limit", "256",
		"--user", `${uid}:${gid}`, "-e", "HOME=/tmp", "-e", "GIT_CONFIG_NOSYSTEM=1",
		...mounts.flatMap((m) => ["-v", `${m.path}:${m.path}${m.readOnly ? ":ro" : ""}`]),
		"-w", cwd, "--entrypoint", entrypoint, GIT_IMAGE, ...args,
	];
}

/** Refuses a mount that isn't a real folder at exactly its own path. The agent can write the top of its run folder, so
 * it could swap its repository or remote for a link to Sam's home, and a bind mount follows links. The kit calls the
 * box only while the agent isn't running, so nothing can swap a path between this check and the mount. */
export function assertRealDirs(mounts: Mount[]): void {
	for (const { path } of mounts) {
		let real = "";
		try {
			real = lstatSync(path).isDirectory() ? realpathSync(path) : "";
		} catch {}
		if (real !== path) throw new Error(`git box: ${path} is not a real folder`);
	}
}

/** Runs git in the box. */
export async function boxedGit(mounts: Mount[], cwd: string, args: string[]): Promise<ExecResult> {
	assertRealDirs(mounts);
	return exec("docker", boxArgs(mounts, cwd, "git", args), { timeoutMs: 10 * 60_000 });
}

/** Runs a fixed shell script in the box. Values go in as positional arguments ($1, $2...), never into the script. */
export async function boxedSh(mounts: Mount[], cwd: string, script: string, values: string[] = []): Promise<ExecResult> {
	assertRealDirs(mounts);
	return exec("docker", boxArgs(mounts, cwd, "sh", ["-c", script, "sh", ...values]), { timeoutMs: 10 * 60_000 });
}
