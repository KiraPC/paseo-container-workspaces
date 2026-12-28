import test from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDockerRunner, DockerCli, findDockerPath } from "../server/docker";

test("findDockerPath prefers an explicit path", () => {
  const path = findDockerPath("/custom/docker", {
    env: { PATH: "/usr/bin" },
    candidates: ["/Applications/Docker.app/Contents/Resources/bin/docker"],
    executable: (candidate) => candidate === "/usr/bin/docker",
  });
  assert.equal(path, "/custom/docker");
});

test("findDockerPath searches PATH and then known candidates", () => {
  const fromPath = findDockerPath("", {
    env: { PATH: "/opt/tools:/usr/bin" },
    candidates: ["/Applications/Docker.app/Contents/Resources/bin/docker"],
    executable: (candidate) => candidate === "/opt/tools/docker",
  });
  assert.equal(fromPath, "/opt/tools/docker");

  const fromCandidate = findDockerPath("", {
    env: { PATH: "" },
    candidates: ["/Applications/Docker.app/Contents/Resources/bin/docker"],
    executable: (candidate) => candidate === "/Applications/Docker.app/Contents/Resources/bin/docker",
  });
  assert.equal(fromCandidate, "/Applications/Docker.app/Contents/Resources/bin/docker");
});

test("findDockerPath fails closed when no Docker CLI is found", () => {
  assert.throws(
    () =>
      findDockerPath("", {
        env: { PATH: "/nowhere" },
        candidates: ["/also/nowhere"],
        executable: () => false,
      }),
    /Docker CLI not found/,
  );
});

test("the Docker runner passes argument arrays, not shell strings", async () => {
  const runner = createDockerRunner("/bin/echo");
  const result = await runner(["hello world", "$(not-run)", "a;b"]);
  assert.equal(result.exitCode, 0);
  assert.equal(result.stdout, "hello world $(not-run) a;b\n");
});

test("the Docker runner forwards stdin", async () => {
  const runner = createDockerRunner("/bin/cat");
  const result = await runner([], { stdin: "input\n" });
  assert.equal(result.exitCode, 0);
  assert.equal(result.stdout, "input\n");
});

test("the Docker runner times out a stuck command but not pull or build", async () => {
  const dir = await mkdtemp(join(tmpdir(), "paseo-cw-docker-runner-"));
  const script = join(dir, "docker");
  await writeFile(script, "#!/bin/sh\nsleep 0.15\nexit 0\n");
  await chmod(script, 0o755);
  try {
    const runner = createDockerRunner(script, { timeoutMs: 40 });
    await assert.rejects(runner(["ps"]), /timed out/);
    const pull = await runner(["pull", "example/image:1"]);
    assert.equal(pull.exitCode, 0);
    const build = await runner(["build", "."]);
    assert.equal(build.exitCode, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("the Docker runner aborts a running command when its signal aborts", async () => {
  const dir = await mkdtemp(join(tmpdir(), "paseo-cw-docker-abort-"));
  const script = join(dir, "docker");
  await writeFile(script, "#!/bin/sh\nexec sleep 5\n");
  await chmod(script, 0o755);
  try {
    const runner = createDockerRunner(script);
    const controller = new AbortController();
    const began = Date.now();
    const running = runner(["pull", "example/image:1"], { signal: controller.signal });
    setTimeout(() => controller.abort(), 30);
    await assert.rejects(running, /aborted/);
    assert.ok(Date.now() - began < 2000);
    const already = new AbortController();
    already.abort();
    await assert.rejects(
      runner(["pull", "example/image:1"], { signal: already.signal }),
      /aborted/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("DockerCli.runOrThrow includes stderr in the error", async () => {
  const docker = new DockerCli("/usr/local/bin/docker", async () => ({
    stdout: "",
    stderr: "boom\n",
    exitCode: 2,
  }));
  await assert.rejects(docker.runOrThrow(["run"]), /docker run failed: boom/);
});
