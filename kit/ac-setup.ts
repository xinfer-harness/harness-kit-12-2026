// pnpm trial:ac-setup: the one-time AWS setup for the AgentCore run (task #166; design 2026-12-12, section 5; plan task 1).
// In XInfer's production account it makes the trial's model route, the image repository, the sandbox's role, the kit's
// role and a budget alert, each tagged purpose=harness-trial, and writes their names to agentcore.json in the trial's
// config folder. It runs as rag-dev's instance role, and only on Sam's word: it changes IAM in the production account.
//
//   pnpm trial:ac-setup --plan [--email <address>] [--fallback]   prints every step and policy; only reads
//   pnpm trial:ac-setup --email <address> [--fallback]            runs the steps
//
// The route is an application inference profile copied from Bedrock's global route for Amazon Ergo 1.0, ac-1's model since
// Sam's switch from Opus 5.5 (2026-12-12 10:52 UTC), so its calls carry the tag and count against Ergo's global quota,
// which production doesn't use. If AWS refuses the copy, or
// --fallback is given, the harness calls the global route itself and the budget watches the account's whole Amazon
// Bedrock bill at its usual level plus $200. A step whose resource exists is skipped; the role policies are always put
// again, so a rerun brings them to the files in agentcore/.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { exec } from "../lib/exec.ts";
import { AC_SETUP_FILE } from "./harness-env.ts";

export const REGION = "us-east-2";
export const GLOBAL_ROUTE = "global.amazon.ergo-1.0";
export const MODEL_NAME = "amazon.ergo-1.0";
export const PROFILE_NAME = "harness-trial-ergo-1-0";
export const REPOSITORY = "harness-trial/agentcore-sandbox";
export const SANDBOX_ROLE = "harness-trial-agentcore-sandbox";
export const KIT_ROLE = "harness-trial-agentcore-kit";
export const BUDGET_NAME = "harness-trial-agentcore";
export const MONTHLY_USD = 200;
const POLICY_NAME = "harness-trial";
const DIR = join(import.meta.dirname, "agentcore");

/** What the kit reads from agentcore.json. modelId is what the harness calls: the profile's ARN, or the global route. */
export type AcSetup = {
	region: typeof REGION;
	accountId: string;
	profileArn: string | null;
	modelId: string;
	sandboxRoleArn: string;
	kitRoleArn: string;
	repositoryUri: string;
	imageUri: string | null;
	budget: "tag" | "bedrock";
};

export type SetupFacts = {
	accountId: string;
	instanceRoleArn: string;
	profile: "copy" | "fallback";
	/** The profile's ARN once it is made; null before, and in the fallback. */
	profileArn: string | null;
	/** The account's usual monthly Amazon Bedrock bill, which the fallback's budget starts from. */
	usualBedrockUsd: number | null;
	email: string;
};

export type Step = { title: string; args: string[] };

/** Fills the <name> placeholders of a policy file; an error names every one left unfilled. */
export function fillPolicy(template: string, values: Record<string, string>): string {
	const missing = new Set<string>();
	const filled = template.replace(/<([A-Za-z]+)>/g, (whole, name: string) => {
		if (values[name] === undefined) missing.add(name);
		return values[name] ?? whole;
	});
	if (missing.size > 0) throw new Error(`policy placeholders left unfilled: ${[...missing].join(", ")}`);
	return filled;
}

/** The role behind an assumed-role session ARN, as sts get-caller-identity gives it on rag-dev. */
export function roleArnFromAssumed(arn: string): string {
	const m = /^arn:aws:sts::(\d{12}):assumed-role\/([\w+=,.@-]+)\/[^/]+$/.exec(arn);
	if (!m) throw new Error(`not an assumed-role session ARN: ${arn}`);
	return `arn:aws:iam::${m[1]}:role/${m[2]}`;
}

