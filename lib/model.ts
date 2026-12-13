// One call to a Claude model, copied from ai-native's eval/reference/model.ts and daily/agent.ts when the kit moved to
// its own repository (task #179): no tools, no settings, a JSON-schema reply. It uses the same login as
// the daily update's judge calls (claudeEnv), and never reads a file itself: everything it needs is in the prompt.
import { query } from "@anthropic-ai/claude-agent-sdk";
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** The daily update's token file, which ai-native's calls use too. Without it, the machine's own Claude login is used. */
export const TOKEN_FILE = join(homedir(), ".config", "ai-native-daily", "claude-token");

/**
 * The environment for the Claude process: process.env without ANTHROPIC_API_KEY or ANTHROPIC_AUTH_TOKEN (either
 * would win over Sam's plan), plus CLAUDE_CODE_OAUTH_TOKEN from the token file when it exists. Without the file,
 * the process uses the machine's own Claude login. A token file that others can read is refused.
 */
export function claudeEnv(tokenFile: string = TOKEN_FILE, base: Record<string, string | undefined> = process.env): Record<string, string | undefined> {
	const env: Record<string, string | undefined> = { ...base };
	for (const name of Object.keys(env)) {
		if (/KEY|SECRET|TOKEN|PASSWORD|CREDENTIAL/i.test(name)) delete env[name];
	}
	if (!existsSync(tokenFile)) return env;
	if ((statSync(tokenFile).mode & 0o077) !== 0) {
		throw new Error(`${tokenFile} must be readable only by its owner (chmod 0600)`);
	}
	env.CLAUDE_CODE_OAUTH_TOKEN = readFileSync(tokenFile, "utf8").trim();
	return env;
}


export type Effort = "low" | "medium" | "high" | "xhigh" | "max";

export async function callModel<T>(call: {
	model: string;
	effort: Effort;
	system: string;
	prompt: string;
	schema: Record<string, unknown>;
	timeoutMs: number;
}): Promise<T> {
	const abortController = new AbortController();
	const timer = setTimeout(() => abortController.abort(), call.timeoutMs);
	try {
		let result: { type: string; subtype?: string; structured_output?: unknown } | undefined;
		for await (const message of query({
			prompt: call.prompt,
			options: {
				model: call.model,
				effort: call.effort,
				systemPrompt: call.system,
				tools: [],
				settingSources: [],
				mcpServers: {},
				permissionMode: "default",
				maxTurns: 3,
				outputFormat: { type: "json_schema", schema: call.schema },
				abortController,
				env: claudeEnv(),
			},
		})) {
			if (message.type === "result") result = message as typeof result;
		}
		if (!result || result.subtype !== "success" || result.structured_output === undefined) {
			throw new Error(`${call.model}: no structured reply (${result?.subtype ?? "no result"})`);
		}
		return result.structured_output as T;
	} finally {
		clearTimeout(timer);
	}
}
