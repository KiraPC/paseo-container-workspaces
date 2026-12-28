import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { ContainerSettingsValues } from "../shared/settings";
import {
  clearSharedOverrides,
  saveSettingsDraft,
  settingsDraftFromValues,
} from "../client/settings-draft";

const values: ContainerSettingsValues = {
  image: "default/image:1",
  memory: "2g",
  cpus: 2,
  dockerPath: "",
  enabledByDefault: true,
  defaultMode: "shared",
  turnOffBehavior: "stop" as const,
  pidsLimit: 512,
  shared: {
    folders: ["/shared"],
    image: "shared/image:1",
    memory: "4g",
    cpus: 3,
    pidsLimit: 256,
  },
};

test("clearing shared overrides empties every shared draft field", () => {
  const draft = settingsDraftFromValues(values);
  assert.equal(draft.sharedImage, "shared/image:1");
  assert.equal(draft.sharedMemory, "4g");
  assert.equal(draft.sharedCpus, "3");
  assert.equal(draft.sharedPidsLimit, "256");
  assert.equal(draft.turnOffBehavior, "stop");

  const cleared = clearSharedOverrides(draft);
  assert.equal(cleared.sharedImage, "");
  assert.equal(cleared.sharedMemory, "");
  assert.equal(cleared.sharedCpus, "");
  assert.equal(cleared.sharedPidsLimit, "");
  assert.equal(cleared.image, "default/image:1");
  assert.deepEqual(cleared.sharedFolders, ["/shared"]);
});

test("settings inputs show the draft instead of keeping an initialValue", () => {
  const source = readFileSync(
    new URL("../client/settings.tsx", import.meta.url),
    "utf8",
  );
  assert.doesNotMatch(source, /<SettingsInput\b/);
  assert.doesNotMatch(source, /\binitialValue=/);
  for (const field of [
    "image",
    "memory",
    "cpus",
    "pidsLimit",
    "dockerPath",
    "sharedImage",
    "sharedMemory",
    "sharedCpus",
    "sharedPidsLimit",
  ]) {
    assert.ok(
      source.includes(`value={draft.${field}}`),
      `missing draft-controlled value for ${field}`,
    );
  }
});

test("a failed save reloads the revision so saving again succeeds with the same draft", async () => {
  let serverRevision = "r1";
  let currentRevision = "r1";
  const saved: string[] = [];
  let reloads = 0;
  const target = {
    getRevision: () => currentRevision,
    async save(values: ContainerSettingsValues, revision: string) {
      if (revision !== serverRevision) return false;
      saved.push(values.image);
      serverRevision = `${serverRevision}-next`;
      currentRevision = serverRevision;
      return true;
    },
    async reload() {
      reloads += 1;
      currentRevision = serverRevision;
    },
  };
  const draftValues: ContainerSettingsValues = {
    ...values,
    image: "maven:3-eclipse-temurin-21",
  };
  serverRevision = "r2";
  assert.equal(await saveSettingsDraft(target, draftValues), false);
  assert.equal(reloads, 1);
  assert.equal(target.getRevision(), "r2");
  assert.equal(await saveSettingsDraft(target, draftValues), true);
  assert.deepEqual(saved, ["maven:3-eclipse-temurin-21"]);
});
