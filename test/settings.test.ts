import test from "node:test";
import assert from "node:assert/strict";
import {
  agentSideFromMetadata,
  containerSettings,
  countPendingAgents,
  DEFAULT_IMAGE,
  ENABLED_METADATA_KEY,
  effectiveAgentSide,
  isContainerEnabled,
  MEMORY_ERROR_MESSAGE,
  memoryValidationError,
} from "../shared/settings";

test("container settings defaults", () => {
  assert.deepEqual(containerSettings.schema.parse({}), {
    image: DEFAULT_IMAGE,
    memory: "3g",
    cpus: 2,
    dockerPath: "",
    enabledByDefault: false,
    defaultMode: "own",
    turnOffBehavior: "stop",
    pidsLimit: 512,
    shared: { folders: [] },
  });
  assert.equal(
    containerSettings.schema.parse({ memory: "1g" }).turnOffBehavior,
    "stop",
  );
  assert.equal(
    containerSettings.schema.parse({ turnOffBehavior: "delete" }).turnOffBehavior,
    "delete",
  );
});

test("container enabled metadata is strict boolean true", () => {
  assert.equal(isContainerEnabled({ [ENABLED_METADATA_KEY]: true }), true);
  assert.equal(isContainerEnabled({ [ENABLED_METADATA_KEY]: false }), false);
  assert.equal(isContainerEnabled({ [ENABLED_METADATA_KEY]: "true" }), false);
  assert.equal(isContainerEnabled({}), false);
  assert.equal(isContainerEnabled(undefined), false);
});

test("memory validation accepts sizes of at least 256 MB", () => {
  for (const value of [
    "3g",
    "512m",
    "256m",
    "256M",
    "0.25g",
    "0.5g",
    "1.5g",
    "262144k",
    "268435456",
    "268435456b",
    " 512m ",
  ]) {
    assert.equal(memoryValidationError(value), null, value);
  }
});

test("memory validation rejects bad sizes with the shared message", () => {
  for (const value of [
    "tanta",
    "",
    " ",
    "0",
    "0g",
    "0m",
    "-1g",
    "1",
    "255m",
    "256mb",
    "3g extra",
    "NaN",
    "Infinity",
  ]) {
    assert.equal(memoryValidationError(value), MEMORY_ERROR_MESSAGE, value);
  }
  assert.equal(
    MEMORY_ERROR_MESSAGE,
    "Memory must be a size such as 3g or 512m, at least 256m.",
  );
});

test("the settings schema keeps an invalid memory string readable", () => {
  assert.equal(containerSettings.schema.parse({ memory: "tanta" }).memory, "tanta");
  assert.equal(containerSettings.schema.parse({ memory: "" }).memory, "");
});

test("pending agent count compares each open agent side with the switch", () => {
  const agents = [
    { status: "idle", metadata: { "container-workspaces.agent-side": "container" } },
    { status: "running", metadata: { "container-workspaces.agent-side": "host" } },
    { status: "idle", metadata: {} },
    { status: "closed", metadata: { "container-workspaces.agent-side": "host" } },
    { status: "idle", archivedAt: "2026-01-01", metadata: {} },
  ];
  assert.equal(countPendingAgents(agents, true), 2);
  assert.equal(countPendingAgents(agents, false), 1);
  assert.equal(effectiveAgentSide({}), "host");
  assert.equal(
    agentSideFromMetadata({ "container-workspaces.agent-side": "container" }),
    "container",
  );
});
