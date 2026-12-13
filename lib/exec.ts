// Runs a command without a shell, so no file name or text can become a command (the never-splice rule).
// Input goes to stdin only when there is some; a command that exits without reading it is not an error.
import { spawn } from "node:child_process";
import type { Exec } from "./types.ts";

export const exec: Exec = (cmd, args, opts = {}) =>
	new Promise((resolve, reject) => {
		const child = spawn(cmd, args, {
			cwd: opts.cwd,
			env: opts.env ?? process.env,
			stdio: [opts.input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
			// With a time limit, the command gets a process group of its own, so that the whole group can be stopped: a
			// command such as pnpm passes no signal on to the script it runs, which keeps the output pipes open.
			detached: opts.timeoutMs !== undefined,
		});
		let stdout = "";
		let stderr = "";
		// A UTF-8 decoder on each pipe holds back the bytes of a character split between two reads until the rest arrives.
		child.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
			stdout += chunk;
		});
		child.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
			stderr += chunk;
		});
		// Past its time limit the command is stopped. A command stopped by a signal has no exit code, so it counts as failed.
		const stop = () => {
			try {
				if (child.pid) process.kill(-child.pid, "SIGTERM");
				else child.kill("SIGTERM");
			} catch {
				child.kill("SIGTERM");
			}
		};
		const timer = opts.timeoutMs === undefined ? null : setTimeout(stop, Math.max(1, opts.timeoutMs));
		child.on("error", (error) => {
			if (timer) clearTimeout(timer);
			reject(error);
		});
		child.on("close", (code) => {
			if (timer) clearTimeout(timer);
			resolve({ code: code ?? 1, stdout, stderr });
		});
		if (child.stdin) {
			// A command may exit before it reads its input; its pipe then closes under the write.
			child.stdin.on("error", (error: NodeJS.ErrnoException) => {
				if (error.code !== "EPIPE") reject(error);
			});
			child.stdin.end(opts.input);
		}
	});
