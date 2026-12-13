import assert from "node:assert/strict";
import { test } from "node:test";
import { imageTag } from "./ac-image.ts";

test("the tag follows the Dockerfile's bytes", () => {
	assert.equal(imageTag("FROM ubuntu:24.04\n"), imageTag("FROM ubuntu:24.04\n"));
	assert.notEqual(imageTag("FROM ubuntu:24.04\n"), imageTag("FROM ubuntu:24.04\nRUN true\n"));
	assert.match(imageTag("x"), /^[0-9a-f]{12}$/);
});