export const globalRouteArn = (accountId: string) => `arn:aws:bedrock:${REGION}:${accountId}:inference-profile/${GLOBAL_ROUTE}`;
const roleArn = (accountId: string, name: string) => `arn:aws:iam::${accountId}:role/${name}`;
export const repositoryUri = (accountId: string) => `${accountId}.dkr.ecr.${REGION}.amazonaws.com/${REPOSITORY}`;

/** The two roles' trust and permission policies, filled. The sandbox may call the model only through the run's route. */
export function policies(f: Pick<SetupFacts, "accountId" | "instanceRoleArn" | "profile" | "profileArn">) {
	if (f.profile === "copy" && !f.profileArn) throw new Error("the copied route's ARN is needed for the sandbox's policy");
	const values = {
		region: REGION,
		accountId: f.accountId,
		instanceRoleArn: f.instanceRoleArn,
		routeArn: f.profile === "copy" ? (f.profileArn as string) : globalRouteArn(f.accountId),
		modelName: MODEL_NAME,
		repositoryName: REPOSITORY,
	};
	const read = (file: string) => JSON.stringify(JSON.parse(fillPolicy(readFileSync(join(DIR, file), "utf8"), values)));
	return { sandboxTrust: read("sandbox-trust.json"), sandboxPolicy: read("sandbox-policy.json"), kitTrust: read("kit-trust.json"), kitPolicy: read("kit-policy.json") };
}

function budgetArgs(f: SetupFacts): string[] {
	const tag = f.profile === "copy";
	if (!tag && f.usualBedrockUsd === null) throw new Error("the fallback's budget needs the account's usual monthly Bedrock bill");
	const amount = tag ? MONTHLY_USD : Math.round(((f.usualBedrockUsd as number) + MONTHLY_USD) * 100) / 100;
	const budget = {
		BudgetName: BUDGET_NAME,
		BudgetLimit: { Amount: String(amount), Unit: "USD" },
		TimeUnit: "MONTHLY",
		BudgetType: "COST",
		CostFilters: tag ? { TagKeyValue: ["user:purpose$harness-trial"] } : { Service: ["Amazon Bedrock"] },
	};
	const notifications = [50, 80, 100].map((Threshold) => ({
		Notification: { NotificationType: "ACTUAL", ComparisonOperator: "GREATER_THAN", Threshold, ThresholdType: "PERCENTAGE" },
		Subscribers: [{ SubscriptionType: "EMAIL", Address: f.email }],
	}));
	return ["budgets", "create-budget", "--account-id", f.accountId, "--budget", JSON.stringify(budget), "--notifications-with-subscribers", JSON.stringify(notifications)];
}

/** Every AWS CLI call of the setup, in order. */
export function setupSteps(f: SetupFacts): Step[] {
	const copy = f.profile === "copy";
	const p = policies({ ...f, profileArn: copy ? (f.profileArn ?? "arn:aws:bedrock:us-east-2:0:application-inference-profile/made-by-the-first-step") : null });
	const tags = ["--tags", "Key=purpose,Value=harness-trial"];
	const steps: Step[] = [];
	if (copy)
		steps.push({
			title: `the route ${PROFILE_NAME}, copied from ${GLOBAL_ROUTE}`,
			args: ["bedrock", "create-inference-profile", "--region", REGION, "--inference-profile-name", PROFILE_NAME, "--model-source", `copyFrom=${globalRouteArn(f.accountId)}`, "--tags", "key=purpose,value=harness-trial"],
		});
	steps.push(
		{ title: `the image repository ${REPOSITORY}`, args: ["ecr", "create-repository", "--region", REGION, "--repository-name", REPOSITORY, ...tags] },
		{ title: `the sandbox's role ${SANDBOX_ROLE}`, args: ["iam", "create-role", "--role-name", SANDBOX_ROLE, "--assume-role-policy-document", p.sandboxTrust, ...tags] },
		{ title: `the sandbox role's policy`, args: ["iam", "put-role-policy", "--role-name", SANDBOX_ROLE, "--policy-name", POLICY_NAME, "--policy-document", p.sandboxPolicy] },
		{ title: `the kit's role ${KIT_ROLE}`, args: ["iam", "create-role", "--role-name", KIT_ROLE, "--assume-role-policy-document", p.kitTrust, "--max-session-duration", "43200", ...tags] },
		{ title: `the kit role's policy`, args: ["iam", "put-role-policy", "--role-name", KIT_ROLE, "--policy-name", POLICY_NAME, "--policy-document", p.kitPolicy] },
	);
	if (copy) steps.push({ title: "the tag purpose as a cost allocation tag", args: ["ce", "update-cost-allocation-tags-status", "--region", "us-east-1", "--cost-allocation-tags-status", "TagKey=purpose,Status=Active"] });
	steps.push({ title: `the budget alert ${BUDGET_NAME}`, args: budgetArgs(f) });
	return steps;
}

