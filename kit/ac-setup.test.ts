import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fillPolicy, policies, roleArnFromAssumed, setupSteps } from "./ac-setup.ts";

const DIR = join(import.meta.dirname, "agentcore");
const ACCOUNT = "123456789012";
const FACTS = {
	accountId: ACCOUNT,
	instanceRoleArn: `arn:aws:iam::${ACCOUNT}:role/harness-host-role`,
	profile: "copy" as const,
	profileArn: `arn:aws:bedrock:us-east-2:${ACCOUNT}:application-inference-profile/abc123`,
	usualBedrockUsd: null,
	email: "alerts@example.com",
};

type Statement = { Sid?: string; Effect: string; Action: string | string[]; Resource: string | string[]; Principal?: unknown; Condition?: unknown };
const statements = (json: string): Statement[] => (JSON.parse(json) as { Statement: Statement[] }).Statement;
const list = (v: string | string[]) => [v].flat();

test("the sandbox policy keeps only what the run uses", () => {
	const s = statements(policies(FACTS).sandboxPolicy);
	const actions = s.flatMap((x) => list(x.Action));
	assert.ok(!actions.includes("logs:PutResourcePolicy"));
	assert.ok(!actions.includes("logs:DescribeLogGroups"));
	assert.ok(!actions.some((a) => a.includes("Browser") || a.includes("CodeInterpreter") || a.includes("Gateway")));
	// "*" only where AWS allows nothing narrower: X-Ray, metrics in AgentCore's namespace, and the ECR tokens.
	// A bearer token only for ECR Public, which the harness's managed image comes from.
	for (const x of s)
		if (list(x.Resource).includes("*"))
			for (const a of list(x.Action)) {
				if (a === "sts:GetServiceBearerToken") assert.deepEqual(x.Condition, { StringEquals: { "sts:AWSServiceName": "ecr-public.amazonaws.com" } }, JSON.stringify(x));
				else assert.match(a, /^(xray:|cloudwatch:PutMetricData$|ecr:GetAuthorizationToken$|ecr-public:GetAuthorizationToken$)/, JSON.stringify(x));
			}
	const text = JSON.stringify(s);
	assert.ok(text.includes(FACTS.profileArn));
	// Ergo 1.0 only (Sam, 2026-12-12 10:52 UTC): no us. route, which may share a quota with production, and no Opus.
	assert.doesNotMatch(text, /inference-profile\/us\./);
	assert.doesNotMatch(text, /anthropic|opus/i);
	assert.match(text, /foundation-model\/amazon\.ergo-1\.0"/);
	assert.doesNotMatch(text, /foundation-model\/\*/);
});

test("the sandbox may call the model only through the trial's routes", () => {
	const model = statements(policies(FACTS).sandboxPolicy).filter((x) => list(x.Action).some((a) => a.startsWith("bedrock:Invoke")));
	const direct = model.filter((x) => list(x.Resource).some((r) => r.includes("foundation-model")));
	assert.ok(direct.length > 0);
	for (const x of direct) assert.match(JSON.stringify(x.Condition), /bedrock:InferenceProfileArn/);
});

test("the kit role may pass only the sandbox role and touch only the trial's AgentCore resources", () => {
	const { kitPolicy } = policies(FACTS);
	const s = statements(kitPolicy);
	const pass = s.filter((x) => list(x.Action).includes("iam:PassRole"));
	assert.equal(pass.length, 1);
	assert.deepEqual(list(pass[0].Resource), [`arn:aws:iam::${ACCOUNT}:role/harness-trial-agentcore-sandbox`]);
	// AWS gives a harness an id of its own, so a name can't scope it: the trial's harnesses are the ones tagged
	// purpose=harness-trial. CreateHarness, CreateAgentRuntime and CreateMemory have no resource to name, so they are on
	// "*"; a harness is made only with the tag, and a runtime only with the sandbox role, the one role the kit may pass.
	const TAG = { StringEquals: { "aws:RequestTag/purpose": "harness-trial" } };
	const ON_TAG = { StringEquals: { "aws:ResourceTag/purpose": "harness-trial" } };
	for (const x of s.filter((x) => list(x.Action).some((a) => a.startsWith("bedrock-agentcore:")))) {
		for (const r of list(x.Resource)) {
			if (r === "*") {
				const actions = list(x.Action).sort();
				if (actions.includes("bedrock-agentcore:CreateHarness")) {
					assert.deepEqual(actions, ["bedrock-agentcore:CreateHarness"], JSON.stringify(x));
					assert.deepEqual(x.Condition, TAG);
				} else assert.ok(actions.every((a) => ["bedrock-agentcore:CreateAgentRuntime", "bedrock-agentcore:CreateMemory", "bedrock-agentcore:ListHarnesses"].includes(a)), JSON.stringify(x));
			} else if (r.endsWith(":harness/?")) {
				// Tag-on-create: AWS checks TagResource on the literal harness/* while the harness has no id yet. IAM's ?
				// matches that one character and no harness's id, so the kit can't tag an existing harness into the trial.
				assert.equal(r, `arn:aws:bedrock-agentcore:us-east-2:${ACCOUNT}:harness/?`);
				assert.deepEqual(list(x.Action), ["bedrock-agentcore:TagResource"]);
				assert.deepEqual(x.Condition, { ...TAG, "ForAllValues:StringEquals": { "aws:TagKeys": ["purpose"] } });
			} else if (r.includes(":harness/")) {
				// Only harnesses that already carry the tag. No TagResource here: with it the kit could tag any harness
				// into the trial and then control it (security review, 2026-12-12). The tag goes on at CreateHarness.
				assert.equal(r, `arn:aws:bedrock-agentcore:us-east-2:${ACCOUNT}:harness/*`);
				assert.deepEqual(x.Condition, ON_TAG, JSON.stringify(x));
				assert.ok(!list(x.Action).some((a) => /TagResource$/.test(a)), JSON.stringify(x));
			} else assert.match(r, new RegExp(`^arn:aws:bedrock-agentcore:us-east-2:${ACCOUNT}:(runtime/harness_harness_trial_\\*|runtime/\\?|memory/harness_trial_\\*|memory/\\?|workload-identity-directory/default|workload-identity-directory/default/workload-identity/harness_harness_trial_\\*)$`));
		}
	}
	const harnessActions = s.filter((x) => list(x.Resource).some((r) => r.includes(":harness/")) && x.Condition && JSON.stringify(x.Condition).includes("ResourceTag")).flatMap((x) => list(x.Action));
	for (const a of ["GetHarness", "UpdateHarness", "DeleteHarness", "InvokeHarness", "InvokeAgentRuntime", "InvokeAgentRuntimeCommand", "StopRuntimeSession"]) assert.ok(harnessActions.includes(`bedrock-agentcore:${a}`), a);
	// A harness named harness_trial_x makes the runtime harness_harness_trial_x-<suffix> and the memory
	// harness_trial_x-<suffix> (probe, 2026-12-12), so the kit reaches no other runtime or memory.
	// What CreateHarness and DeleteHarness call on the caller's behalf: the runtime's endpoint and its workload identity.
	const all = s.flatMap((x) => list(x.Action));
	for (const a of ["CreateAgentRuntimeEndpoint", "DeleteAgentRuntimeEndpoint", "CreateWorkloadIdentity", "DeleteWorkloadIdentity"]) assert.ok(all.includes(`bedrock-agentcore:${a}`), a);
	assert.ok(!all.some((a) => /GetWorkloadAccessToken|GetResourceApiKey|GetResourceOauth2Token/.test(a)), "no tokens for the kit");
	assert.ok(!all.includes("bedrock-agentcore:UpdateWorkloadIdentity"));
	// A harness's runtime gets the workload identity harness_<harness name>-<suffix> (probe, 2026-12-12), tagged as it is made.
	const identities = s.filter((x) => list(x.Resource).some((r) => r.includes(":workload-identity-directory/")));
	assert.ok(identities.some((x) => list(x.Action).includes("bedrock-agentcore:TagResource") && list(x.Resource).every((r) => r.endsWith("/workload-identity/harness_harness_trial_*"))));
	// AWS checks the create's tagging on the directory too (probe, 2026-12-12); no permission rests on the directory's tags.
	assert.ok(identities.some((x) => list(x.Action).includes("bedrock-agentcore:TagResource") && list(x.Resource).some((r) => r.endsWith(":workload-identity-directory/default"))));
	// IAM: pass the sandbox role, and make AgentCore's runtime-identity service-linked role, which AgentCore makes once
	// per account with a new runtime. The statement is AWS's own (AgentCore developer guide, service-linked roles).
	assert.ok(!s.some((x) => list(x.Action).some((a) => a.startsWith("iam:") && a !== "iam:PassRole" && a !== "iam:CreateServiceLinkedRole")));
	const linked = s.filter((x) => list(x.Action).includes("iam:CreateServiceLinkedRole"));
	assert.equal(linked.length, 1);
	assert.deepEqual(list(linked[0].Action), ["iam:CreateServiceLinkedRole"]);
	assert.deepEqual(list(linked[0].Resource), [`arn:aws:iam::${ACCOUNT}:role/aws-service-role/runtime-identity.bedrock-agentcore.amazonaws.com/AWSServiceRoleForBedrockAgentCoreRuntimeIdentity`]);
	assert.deepEqual(linked[0].Condition, { StringEquals: { "iam:AWSServiceName": "runtime-identity.bedrock-agentcore.amazonaws.com" } });
});

test("the trust policies name one principal each", () => {
	const { sandboxTrust, kitTrust } = policies(FACTS);
	const sandbox = statements(sandboxTrust);
	assert.equal(sandbox.length, 1);
	assert.deepEqual(sandbox[0].Principal, { Service: "bedrock-agentcore.amazonaws.com" });
	assert.match(JSON.stringify(sandbox[0].Condition), new RegExp(`"aws:SourceAccount":"${ACCOUNT}"`));
	const kit = statements(kitTrust);
	assert.equal(kit.length, 1);
	assert.deepEqual(kit[0].Principal, { AWS: FACTS.instanceRoleArn });
});

test("fillPolicy refuses a placeholder left unfilled", () => {
	assert.throws(() => fillPolicy("<accountId>", {}), /accountId/);
	assert.equal(fillPolicy('"<a>:<b>"', { a: "x", b: "y" }), '"x:y"');
});

test("the policy files hold no account number", () => {
	for (const f of ["sandbox-trust.json", "sandbox-policy.json", "kit-trust.json", "kit-policy.json"]) assert.doesNotMatch(readFileSync(join(DIR, f), "utf8"), /\d{12}/, f);
});

test("setupSteps tags every resource it creates and copies the global route", () => {
	const steps = setupSteps(FACTS);
	const profile = steps.find((s) => s.args.includes("create-inference-profile"));
	assert.ok(profile);
	assert.ok(profile.args.join(" ").includes("copyFrom=arn:aws:bedrock:us-east-2:123456789012:inference-profile/global.amazon.ergo-1.0"));
	const creates = steps.filter((s) => s.args.some((a) => /^create-(inference-profile|repository|role|budget)$/.test(a)));
	assert.equal(creates.length, 5);
	for (const s of creates.filter((s) => !s.args.includes("create-budget"))) assert.match(s.args.join(" "), /[Kk]ey=purpose,[Vv]alue=harness-trial/, s.title);
	for (const s of steps) assert.ok(s.args.includes("--region") || s.args[0] === "iam" || s.args[0] === "budgets", s.title);
});

test("the budget watches the tag at $200 a month and emails the given address", () => {
	const budget = setupSteps(FACTS).find((s) => s.args.includes("create-budget"));
	assert.ok(budget);
	const text = budget.args.join(" ");
	assert.match(text, /"Amount":"200"/);
	assert.match(text, /user:purpose\$harness-trial/);
	assert.match(text, /alerts@example\.com/);
	for (const pct of [50, 80, 100]) assert.match(text, new RegExp(`"Threshold":${pct}\\b`));
});

test("the fallback watches the account's Bedrock bill at its usual level plus $200", () => {
	const steps = setupSteps({ ...FACTS, profile: "fallback", profileArn: null, usualBedrockUsd: 37.5 });
	assert.ok(!steps.some((s) => s.args.includes("create-inference-profile")));
	const text = steps.find((s) => s.args.includes("create-budget"))?.args.join(" ") ?? "";
	assert.match(text, /"Amount":"237.5"/);
	assert.match(text, /"Service":\["Amazon Bedrock"\]/);
	assert.match(policies({ ...FACTS, profile: "fallback", profileArn: null }).sandboxPolicy, /inference-profile\/global\.amazon\.ergo-1\.0"/);
});

test("the fallback needs the usual Bedrock bill", () => {
	assert.throws(() => setupSteps({ ...FACTS, profile: "fallback", profileArn: null, usualBedrockUsd: null }), /usual/);
});

test("the instance role's ARN comes from its session's ARN", () => {
	assert.equal(roleArnFromAssumed(`arn:aws:sts::${ACCOUNT}:assumed-role/harness-host-role/i-0123456789abcdef0`), `arn:aws:iam::${ACCOUNT}:role/harness-host-role`);
	assert.throws(() => roleArnFromAssumed(`arn:aws:iam::${ACCOUNT}:user/someone`), /assumed-role/);
});

test("the kit role may tag a harness only while making it", () => {
	const s = statements(policies(FACTS).kitPolicy);
	const tagging = s.filter((x) => list(x.Action).includes("bedrock-agentcore:TagResource") && list(x.Resource).some((r) => r.includes(":harness/")));
	assert.equal(tagging.length, 1);
	assert.deepEqual(list(tagging[0].Resource), [`arn:aws:bedrock-agentcore:us-east-2:${ACCOUNT}:harness/?`]);
});

test("the sandbox reaches only the trial's memory and log groups: the agent can read its keys", () => {
	// The probe of 2026-12-12 found the role's keys readable at the metadata service (Sam: record it and run anyway).
	const s = statements(policies(FACTS).sandboxPolicy);
	for (const x of s) {
		for (const r of list(x.Resource)) {
			if (r.includes(":memory/")) assert.equal(r, `arn:aws:bedrock-agentcore:us-east-2:${ACCOUNT}:memory/harness_trial_*`);
			if (r.includes(":log-group:")) assert.match(r, /:log-group:\/aws\/bedrock-agentcore\/runtimes\/harness_harness_trial_\*(:log-stream:\*)?$/);
		}
	}
});

test("the runtime and memory statement matches the literal runtime/* and memory/* that CreateHarness checks, and no real one besides the trial's", () => {
	// 2026-12-12: ac-1's CreateHarness was refused CreateAgentRuntimeEndpoint "on resource ...:runtime/*". AWS checks the
	// runtime it is about to make against a literal *, as it does TagResource against harness/*. IAM's ? matches that one
	// character, and no real runtime or memory id, which are names with a suffix.
	const s = statements(policies(FACTS).kitPolicy).find((x) => list(x.Action).includes("bedrock-agentcore:CreateAgentRuntimeEndpoint"));
	assert.ok(s, "a statement allows the runtime's endpoint");
	const resources = list(s.Resource).map((r) => r.replace(`arn:aws:bedrock-agentcore:us-east-2:${ACCOUNT}:`, ""));
	assert.deepEqual(resources.sort(), ["memory/?", "memory/harness_trial_*", "runtime/?", "runtime/harness_harness_trial_*"]);
});
