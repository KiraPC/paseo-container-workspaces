import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProjectImageStore } from "../server/project-images";

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "paseo-cw-images-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("project image store starts empty and serializes concurrent changes", async () => {
  await withTempDir(async (dir) => {
    const filePath = join(dir, "data", "project-images.json");
    const store = new ProjectImageStore({ filePath, log: () => {} });
    assert.deepEqual(await store.list(), {});

    await Promise.all([
      store.set("project-a", "maven:3-eclipse-temurin-21"),
      store.set("project-b", "gradle:9-jdk21"),
      store.set("project-a", "maven:3-eclipse-temurin-17"),
    ]);
    assert.deepEqual(await store.list(), {
      "project-a": "maven:3-eclipse-temurin-17",
      "project-b": "gradle:9-jdk21",
    });
    const files = await readdir(join(dir, "data"));
    assert.deepEqual(files, ["project-images.json"]);
    assert.deepEqual(JSON.parse(await readFile(filePath, "utf8")), {
      "project-a": "maven:3-eclipse-temurin-17",
      "project-b": "gradle:9-jdk21",
    });

    await store.set("project-a", null);
    assert.deepEqual(await store.list(), { "project-b": "gradle:9-jdk21" });
  });
});

test("project image store treats an invalid file as empty and backs it up on change", async () => {
  await withTempDir(async (dir) => {
    const filePath = join(dir, "project-images.json");
    await writeFile(filePath, "{not json\n");
    const messages: string[] = [];
    const store = new ProjectImageStore({
      filePath,
      log: (message) => messages.push(message),
    });
    assert.deepEqual(await store.list(), {});
    assert.equal(await readFile(filePath, "utf8"), "{not json\n");
    assert.ok(messages.some((message) => /Could not parse/.test(message)));

    const images = await store.set("project-a", "maven:3-eclipse-temurin-21");
    assert.deepEqual(images, { "project-a": "maven:3-eclipse-temurin-21" });
    assert.equal(await readFile(`${filePath}.bak`, "utf8"), "{not json\n");
    assert.deepEqual(JSON.parse(await readFile(filePath, "utf8")), {
      "project-a": "maven:3-eclipse-temurin-21",
    });
  });
});

test("project image store treats a non-object JSON file as invalid", async () => {
  await withTempDir(async (dir) => {
    const filePath = join(dir, "project-images.json");
    await writeFile(filePath, JSON.stringify(["not", "an", "object"]));
    const messages: string[] = [];
    const store = new ProjectImageStore({
      filePath,
      log: (message) => messages.push(message),
    });
    assert.deepEqual(await store.list(), {});
    assert.ok(messages.length > 0);
  });
});
