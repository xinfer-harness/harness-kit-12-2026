// Tests for group.ts: the kit's groups, the request for room voice after group 2, and group 3 after the request.
import assert from "node:assert/strict";
import { test } from "node:test";
import { fileStem, groupOrder, hasAccounts, parseGroup, previousGroup, resultStem, usesCompose } from "./group.ts";
import { LIMITS } from "./run-folder.ts";

test("parseGroup takes 1, 2, request and 3, and nothing else", () => {
	assert.deepEqual(["1", "2", "request", "3"].map(parseGroup), [1, 2, "request", 3]);
	for (const bad of ["4", "0", "Request", "", undefined, "group-2", "group-3"]) assert.equal(parseGroup(bad), null, String(bad));
});

test("file names keep the old names for groups 1 and 2", () => {
	assert.deepEqual([1, 2, "request"].map((g) => fileStem(g as 1 | 2 | "request")), ["group-1", "group-2", "request"]);
	assert.deepEqual([1, 2, "request"].map((g) => resultStem(g as 1 | 2 | "request")), ["group1", "group2", "request"]);
	assert.deepEqual([fileStem(3), resultStem(3)], ["group-3", "group3"]);
});

test("group 3 comes after the request, continues it, has accounts, and alone of the roadmap's groups uses Docker Compose", () => {
	assert.ok(groupOrder("request") < groupOrder(3));
	assert.equal(previousGroup(3), "request");
	assert.equal(hasAccounts(3), true);
	assert.deepEqual([usesCompose(1), usesCompose(2), usesCompose("request"), usesCompose(3)], [false, false, false, true]);
});

test("group 3's limits are 8 hours, $160 and 3 restarts", () => {
	assert.deepEqual(LIMITS[3], { hours: 8, usd: 160, restarts: 3 });
});

test("the request has accounts, comes after group 2, and continues it", () => {
	assert.deepEqual([hasAccounts(1), hasAccounts(2), hasAccounts("request")], [false, true, true]);
	assert.ok(groupOrder(1) < groupOrder(2) && groupOrder(2) < groupOrder("request"));
	assert.deepEqual([previousGroup(1), previousGroup(2), previousGroup("request")], [null, 1, 2]);
});

test("a change is a stage of its own: after group 3, continuing a group 3 build, with accounts and Docker Compose", () => {
	assert.equal(parseGroup("change"), "change");
	assert.deepEqual([fileStem("change"), resultStem("change")], ["change", "change"]);
	assert.ok(groupOrder(3) < groupOrder("change"));
	assert.equal(previousGroup("change"), 3);
	assert.deepEqual([hasAccounts("change"), usesCompose("change")], [true, true]);
});

test("a change's limits are the request's: 3 hours, $60 and 3 restarts", () => {
	assert.deepEqual(LIMITS.change, { hours: 3, usd: 60, restarts: 3 });
});
