import test from "node:test";
import assert from "node:assert/strict";
import { newWorkspaceChoiceState } from "../client/new-workspace-control";

test("new workspace hides shared and writes own when no shared folders are configured", () => {
  const state = newWorkspaceChoiceState(
    {},
    { enabledByDefault: true, defaultMode: "shared", sharedAvailable: false },
  );
  assert.equal(state.selection, "own");
  assert.deepEqual(state.options, ["off", "own"]);
  assert.equal(state.defaultMode, "own");
  assert.deepEqual(state.patch, {
    "container-workspaces.enabled": true,
    "container-workspaces.container": { mode: "own" },
  });
});

test("new workspace display and stored mode agree when settings change while open", () => {
  const storedShared = {
    "container-workspaces.enabled": true,
    "container-workspaces.container": { mode: "shared", memory: "2g" },
  };
  const removed = newWorkspaceChoiceState(storedShared, {
    enabledByDefault: true,
    defaultMode: "shared",
    sharedAvailable: false,
  });
  assert.equal(removed.selection, "own");
  assert.deepEqual(removed.options, ["off", "own"]);
  assert.deepEqual(removed.patch, {
    "container-workspaces.enabled": true,
    "container-workspaces.container": { mode: "own", memory: "2g" },
  });

  const available = newWorkspaceChoiceState(storedShared, {
    enabledByDefault: true,
    defaultMode: "shared",
    sharedAvailable: true,
  });
  assert.equal(available.selection, "shared");
  assert.deepEqual(available.options, ["off", "own", "shared"]);
  assert.equal(available.patch, null);
});
