import test from "node:test";
import {
  initialNewWorkspaceChoice,
  newWorkspaceChoicePatch,
} from "../client/new-workspace-control";
import assert from "node:assert/strict";
import {
  containerSwitchLabel,
  containerSwitchTitle,
  currentImageCopy,
  memoryBudgetText,
  pendingChangesCopy,
  switchCopy,
} from "../client/container-switch-copy";

test("switch copy uses the target of the next press when idle", () => {
  const off = switchCopy(false, null);
  assert.equal(off.targetEnabled, true);
  assert.match(off.explanation, /^Turning on /);
  assert.equal(off.buttonLabel, "Turn on container");
  assert.equal(off.actionLabel, "Turn on container");

  const on = switchCopy(true, null);
  assert.equal(on.targetEnabled, false);
  assert.match(on.explanation, /^Turning off /);
  assert.equal(on.buttonLabel, "Turn off container");
  assert.equal(on.actionLabel, "Turn off container");
});

test("switch copy keeps the pressed target while metadata flips", () => {
  const turningOn = switchCopy(true, true);
  assert.equal(turningOn.targetEnabled, true);
  assert.match(turningOn.explanation, /^Turning on /);
  assert.equal(turningOn.buttonLabel, "Preparing container...");
  assert.equal(turningOn.actionLabel, "Turn on container");

  const turningOff = switchCopy(false, false);
  assert.equal(turningOff.targetEnabled, false);
  assert.match(turningOff.explanation, /^Turning off /);
  assert.equal(turningOff.buttonLabel, "Turning off...");
  assert.equal(turningOff.actionLabel, "Turn off container");
});

test("turning off copy follows the setting and the mode", () => {
  const kept = switchCopy(true, null, null, { mode: "own", turnOffBehavior: "stop" });
  assert.match(kept.explanation, /stops the container.*files and home folder are kept/);
  const deleted = switchCopy(true, null, null, { mode: "own", turnOffBehavior: "delete" });
  assert.match(deleted.explanation, /removes the container and its home folder/);
  const shared = switchCopy(true, null, null, { mode: "shared", turnOffBehavior: "delete" });
  assert.match(shared.explanation, /stops the shared container.*files are kept/);
});

test("header label names the feature and the state", () => {
  assert.equal(containerSwitchLabel(false, 0), "Container: Off");
  assert.equal(containerSwitchLabel(true, 0), "Container: On");
  assert.equal(containerSwitchLabel(true, 2), "Container: On · 2 to move");
});

test("header button title is not prefixed twice", () => {
  assert.equal(containerSwitchTitle(false, 0), "Container: Off");
  assert.equal(containerSwitchTitle(true, 2), "Container: On · 2 to move");
});

test("memory budget copy describes limits and Docker total", () => {
  assert.equal(
    memoryBudgetText({
      totalBytes: Math.round(7.7 * 1024 ** 3),
      usedBytes: 3 * 1024 ** 3,
      overBudget: false,
    }),
    "Memory limits of running containers: 3 GB of 7.7 GB available to Docker.",
  );
  assert.match(
    memoryBudgetText({
      totalBytes: 4 * 1024 ** 3,
      usedBytes: 5 * 1024 ** 3,
      overBudget: true,
    }) ?? "",
    /Over budget\.$/,
  );
});

test("new workspace container select uses defaults and writes both metadata keys", () => {
  assert.equal(
    initialNewWorkspaceChoice(
      {},
      { enabledByDefault: false, defaultMode: "own" },
    ),
    "off",
  );
  assert.equal(
    initialNewWorkspaceChoice(
      {},
      { enabledByDefault: true, defaultMode: "shared" },
    ),
    "shared",
  );
  assert.equal(
    initialNewWorkspaceChoice(
      { "container-workspaces.enabled": true, "container-workspaces.container": { mode: "own" } },
      { enabledByDefault: true, defaultMode: "shared" },
    ),
    "own",
  );
  assert.equal(
    initialNewWorkspaceChoice(
      { "container-workspaces.enabled": false },
      { enabledByDefault: true, defaultMode: "shared" },
    ),
    "off",
  );

  assert.deepEqual(
    newWorkspaceChoicePatch({}, "shared", "own"),
    {
      "container-workspaces.enabled": true,
      "container-workspaces.container": { mode: "shared" },
    },
  );
  assert.deepEqual(
    newWorkspaceChoicePatch(
      {
        "container-workspaces.container": { mode: "shared", memory: "2g" },
      },
      "off",
      "own",
    ),
    {
      "container-workspaces.enabled": false,
      "container-workspaces.container": { mode: "shared", memory: "2g" },
    },
  );
});

test("new workspace hides shared when folders are not configured", () => {
  assert.equal(
    initialNewWorkspaceChoice(
      {},
      { enabledByDefault: true, defaultMode: "shared" },
      false,
    ),
    "own",
  );
});

test("popover copy names the image, suggests one and explains pending changes", () => {
  const node = "mcr.microsoft.com/devcontainers/javascript-node:24";
  const java = { image: "maven:3-eclipse-temurin-21", label: "Java 21 + Maven", file: "pom.xml" };
  assert.equal(
    currentImageCopy(node, "default", java),
    "Image: Node 24. This project has pom.xml: choose Java 21 + Maven in Settings to use it.",
  );
  assert.equal(currentImageCopy(node, "workspace", java), "Image: Node 24.");
  assert.equal(currentImageCopy(java.image, "default", java), "Image: Java 21 + Maven.");
  assert.match(pendingChangesCopy(["image"], "own"), /^Waiting to change: image\. .*Close its container terminals/);
});
