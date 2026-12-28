import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CODEX_NOT_ENABLED_MESSAGE,
  DownloadNotApprovedError,
  DownloadStore,
  imageNotApprovedMessage,
} from "../server/downloads";

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "paseo-cw-downloads-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("download approvals start empty and serialize concurrent writes", async () => {
  await withTempDir(async (dir) => {
    const filePath = join(dir, "downloads.json");
    const store = new DownloadStore({ filePath, log: () => {} });
    assert.deepEqual(await store.list(), { images: {}, codex: false });
    await Promise.all([
      store.approveImage("maven:3-eclipse-temurin-21"),
      store.approveImage("gradle:9-jdk21"),
      store.setCodexEnabled(true),
    ]);
    assert.equal(await store.isImageApproved("maven:3-eclipse-temurin-21"), true);
    assert.equal(await store.isImageApproved("maven:3-eclipse-temurin-17"), false);
    assert.equal(await store.isCodexEnabled(), true);
    const files = await readdir(dir);
    assert.deepEqual(files, ["downloads.json"]);
    assert.deepEqual(JSON.parse(await readFile(filePath, "utf8")), {
      images: { "maven:3-eclipse-temurin-21": true, "gradle:9-jdk21": true },
      codex: true,
    });
    await store.setCodexEnabled(false);
    assert.equal(await store.isCodexEnabled(), false);
  });
});

test("a broken downloads file means no approvals and is backed up on change", async () => {
  await withTempDir(async (dir) => {
    const filePath = join(dir, "downloads.json");
    await writeFile(filePath, "{broken\n");
    const messages: string[] = [];
    const store = new DownloadStore({ filePath, log: (message) => messages.push(message) });
    assert.equal(await store.isImageApproved("maven:3-eclipse-temurin-21"), false);
    assert.equal(await store.isCodexEnabled(), false);
    assert.equal(await readFile(filePath, "utf8"), "{broken\n");
    assert.ok(messages.some((message) => /Could not parse/.test(message)));

    await store.approveImage("maven:3-eclipse-temurin-21");
    assert.equal(await readFile(`${filePath}.bak`, "utf8"), "{broken\n");
    assert.equal(await store.isImageApproved("maven:3-eclipse-temurin-21"), true);
  });
});

test("invalid approval values are treated as no approvals", async () => {
  await withTempDir(async (dir) => {
    const filePath = join(dir, "downloads.json");
    await writeFile(filePath, JSON.stringify({ images: { "maven:3-eclipse-temurin-21": "yes" }, codex: true }));
    const store = new DownloadStore({ filePath, log: () => {} });
    assert.equal(await store.isImageApproved("maven:3-eclipse-temurin-21"), false);
    assert.equal(await store.isCodexEnabled(), false);
  });
});

test("not-approved errors carry the refusal messages", () => {
  const imageError = new DownloadNotApprovedError(
    "image",
    "maven:3-eclipse-temurin-21",
    imageNotApprovedMessage("maven:3-eclipse-temurin-21"),
  );
  assert.equal(
    imageError.message,
    'Image "maven:3-eclipse-temurin-21" is not on this machine. Open the Container button in this workspace and press Download image.',
  );
  assert.equal(
    CODEX_NOT_ENABLED_MESSAGE,
    "Codex in containers is not enabled. Open Settings > Plugins > Container Workspaces and press Enable Codex.",
  );
});