// ---- running it ----

async function aws(args: string[]): Promise<{ ok: boolean; out: string; err: string }> {
	const r = await exec("aws", [...args, "--output", "json"], { timeoutMs: 120_000 });
	return { ok: r.code === 0, out: r.stdout, err: r.stderr.trim() };
}

async function must(args: string[]): Promise<string> {
	const r = await aws(args);
	if (!r.ok) throw new Error(`aws ${args.slice(0, 2).join(" ")} failed: ${r.err.slice(-400)}`);
	return r.out;
}

/** What already exists, so a rerun skips it. */
async function existing(accountId: string) {
	const profiles = JSON.parse(await must(["bedrock", "list-inference-profiles", "--region", REGION, "--type-equals", "APPLICATION"])) as { inferenceProfileSummaries: { inferenceProfileName: string; inferenceProfileArn: string }[] };
	const profileArn = profiles.inferenceProfileSummaries.find((p) => p.inferenceProfileName === PROFILE_NAME)?.inferenceProfileArn ?? null;
	const repository = (await aws(["ecr", "describe-repositories", "--region", REGION, "--repository-names", REPOSITORY])).ok;
	const sandboxRole = (await aws(["iam", "get-role", "--role-name", SANDBOX_ROLE])).ok;
	const kitRole = (await aws(["iam", "get-role", "--role-name", KIT_ROLE])).ok;
	const budget = (await aws(["budgets", "describe-budget", "--account-id", accountId, "--budget-name", BUDGET_NAME])).ok;
	return { profileArn, repository, sandboxRole, kitRole, budget };
}

/** The average of the last three full months' Amazon Bedrock bill, in dollars. */
async function usualBedrockUsd(now = new Date()): Promise<number> {
	const month = (back: number) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - back, 1)).toISOString().slice(0, 10);
	const out = JSON.parse(
		await must(["ce", "get-cost-and-usage", "--region", "us-east-1", "--time-period", `Start=${month(3)},End=${month(0)}`, "--granularity", "MONTHLY", "--metrics", "UnblendedCost", "--filter", JSON.stringify({ Dimensions: { Key: "SERVICE", Values: ["Amazon Bedrock"] } })]),
	) as { ResultsByTime: { Total: { UnblendedCost: { Amount: string } } }[] };
	const amounts = out.ResultsByTime.map((r) => Number(r.Total.UnblendedCost.Amount));
	return Math.round((amounts.reduce((a, b) => a + b, 0) / Math.max(1, amounts.length)) * 100) / 100;
}

function parseArgs(argv: string[]) {
	const plan = argv.includes("--plan");
	const fallback = argv.includes("--fallback");
	const at = argv.indexOf("--email");
	const email = at >= 0 ? argv[at + 1] : undefined;
	const known = new Set(["--plan", "--fallback", "--email", email]);
	const unknown = argv.filter((a) => !known.has(a));
	if (unknown.length > 0) throw new Error(`unknown arguments: ${unknown.join(" ")}`);
	if (at >= 0 && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email ?? "")) throw new Error("--email needs an address");
	if (!plan && !email) throw new Error("usage: pnpm trial:ac-setup --plan [--email <address>] [--fallback] | --email <address> [--fallback]");
	return { plan, fallback, email };
}

