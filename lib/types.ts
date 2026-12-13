// The kit's command runner's types, copied from ai-native's daily/types.ts when the kit moved to its own repository
// (task #179).
export interface ExecResult {
	code: number;
	stdout: string;
	stderr: string;
}

/** Runs a command without a shell. */
export type Exec = (
	cmd: string,
	args: string[],
	opts?: { cwd?: string; input?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number },
) => Promise<ExecResult>;