const display = (step: Step) =>
	step.args.map((a) => (a.startsWith("{") || a.startsWith("[") ? `\n${JSON.stringify(JSON.parse(a), null, 2)}\n` : a)).join(" ");

async function main() {
	const { plan, fallback, email } = parseArgs(process.argv.slice(2));
	const caller = JSON.parse(await must(["sts", "get-caller-identity", "--region", REGION])) as { Account: string; Arn: string };
	const accountId = caller.Account;
	const instanceRoleArn = roleArnFromAssumed(caller.Arn);
	const have = await existing(accountId);
	let facts: SetupFacts = {
		accountId,
		instanceRoleArn,
		profile: fallback ? "fallback" : "copy",
		profileArn: fallback ? null : have.profileArn,
		usualBedrockUsd: fallback ? await usualBedrockUsd() : null,
		email: email ?? "(the address given with --email)",
	};
	const exists = (s: Step) =>
		(s.args[1] === "create-inference-profile" && have.profileArn !== null) ||
		(s.args[1] === "create-repository" && have.repository) ||
		(s.args[1] === "create-role" && s.args.includes(SANDBOX_ROLE) && have.sandboxRole) ||
		(s.args[1] === "create-role" && s.args.includes(KIT_ROLE) && have.kitRole) ||
		(s.args[1] === "create-budget" && have.budget);
	console.log(`account ${accountId}, as ${instanceRoleArn}, region ${REGION}`);
	if (plan) {
		setupSteps(facts).forEach((s, n) => console.log(`\n${n + 1}. ${s.title}${exists(s) ? " (exists: skipped)" : ""}\naws ${display(s)}`));
		console.log("\n--plan made nothing.");
		return;
	}
	let made = false;
	if (facts.profile === "copy" && !facts.profileArn) {
		const r = await aws(setupSteps(facts)[0].args);
		if (r.ok) {
			facts.profileArn = (JSON.parse(r.out) as { inferenceProfileArn: string }).inferenceProfileArn;
			have.profileArn = facts.profileArn;
			made = true;
			console.log(`made: ${setupSteps(facts)[0].title}`);
		} else {
			console.log(`AWS refused the copied route (${r.err.slice(-300)}): the harness calls ${GLOBAL_ROUTE} itself, and the budget watches the Bedrock bill`);
			facts = { ...facts, profile: "fallback", profileArn: null, usualBedrockUsd: await usualBedrockUsd() };
		}
	}
	for (const step of setupSteps(facts)) {
		if (exists(step)) {
			if (step.args[1] !== "create-inference-profile" || !made) console.log(`exists: ${step.title}`);
			continue;
		}
		const r = await aws(step.args);
		if (r.ok) console.log(`made: ${step.title}`);
		else if (step.args[0] === "ce") console.log(`AWS didn't turn on the tag yet (${r.err.slice(-200)}). Sam: in the Billing console, Cost allocation tags, activate "purpose" once it is listed.`);
		else throw new Error(`${step.title}: ${r.err.slice(-400)}`);
	}
	const kept = existsSync(AC_SETUP_FILE) ? (JSON.parse(readFileSync(AC_SETUP_FILE, "utf8")) as Partial<AcSetup>) : {};
	const setup: AcSetup = {
		region: REGION,
		accountId,
		profileArn: facts.profileArn,
		modelId: facts.profileArn ?? GLOBAL_ROUTE,
		sandboxRoleArn: roleArn(accountId, SANDBOX_ROLE),
		kitRoleArn: roleArn(accountId, KIT_ROLE),
		repositoryUri: repositoryUri(accountId),
		imageUri: kept.imageUri ?? null,
		budget: facts.profile === "copy" ? "tag" : "bedrock",
	};
	mkdirSync(dirname(AC_SETUP_FILE), { recursive: true });
	writeFileSync(AC_SETUP_FILE, `${JSON.stringify(setup, null, 2)}\n`);
	console.log(`written: ${AC_SETUP_FILE}`);
}

if (process.argv[1] === import.meta.filename) await main();
