import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildContainerSpec,
  CONTAINER_LABEL,
  CONTAINER_PATH,
  containerName,
  ContainerManager,
  containerPathForImage,
  containerRunArgs,
  HOME_PATH,
  imagePathFromInspect,
  isDownloadingContent,
  isIdleContainerProcess,
  paseoHomeLabel,
  plainImageDownloadError,
  pullLayerProgress,
  pullProgressMessage,
  readRepositoryImage,
  resolveContainerTarget,
  resolveMounts,
  sharedContainerName,
  sharedVolumeName,
  SPEC_LABEL,
  WRITE_PATH_PROFILE_SCRIPT,
  volumeName,
  WORKSPACE_LABEL,
  type HostInfo,
  failureFilePath,
  failureMessageFromContent,
} from "../server/container";
import { type DockerResult, DockerCli } from "../server/docker";
import { MEMORY_ERROR_MESSAGE } from "../shared/settings";
import { createFakeDocker, createFakeState } from "./fake-docker";
import { DownloadNotApprovedError } from "../server/downloads";

const allowAllDownloads = {
  isImageApproved: async () => true,
  isCodexEnabled: async () => true,
};

const settings = {
  image: "example/image:1",
  memory: "1g",
  cpus: 2,
  dockerPath: "/usr/local/bin/docker",
  enabledByDefault: false,
  defaultMode: "own" as const,
  turnOffBehavior: "stop" as const,
  pidsLimit: 512,
  shared: { folders: [] },
};

const host = (homeDir: string): HostInfo => ({
  uid: 501,
  gid: 20,
  username: "tester",
  homeDir,
});

async function waitFor(check: () => boolean, timeoutMs = 1000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 5));
  }
  assert.fail("timed out waiting for condition");
}

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "paseo-cw-test-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("resolveMounts resolves symlinks and adds the Claude guard read-only", async () => {
  await withTempDir(async (dir) => {
    const real = join(dir, "real");
    const link = join(dir, "link");
    const home = join(dir, "home");
    await mkdir(real);
    await mkdir(join(home, ".claude", "rm-guard"), { recursive: true });
    await symlink(real, link);

    const mounts = await resolveMounts(link, { homeDir: home });
    const realRoot = await realpath(real);
    const guard = await realpath(join(home, ".claude", "rm-guard"));
    assert.deepEqual(mounts, [
      { source: realRoot, target: realRoot },
      { source: guard, target: guard, readonly: true },
    ]);
  });
});

test("resolveMounts mounts the git top level once for a normal repo", async () => {
  await withTempDir(async (dir) => {
    const repo = join(dir, "repo");
    const sub = join(repo, "packages", "app");
    const home = join(dir, "home");
    await mkdir(sub, { recursive: true });
    await mkdir(home);
    execFileSync("git", ["init", "-q"], { cwd: repo });

    const mounts = await resolveMounts(sub, { homeDir: home });
    const realRepo = await realpath(repo);
    assert.deepEqual(mounts, [{ source: realRepo, target: realRepo }]);
  });
});

test("resolveMounts mounts the common git dir for a worktree", async () => {
  await withTempDir(async (dir) => {
    const repo = join(dir, "repo");
    const worktree = join(dir, "worktree");
    const home = join(dir, "home");
    await mkdir(repo);
    await mkdir(home);
    execFileSync("git", ["init", "-q"], { cwd: repo });
    await writeFile(join(repo, "README.md"), "hello\n");
    execFileSync("git", ["add", "README.md"], { cwd: repo });
    execFileSync(
      "git",
      ["-c", "user.email=test@example.com", "-c", "user.name=Test", "commit", "-q", "-m", "init"],
      { cwd: repo },
    );
    execFileSync("git", ["worktree", "add", "-q", "-b", "topic", worktree], { cwd: repo });

    const mounts = await resolveMounts(worktree, { homeDir: home });
    const realWorktree = await realpath(worktree);
    const realCommon = await realpath(join(repo, ".git"));
    assert.deepEqual(mounts, [
      { source: realWorktree, target: realWorktree },
      { source: realCommon, target: realCommon },
    ]);
  });
});

test("readRepositoryImage parses image and dockerfile entries", async () => {
  await withTempDir(async (dir) => {
    assert.equal(await readRepositoryImage(dir, false), null);

    await mkdir(join(dir, ".paseo"));
    await writeFile(join(dir, ".paseo", "container.json"), JSON.stringify({ image: "repo/img:1" }));
    assert.deepEqual(await readRepositoryImage(dir, false), { kind: "image", image: "repo/img:1" });
    assert.equal(await readRepositoryImage(dir, true), null);

    await writeFile(join(dir, ".paseo", "container.json"), JSON.stringify({ dockerfile: "docker/Dockerfile" }));
    await mkdir(join(dir, "docker"));
    await writeFile(join(dir, "docker", "Dockerfile"), "FROM scratch\n");
    const dockerfile = await readRepositoryImage(dir, false);
    assert.equal(dockerfile?.kind, "dockerfile");
    if (dockerfile?.kind === "dockerfile") {
      assert.equal(dockerfile.dockerfile, await realpath(join(dir, "docker", "Dockerfile")));
      assert.equal(dockerfile.context, await realpath(dir));
    }
  });
});

test("readRepositoryImage rejects unknown fields and paths outside the repository", async () => {
  await withTempDir(async (dir) => {
    const file = join(dir, ".paseo", "container.json");
    await mkdir(join(dir, ".paseo"));

    await writeFile(file, JSON.stringify({ image: "a", memory: "1g" }));
    await assert.rejects(readRepositoryImage(dir, false), /unknown field/);

    await writeFile(file, JSON.stringify({ image: "a", dockerfile: "Dockerfile" }));
    await assert.rejects(readRepositoryImage(dir, false), /exactly one/);

    await writeFile(file, JSON.stringify({ dockerfile: "../Dockerfile" }));
    await assert.rejects(readRepositoryImage(dir, false), /inside the repository/);

    await writeFile(file, JSON.stringify({ dockerfile: "/etc/passwd" }));
    await assert.rejects(readRepositoryImage(dir, false), /relative to the repository/);

    await writeFile(file, JSON.stringify({ dockerfile: "missing/Dockerfile" }));
    await assert.rejects(readRepositoryImage(dir, false), /does not exist/);
  });
});

test("buildContainerSpec builds a labelled spec from settings, repository file and mounts", async () => {
  await withTempDir(async (dir) => {
    const workspaceDir = join(dir, "workspace");
    const home = join(dir, "home");
    await mkdir(workspaceDir);
    await mkdir(home);
    await mkdir(join(workspaceDir, ".paseo"));
    await writeFile(
      join(workspaceDir, ".paseo", "container.json"),
      JSON.stringify({ image: "repo/image:2" }),
    );

    const spec = await buildContainerSpec(
      { id: "workspace-123", cwd: workspaceDir },
      settings,
      { host: host(home) },
    );
    const realWorkspace = await realpath(workspaceDir);
    assert.equal(spec.containerName, containerName("workspace-123"));
    assert.equal(spec.volumeName, volumeName("workspace-123"));
    assert.equal(spec.image, "repo/image:2");
    assert.equal(spec.memory, "1g");
    assert.equal(spec.cpus, 2);
    assert.equal(spec.user, "501:20");
    assert.equal(spec.env.HOME, HOME_PATH);
    assert.equal(spec.env.USER, "tester");
    assert.deepEqual(spec.mounts, [{ source: realWorkspace, target: realWorkspace }]);
    assert.equal(spec.labels[CONTAINER_LABEL], "1");
    assert.equal(spec.labels[WORKSPACE_LABEL], "workspace-123");
    assert.equal(spec.labels[SPEC_LABEL], spec.fingerprint);

    const args = containerRunArgs(spec);
    assert.ok(args.includes("--init"));
    assert.equal(args[args.indexOf("--memory") + 1], "1g");
    assert.equal(args[args.indexOf("--memory-swap") + 1], "1g");
    assert.equal(args[args.indexOf("--cpus") + 1], "2");
    assert.ok(args.includes("--pids-limit"));
    assert.equal(args[args.indexOf("--user") + 1], "501:20");
    assert.equal(args[args.indexOf("--network") + 1], "paseo-container-workspaces");
    assert.equal(args[args.indexOf("--publish") + 1], "127.0.0.1::48765");
    assert.ok(!args.includes("--restart"));
    assert.deepEqual(args.slice(-5), ["--entrypoint", "", spec.image, "sleep", "infinity"]);
  });
});

test("image PATH is read from image inspect and falls back to CONTAINER_PATH", () => {
  assert.equal(imagePathFromInspect("[]"), null);
  assert.equal(imagePathFromInspect("not json"), null);
  assert.equal(imagePathFromInspect(JSON.stringify([{ Config: { Env: ["FOO=1"] } }])), null);
  assert.equal(
    imagePathFromInspect(
      JSON.stringify([{ Config: { Env: ["FOO=1", "PATH=/opt/java/openjdk/bin:/usr/bin"] } }]),
    ),
    "/opt/java/openjdk/bin:/usr/bin",
  );
  assert.equal(containerPathForImage(null), CONTAINER_PATH);
  assert.equal(
    containerPathForImage("/opt/java/openjdk/bin:/usr/bin"),
    "/opt/java/openjdk/bin:/usr/bin:/var/tmp/.local/bin",
  );
  assert.equal(
    containerPathForImage("/usr/bin:/var/tmp/.local/bin"),
    "/usr/bin:/var/tmp/.local/bin",
  );
});

test("ensure runs the container with the image PATH and entrypoint cleared", async () => {
  await withTempDir(async (dir) => {
    const workspaceDir = join(dir, "workspace");
    const home = join(dir, "home");
    await mkdir(workspaceDir);
    await mkdir(home);
    const fake = createFakeDocker();
    fake.state.imageEnvs.set(settings.image, [
      "LANG=C",
      "PATH=/opt/java/openjdk/bin:/usr/local/bin:/usr/bin",
    ]);
    const manager = new ContainerManager({ downloads: allowAllDownloads, host: host(home), log: () => {} });
    await manager.ensure({ id: "ws-path", cwd: workspaceDir }, { docker: fake.docker, settings });
    const container = fake.state.containers.get(containerName("ws-path"))!;
    assert.equal(
      container.env?.PATH,
      "/opt/java/openjdk/bin:/usr/local/bin:/usr/bin:/var/tmp/.local/bin",
    );
    const runCall = fake.calls.find((call) => call.args[0] === "run" && call.args.includes("--name"))!;
    assert.equal(runCall.args[runCall.args.indexOf("--entrypoint") + 1], "");
    const profileCall = fake.calls.find(
      (call) => call.args[0] === "exec" && call.args[4] === WRITE_PATH_PROFILE_SCRIPT,
    );
    assert.ok(profileCall);
    assert.match(profileCall.args[profileCall.args.length - 1], /^export PATH='/);
  });
});

test("ensure recreates an old container once to pick up the image PATH", async () => {
  await withTempDir(async (dir) => {
    const workspaceDir = join(dir, "workspace");
    const home = join(dir, "home");
    await mkdir(workspaceDir);
    await mkdir(home);
    const fake = createFakeDocker();
    const manager = new ContainerManager({ downloads: allowAllDownloads, host: host(home), log: () => {} });
    const workspace = { id: "ws-old-path", cwd: workspaceDir };
    await manager.ensure(workspace, { docker: fake.docker, settings });
    const name = containerName("ws-old-path");
    const original = fake.state.containers.get(name)!;
    original.labels = {
      ...original.labels,
      [SPEC_LABEL]: "old-fingerprint-without-config-version",
    };
    const recreated = await manager.ensure(workspace, { docker: fake.docker, settings });
    assert.equal(recreated.recreated, true);
    assert.notEqual(fake.state.containers.get(name), original);
    const again = await manager.ensure(workspace, { docker: fake.docker, settings });
    assert.equal(again.recreated, false);
  });
});

test("buildContainerSpec mounts the Codex directory read-only", async () => {
  await withTempDir(async (dir) => {
    const workspaceDir = join(dir, "workspace");
    const home = join(dir, "home");
    const codexDir = join(dir, "codex");
    await mkdir(workspaceDir);
    await mkdir(home);
    await mkdir(codexDir);
    const spec = await buildContainerSpec(
      { id: "ws", cwd: workspaceDir },
      settings,
      { host: host(home), codexDir },
    );
    assert.ok(spec.mounts.some((mount) => mount.source === codexDir && mount.readonly));
  });
});

test("buildContainerSpec ignores the repository file for untrusted workspaces", async () => {
  await withTempDir(async (dir) => {
    const workspaceDir = join(dir, "workspace");
    const home = join(dir, "home");
    await mkdir(workspaceDir);
    await mkdir(home);
    await mkdir(join(workspaceDir, ".paseo"));
    await writeFile(
      join(workspaceDir, ".paseo", "container.json"),
      JSON.stringify({ image: "repo/image:2" }),
    );
    const spec = await buildContainerSpec(
      { id: "ws", cwd: workspaceDir, untrusted: true },
      settings,
      { host: host(home) },
    );
    assert.equal(spec.image, "example/image:1");
  });
});

test("buildContainerSpec fingerprints limits, mounts and dockerfile content", async () => {
  await withTempDir(async (dir) => {
    const workspaceDir = join(dir, "workspace");
    const home = join(dir, "home");
    await mkdir(workspaceDir);
    await mkdir(home);
    await mkdir(join(workspaceDir, ".paseo"));
    await writeFile(
      join(workspaceDir, ".paseo", "container.json"),
      JSON.stringify({ dockerfile: "Dockerfile" }),
    );
    await writeFile(join(workspaceDir, "Dockerfile"), "FROM example:1\n");

    const base = await buildContainerSpec(
      { id: "ws", cwd: workspaceDir },
      settings,
      { host: host(home) },
    );
    assert.equal(base.build?.dockerfile, await realpath(join(workspaceDir, "Dockerfile")));
    assert.ok(base.image.startsWith("paseo-cw-"));

    const moreMemory = await buildContainerSpec(
      { id: "ws", cwd: workspaceDir },
      { ...settings, memory: "2g" },
      { host: host(home) },
    );
    assert.equal(base.fingerprint, moreMemory.fingerprint);

    await writeFile(join(workspaceDir, "Dockerfile"), "FROM example:2\n");
    const changed = await buildContainerSpec(
      { id: "ws", cwd: workspaceDir },
      settings,
      { host: host(home) },
    );
    assert.notEqual(base.image, changed.image);
    assert.notEqual(base.fingerprint, changed.fingerprint);
  });
});

test("ensure creates the container with limits, labels, network, volume and tools check", async () => {
  await withTempDir(async (dir) => {
    const workspaceDir = join(dir, "workspace");
    const home = join(dir, "home");
    await mkdir(workspaceDir);
    await mkdir(home);
    const fake = createFakeDocker();
    const manager = new ContainerManager({ downloads: allowAllDownloads, host: host(home), log: () => {} });
    const result = await manager.ensure(
      { id: "ws-1", cwd: workspaceDir },
      { docker: fake.docker, settings },
    );
    assert.equal(result.created, true);
    assert.equal(result.missingTools.length, 0);
    assert.ok(fake.state.containers.has(containerName("ws-1")));
    assert.ok(fake.state.volumes.has(volumeName("ws-1")));
    const runCall = fake.calls.find((call) => call.args[0] === "run" && call.args.includes("--name"));
    assert.ok(runCall);
    assert.equal(runCall.args[runCall.args.indexOf("--memory") + 1], "1g");
    assert.equal(runCall.args[runCall.args.indexOf("--memory-swap") + 1], "1g");
    assert.ok(fake.calls.some((call) => call.args[0] === "exec"));
  });
});

test("ensure is single-flight per workspace", async () => {
  await withTempDir(async (dir) => {
    const workspaceDir = join(dir, "workspace");
    const home = join(dir, "home");
    await mkdir(workspaceDir);
    await mkdir(home);
    const fake = createFakeDocker();
    const manager = new ContainerManager({ downloads: allowAllDownloads, host: host(home), log: () => {} });
    const workspace = { id: "ws-1", cwd: workspaceDir };
    const [first, second] = await Promise.all([
      manager.ensure(workspace, { docker: fake.docker, settings }),
      manager.ensure(workspace, { docker: fake.docker, settings }),
    ]);
    assert.deepEqual(first, second);
    assert.equal(fake.calls.filter((call) => call.args[0] === "run" && call.args.includes("--name")).length, 1);
  });
});

test("ensure starts a stopped container and does not recreate an unchanged one", async () => {
  await withTempDir(async (dir) => {
    const workspaceDir = join(dir, "workspace");
    const home = join(dir, "home");
    await mkdir(workspaceDir);
    await mkdir(home);
    const fake = createFakeDocker();
    const manager = new ContainerManager({ downloads: allowAllDownloads, host: host(home), log: () => {} });
    const workspace = { id: "ws-1", cwd: workspaceDir };
    await manager.ensure(workspace, { docker: fake.docker, settings });

    const callsBefore = fake.calls.length;
    const second = await manager.ensure(workspace, { docker: fake.docker, settings });
    assert.equal(second.created, false);
    assert.equal(fake.calls.slice(callsBefore).some((call) => call.args[0] === "run" && call.args.includes("--name")), false);

    const container = fake.state.containers.get(containerName("ws-1"));
    assert.ok(container);
    container.running = false;
    const third = await manager.ensure(workspace, { docker: fake.docker, settings });
    assert.equal(third.started, true);
    assert.equal(container.running, true);
  });
});

test("ensure updates limits in place and recreates when the image changes", async () => {
  await withTempDir(async (dir) => {
    const workspaceDir = join(dir, "workspace");
    const home = join(dir, "home");
    await mkdir(workspaceDir);
    await mkdir(home);
    const fake = createFakeDocker();
    fake.state.images.add("repo/image:2");
    const manager = new ContainerManager({ downloads: allowAllDownloads, host: host(home), log: () => {} });
    const workspace = { id: "ws-1", cwd: workspaceDir };
    await manager.ensure(workspace, { docker: fake.docker, settings });
    const container = fake.state.containers.get(containerName("ws-1"))!;
    const limited = await manager.ensure(workspace, {
      docker: fake.docker,
      settings: { ...settings, memory: "2g" },
    });
    assert.equal(limited.recreated, false);
    assert.equal(limited.limitsUpdated, true);
    assert.equal(fake.state.containers.get(containerName("ws-1")), container);
    assert.equal(container.memoryBytes, 2 * 1024 ** 3);
    assert.equal(fake.calls.filter((call) => call.args[0] === "run" && call.args.includes("--name")).length, 1);

    await mkdir(join(workspaceDir, ".paseo"));
    await writeFile(
      join(workspaceDir, ".paseo", "container.json"),
      JSON.stringify({ image: "repo/image:2" }),
    );
    const result = await manager.ensure(workspace, { docker: fake.docker, settings });
    assert.equal(result.recreated, true);
    assert.equal(result.created, true);
    const runCalls = fake.calls.filter((call) => call.args[0] === "run" && call.args.includes("--name"));
    assert.equal(runCalls.length, 2);
    assert.equal(runCalls[1].args[runCalls[1].args.length - 3], "repo/image:2");
  });
});

test("ensure pulls images that are missing and builds dockerfiles", async () => {
  await withTempDir(async (dir) => {
    const workspaceDir = join(dir, "workspace");
    const home = join(dir, "home");
    await mkdir(workspaceDir);
    await mkdir(home);
    const fake = createFakeDocker();
    fake.state.images.delete(settings.image);
    const manager = new ContainerManager({ downloads: allowAllDownloads, host: host(home), log: () => {} });
    await manager.ensure(
      { id: "ws-1", cwd: workspaceDir },
      { docker: fake.docker, settings },
    );
    assert.ok(fake.calls.some((call) => call.args[0] === "pull" && call.args[1] === settings.image));
    assert.ok(fake.state.images.has(settings.image));

    await mkdir(join(workspaceDir, ".paseo"));
    await writeFile(
      join(workspaceDir, ".paseo", "container.json"),
      JSON.stringify({ dockerfile: "Dockerfile" }),
    );
    await writeFile(join(workspaceDir, "Dockerfile"), "FROM example:1\n");
    await manager.ensure(
      { id: "ws-2", cwd: workspaceDir },
      { docker: fake.docker, settings },
    );
    assert.ok(fake.calls.some((call) => call.args[0] === "build"));
  });
});

test("ensure reports missing tools and refuses containers with foreign labels", async () => {
  await withTempDir(async (dir) => {
    const workspaceDir = join(dir, "workspace");
    const home = join(dir, "home");
    await mkdir(workspaceDir);
    await mkdir(home);
    const messages: string[] = [];
    const fake = createFakeDocker();
    fake.state.missingTools = ["git"];
    const manager = new ContainerManager({ downloads: allowAllDownloads, host: host(home), log: (message) => messages.push(message) });
    const result = await manager.ensure(
      { id: "ws-1", cwd: workspaceDir },
      { docker: fake.docker, settings },
    );
    assert.deepEqual(result.missingTools, ["git"]);
    assert.match(messages[0], /has no git/);

    const name = containerName("ws-2");
    fake.state.containers.set(name, { running: true, labels: {} });
    const before = fake.calls.length;
    await assert.rejects(
      manager.ensure({ id: "ws-2", cwd: workspaceDir }, { docker: fake.docker, settings }),
      /not managed by Container Workspaces/,
    );
    assert.equal(fake.calls.slice(before).some((call) => call.args[0] === "rm"), false);
  });
});

test("remove deletes only our labelled container and volume", async () => {
  await withTempDir(async (dir) => {
    const workspaceDir = join(dir, "workspace");
    const home = join(dir, "home");
    await mkdir(workspaceDir);
    await mkdir(home);
    const fake = createFakeDocker();
    const manager = new ContainerManager({ downloads: allowAllDownloads, host: host(home), log: () => {} });
    await manager.ensure(
      { id: "ws-1", cwd: workspaceDir },
      { docker: fake.docker, settings },
    );
    const removed = await manager.remove("ws-1", fake.docker);
    assert.deepEqual(removed, { removedContainer: true, removedVolume: true });
    assert.equal(fake.state.containers.size, 0);
    assert.equal(fake.state.volumes.size, 0);

    const absent = await manager.remove("ws-1", fake.docker);
    assert.deepEqual(absent, { removedContainer: false, removedVolume: false });

    fake.state.containers.set(containerName("foreign"), { running: true, labels: {} });
    await assert.rejects(manager.remove("foreign", fake.docker), /not managed/);
    assert.ok(fake.state.containers.has(containerName("foreign")));
  });
});

const HOME_LABEL = "dev.paseo.container-workspaces.home";

test("cleanupOrphans lists first, then looks up each workspace and skips errors", async () => {
  await withTempDir(async (dir) => {
    const workspaceDir = join(dir, "workspace");
    const home = join(dir, "home");
    const paseoHome = join(dir, "paseo-home");
    await mkdir(workspaceDir);
    await mkdir(home);
    await mkdir(paseoHome);
    const fake = createFakeDocker();
    const manager = new ContainerManager({ downloads: allowAllDownloads, host: host(home), log: () => {}, paseoHome });
    for (const id of ["active", "archived", "missing", "error"]) {
      await manager.ensure({ id, cwd: workspaceDir }, { docker: fake.docker, settings });
    }
    const start = fake.calls.length;
    const callIndexAtLookup: number[] = [];
    const result = await manager.cleanupOrphans(async (id) => {
      callIndexAtLookup.push(fake.calls.length - start);
      if (id === "active") return { status: "active" } as const;
      if (id === "archived") return { status: "archived" } as const;
      if (id === "missing") return { status: "missing" } as const;
      throw new Error("lookup failed");
    }, fake.docker);
    const cleanupCalls = fake.calls.slice(start);
    assert.equal(cleanupCalls[0].args[0], "ps");
    assert.ok(cleanupCalls.some((call) => call.args[0] === "volume" && call.args[1] === "ls"));
    assert.ok(callIndexAtLookup.every((index) => index >= 2));
    assert.deepEqual(result.removedContainers.sort(), [
      containerName("archived"),
      containerName("missing"),
    ].sort());
    assert.deepEqual(result.removedVolumes.sort(), [
      volumeName("archived"),
      volumeName("missing"),
    ].sort());
    assert.ok(fake.state.containers.has(containerName("active")));
    assert.ok(fake.state.volumes.has(volumeName("active")));
    assert.ok(fake.state.containers.has(containerName("error")));
    assert.ok(fake.state.volumes.has(volumeName("error")));
  });
});

test("cleanupOrphans never deletes the shared container or its home volume", async () => {
  await withTempDir(async (dir) => {
    const workspaceDir = join(dir, "workspace");
    const home = join(dir, "home");
    const paseoHome = join(dir, "paseo");
    await mkdir(workspaceDir);
    await mkdir(home);
    await mkdir(paseoHome);
    const fake = createFakeDocker();
    const manager = new ContainerManager({
      downloads: allowAllDownloads,
      host: host(home),
      log: () => {},
      paseoHome,
    });
    const sharedSettings = {
      ...settings,
      shared: { folders: [workspaceDir] },
    };
    const target = resolveContainerTarget(
      {
        id: "ws-shared",
        cwd: workspaceDir,
        metadata: { "container-workspaces.container": { mode: "shared" } },
      },
      {
        settings: sharedSettings,
        mode: "shared",
        untrusted: false,
        worktreesRoot: join(paseoHome, "worktrees"),
        sharedFolders: sharedSettings.shared.folders,
        paseoHome,
        paseoHomeHash: paseoHomeLabel(paseoHome),
      },
    );
    await manager.ensureTarget(target, { docker: fake.docker, settings: sharedSettings });
    const sharedName = sharedContainerName(paseoHomeLabel(paseoHome));
    const sharedVolume = sharedVolumeName(paseoHomeLabel(paseoHome));
    assert.ok(fake.state.containers.has(sharedName));
    assert.ok(fake.state.volumes.has(sharedVolume));

    const result = await manager.cleanupOrphans(
      async () => ({ status: "missing" }),
      fake.docker,
      async () => ({ status: "missing" }),
    );
    assert.deepEqual(result.removedContainers, []);
    assert.deepEqual(result.removedVolumes, []);
    assert.ok(fake.state.containers.has(sharedName));
    assert.ok(fake.state.volumes.has(sharedVolume));
  });
});

test("the turn-off setting does not change the container fingerprint", async () => {
  await withTempDir(async (dir) => {
    const workspaceDir = join(dir, "workspace");
    const home = join(dir, "home");
    await mkdir(workspaceDir);
    await mkdir(home);
    const fake = createFakeDocker();
    const manager = new ContainerManager({
      downloads: allowAllDownloads,
      host: host(home),
      log: () => {},
    });
    const workspace = { id: "ws-fingerprint", cwd: workspaceDir };
    const first = await manager.ensure(workspace, { docker: fake.docker, settings });
    assert.equal(first.created, true);
    const callsBefore = fake.calls.length;
    const second = await manager.ensure(workspace, {
      docker: fake.docker,
      settings: { ...settings, turnOffBehavior: "delete" },
    });
    assert.equal(second.created, false);
    assert.equal(second.recreated, false);
    assert.equal(
      fake.calls.slice(callsBefore).some((call) => call.args[0] === "run" && call.args.includes("--name")),
      false,
    );
  });
});

test("cleanupOrphans only touches containers and volumes from its own Paseo home", async () => {
  await withTempDir(async (dir) => {
    const workspaceDir = join(dir, "workspace");
    const hostHome = join(dir, "home");
    const homeA = join(dir, "paseo-home-a");
    const homeB = join(dir, "paseo-home-b");
    await mkdir(workspaceDir);
    await mkdir(hostHome);
    await mkdir(homeA);
    await mkdir(homeB);
    const fake = createFakeDocker();
    const managerA = new ContainerManager({ downloads: allowAllDownloads, host: host(hostHome), log: () => {}, paseoHome: homeA });
    const managerB = new ContainerManager({ downloads: allowAllDownloads, host: host(hostHome), log: () => {}, paseoHome: homeB });
    await managerA.ensure({ id: "ws-a", cwd: workspaceDir }, { docker: fake.docker, settings });
    await managerB.ensure({ id: "ws-b", cwd: workspaceDir }, { docker: fake.docker, settings });

    const labelsA = fake.state.containers.get(containerName("ws-a"))?.labels;
    const labelsB = fake.state.containers.get(containerName("ws-b"))?.labels;
    assert.ok(labelsA?.[HOME_LABEL]);
    assert.ok(labelsB?.[HOME_LABEL]);
    assert.notEqual(labelsA?.[HOME_LABEL], labelsB?.[HOME_LABEL]);
    assert.equal(
      fake.state.volumes.get(volumeName("ws-a"))?.labels[HOME_LABEL],
      labelsA?.[HOME_LABEL],
    );

    const result = await managerA.cleanupOrphans(async () => ({ status: "missing" } as const), fake.docker);
    assert.deepEqual(result.removedContainers, [containerName("ws-a")]);
    assert.deepEqual(result.removedVolumes, [volumeName("ws-a")]);
    assert.ok(fake.state.containers.has(containerName("ws-b")));
    assert.ok(fake.state.volumes.has(volumeName("ws-b")));
  });
});

test("pull layer progress reads docker pull output and falls back to plain text", () => {
  const lines: string[] = [];
  for (let index = 0; index < 12; index += 1) {
    const id = index.toString(16).padStart(12, "a");
    lines.push(`${id}: Pulling fs layer`);
  }
  for (let index = 0; index < 7; index += 1) {
    const id = index.toString(16).padStart(12, "a");
    lines.push(`${id}: Pull complete`);
  }
  const output = lines.join("\r\n");
  assert.deepEqual(pullLayerProgress(output), { done: 7, total: 12 });
  assert.equal(pullProgressMessage(output), "Downloading image: 7 of 12 layers");
  assert.equal(pullLayerProgress("Pulling from library/node\nDigest: sha256:abc"), null);
  assert.equal(pullProgressMessage("Pulling from library/node\n"), "Downloading image...");
});

test("ensure reports download, build and start progress and clears it when done", async () => {
  await withTempDir(async (dir) => {
    const workspaceDir = join(dir, "workspace");
    const home = join(dir, "home");
    const failureDir = join(dir, "failures");
    await mkdir(workspaceDir);
    await mkdir(home);
    const fake = createFakeDocker();
    fake.state.images.delete(settings.image);
    const layers = Array.from({ length: 12 }, (_, index) => {
      const id = index.toString(16).padStart(12, "b");
      return `${id}: ${index < 7 ? "Pull complete" : "Downloading"}`;
    });
    fake.state.pullOutput = layers.join("\n");
    let releasePull!: () => void;
    fake.state.pullGate = new Promise<void>((resolvePromise) => {
      releasePull = resolvePromise;
    });
    let pullStarted!: () => void;
    const pullStartedPromise = new Promise<void>((resolvePromise) => {
      pullStarted = resolvePromise;
    });
    fake.state.onPull = () => pullStarted();
    const manager = new ContainerManager({
      downloads: allowAllDownloads,
      host: host(home),
      failureDir,
      log: () => {},
    });
    const workspace = { id: "ws-progress", cwd: workspaceDir };
    const ensure = manager.ensure(workspace, { docker: fake.docker, settings });
    await pullStartedPromise;
    await waitFor(
      () =>
        manager.preparation(workspace.id)?.message ===
        "Downloading image: 7 of 12 layers",
    );
    const progressFile = join(failureDir, `${containerName(workspace.id)}.txt`);
    let progressContent = "";
    const progressDeadline = Date.now() + 1000;
    while (Date.now() < progressDeadline) {
      progressContent = await readFile(progressFile, "utf8").catch(() => "");
      if (progressContent.includes("7 of 12 layers")) break;
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 5));
    }
    assert.match(progressContent, /^progress: Downloading image: 7 of 12 layers$/m);
    releasePull();
    await ensure;
    assert.equal(manager.preparation(workspace.id), null);

    const buildDir = join(dir, "build");
    await mkdir(join(buildDir, ".paseo"), { recursive: true });
    await writeFile(
      join(buildDir, ".paseo", "container.json"),
      JSON.stringify({ dockerfile: "Dockerfile" }),
    );
    await writeFile(join(buildDir, "Dockerfile"), "FROM example:1\n");
    let releaseBuild!: () => void;
    fake.state.buildGate = new Promise<void>((resolvePromise) => {
      releaseBuild = resolvePromise;
    });
    let buildStarted!: () => void;
    const buildStartedPromise = new Promise<void>((resolvePromise) => {
      buildStarted = resolvePromise;
    });
    fake.state.onBuild = () => buildStarted();
    const buildWorkspace = { id: "ws-build-progress", cwd: buildDir };
    const buildEnsure = manager.ensure(buildWorkspace, { docker: fake.docker, settings });
    await buildStartedPromise;
    await waitFor(
      () => manager.preparation(buildWorkspace.id)?.message === "Building image...",
    );
    releaseBuild();
    await buildEnsure;
    assert.equal(manager.preparation(buildWorkspace.id), null);

    const name = containerName(workspace.id);
    fake.state.containers.get(name)!.running = false;
    let releaseStart!: () => void;
    const startGate = new Promise<void>((resolvePromise) => {
      releaseStart = resolvePromise;
    });
    let startStarted!: () => void;
    const startStartedPromise = new Promise<void>((resolvePromise) => {
      startStarted = resolvePromise;
    });
    const gatedDocker = new DockerCli("/usr/local/bin/docker", async (args, options) => {
      if (args[0] === "start") {
        startStarted();
        await startGate;
      }
      return fake.docker.runner(args, options);
    });
    const startEnsure = manager.ensure(workspace, { docker: gatedDocker, settings });
    await startStartedPromise;
    await waitFor(
      () => manager.preparation(workspace.id)?.message === "Starting container...",
    );
    releaseStart();
    await startEnsure;
    assert.equal(manager.preparation(workspace.id), null);
  });
});

test("cancelling a preparation cleans up created resources and a new ensure waits then starts", async () => {
  await withTempDir(async (dir) => {
    const workspaceDir = join(dir, "workspace");
    const home = join(dir, "home");
    const failureDir = join(dir, "failures");
    await mkdir(workspaceDir);
    await mkdir(home);
    const fake = createFakeDocker();
    fake.state.images.delete(settings.image);
    let releasePull!: () => void;
    fake.state.pullGate = new Promise<void>((resolvePromise) => {
      releasePull = resolvePromise;
    });
    let pullStarted!: () => void;
    const pullStartedPromise = new Promise<void>((resolvePromise) => {
      pullStarted = resolvePromise;
    });
    fake.state.onPull = () => pullStarted();
    const manager = new ContainerManager({
      downloads: allowAllDownloads,
      host: host(home),
      failureDir,
      log: () => {},
    });
    const workspace = { id: "ws-cancel", cwd: workspaceDir };
    const target = resolveContainerTarget(workspace, { settings });
    const first = manager.ensure(workspace, { docker: fake.docker, settings });
    const firstRejected = assert.rejects(first, /cancelled/);
    await pullStartedPromise;
    await manager.cancelPreparation(target);
    const second = manager.ensure(workspace, { docker: fake.docker, settings });
    releasePull();
    await firstRejected;
    const result = await second;
    assert.equal(result.created, true);
    assert.ok(fake.state.containers.has(containerName(workspace.id)));
    assert.equal(manager.preparation(workspace.id), null);
  });
});

test("cancelling a preparation aborts a Dockerfile build", async () => {
  await withTempDir(async (dir) => {
    const workspaceDir = join(dir, "workspace");
    const home = join(dir, "home");
    await mkdir(join(workspaceDir, ".paseo"), { recursive: true });
    await mkdir(home);
    await writeFile(
      join(workspaceDir, ".paseo", "container.json"),
      JSON.stringify({ dockerfile: "Dockerfile" }),
    );
    await writeFile(join(workspaceDir, "Dockerfile"), "FROM example:1\n");
    const fake = createFakeDocker();
    let releaseBuild!: () => void;
    fake.state.buildGate = new Promise<void>((resolvePromise) => {
      releaseBuild = resolvePromise;
    });
    let buildStarted!: () => void;
    const buildStartedPromise = new Promise<void>((resolvePromise) => {
      buildStarted = resolvePromise;
    });
    fake.state.onBuild = () => buildStarted();
    const manager = new ContainerManager({
      downloads: allowAllDownloads,
      host: host(home),
      log: () => {},
    });
    const workspace = { id: "ws-abort-build", cwd: workspaceDir };
    const target = resolveContainerTarget(workspace, { settings });
    const ensure = manager.ensure(workspace, { docker: fake.docker, settings });
    const rejected = assert.rejects(ensure, /cancelled/);
    await buildStartedPromise;
    await manager.cancelPreparation(target);
    await rejected;
    assert.equal(fake.state.containers.has(containerName(workspace.id)), false);
    assert.equal(fake.state.volumes.has(volumeName(workspace.id)), false);
    releaseBuild();
  });
});

test("removing a target and disposing the manager abort an in-flight pull", async () => {
  await withTempDir(async (dir) => {
    const workspaceDir = join(dir, "workspace");
    const home = join(dir, "home");
    await mkdir(workspaceDir);
    await mkdir(home);
    const fake = createFakeDocker();
    fake.state.images.delete(settings.image);
    let releasePull!: () => void;
    fake.state.pullGate = new Promise<void>((resolvePromise) => {
      releasePull = resolvePromise;
    });
    let pullStarted!: () => void;
    const pullStartedPromise = new Promise<void>((resolvePromise) => {
      pullStarted = resolvePromise;
    });
    fake.state.onPull = () => pullStarted();
    const manager = new ContainerManager({
      downloads: allowAllDownloads,
      host: host(home),
      log: () => {},
    });
    const workspace = { id: "ws-abort-remove", cwd: workspaceDir };
    const ensure = manager.ensure(workspace, { docker: fake.docker, settings });
    const rejected = assert.rejects(ensure, /cancelled/);
    await pullStartedPromise;
    await manager.remove(workspace.id, fake.docker);
    await rejected;
    assert.equal(fake.state.containers.size, 0);
    assert.equal(fake.state.volumes.size, 0);
    releasePull();

    const disposeDir = join(dir, "dispose-workspace");
    await mkdir(disposeDir);
    const disposeEnsure = manager.ensure(
      { id: "ws-abort-dispose", cwd: disposeDir },
      { docker: fake.docker, settings },
    );
    const disposeRejected = assert.rejects(disposeEnsure, /cancelled/);
    await pullStartedPromise;
    manager.dispose();
    await disposeRejected;
    assert.equal(fake.state.containers.size, 0);
    assert.equal(fake.state.volumes.size, 0);
    releasePull();
  });
});

test("a failure after creating the container removes the new container and home", async () => {
  await withTempDir(async (dir) => {
    const workspaceDir = join(dir, "workspace");
    const home = join(dir, "home");
    await mkdir(workspaceDir);
    await mkdir(home);
    const fake = createFakeDocker();
    const failingDocker = new DockerCli("/usr/local/bin/docker", async (args, options) => {
      if (
        args[0] === "exec" &&
        args[2] === "sh" &&
        args[3] === "-c" &&
        args[4] === WRITE_PATH_PROFILE_SCRIPT
      ) {
        return { stdout: "", stderr: "write profile failed", exitCode: 1 };
      }
      return fake.docker.runner(args, options);
    });
    const manager = new ContainerManager({
      downloads: allowAllDownloads,
      host: host(home),
      failureDir: join(dir, "failures"),
      log: () => {},
    });
    const workspace = { id: "ws-profile-fail", cwd: workspaceDir };
    await assert.rejects(
      manager.ensure(workspace, { docker: failingDocker, settings }),
      /Failed to set the image PATH/,
    );
    assert.equal(fake.state.containers.has(containerName(workspace.id)), false);
    assert.equal(fake.state.volumes.has(volumeName(workspace.id)), false);
  });
});

test("cancelling during container creation removes the new container and its new home", async () => {
  await withTempDir(async (dir) => {
    const workspaceDir = join(dir, "workspace");
    const home = join(dir, "home");
    await mkdir(workspaceDir);
    await mkdir(home);
    const fake = createFakeDocker();
    let releaseRun!: () => void;
    const runGate = new Promise<void>((resolvePromise) => {
      releaseRun = resolvePromise;
    });
    let runStarted!: () => void;
    const runStartedPromise = new Promise<void>((resolvePromise) => {
      runStarted = resolvePromise;
    });
    const gatedDocker = new DockerCli("/usr/local/bin/docker", async (args, options) => {
      if (args[0] === "run" && args.includes("--name")) {
        runStarted();
        await runGate;
      }
      return fake.docker.runner(args, options);
    });
    const manager = new ContainerManager({
      downloads: allowAllDownloads,
      host: host(home),
      log: () => {},
    });
    const workspace = { id: "ws-cancel-create", cwd: workspaceDir };
    const target = resolveContainerTarget(workspace, { settings });
    const ensure = manager.ensure(workspace, { docker: gatedDocker, settings });
    await runStartedPromise;
    await manager.cancelPreparation(target);
    releaseRun();
    await assert.rejects(ensure, /cancelled/);
    assert.equal(fake.state.containers.has(containerName(workspace.id)), false);
    assert.equal(fake.state.volumes.has(volumeName(workspace.id)), false);
  });
});

test("only our own idle processes count as idle, matching program and arguments exactly", () => {
  assert.equal(isIdleContainerProcess(""), true);
  assert.equal(isIdleContainerProcess("/sbin/docker-init -- sleep infinity"), true);
  assert.equal(isIdleContainerProcess("sleep infinity"), true);
  assert.equal(isIdleContainerProcess("/paseo/codex exec-server --listen ws://0.0.0.0:48765"), true);
  assert.equal(isIdleContainerProcess("bash -c npm run build && sleep infinity"), false);
  assert.equal(isIdleContainerProcess("bash -c sleep infinity"), false);
  assert.equal(isIdleContainerProcess("setsid -w bash -c cat docker-entrypoint.sh | sh"), false);
  assert.equal(isIdleContainerProcess("vim docker-entrypoint.sh"), false);
  assert.equal(isIdleContainerProcess("sleep infinity --extra"), false);
  assert.equal(isIdleContainerProcess("node server.js"), false);
  assert.equal(isIdleContainerProcess("/sbin/docker-init -- bash"), false);
});

test("concurrent first containers tolerate a network created at the same time", async () => {
  await withTempDir(async (dir) => {
    const home = join(dir, "home");
    await mkdir(home);
    const fake = createFakeDocker();
    fake.state.networks.clear();
    const runner = fake.docker.runner;
    let missingInspections = 0;
    let networkCreateAttempts = 0;
    let releaseInspections!: () => void;
    const inspectionsGate = new Promise<void>((resolvePromise) => {
      releaseInspections = resolvePromise;
    });
    const racedDocker = new DockerCli("/usr/local/bin/docker", async (args, options) => {
      if (args[0] === "network" && args[1] === "inspect") {
        const result = await runner(args, options);
        if (result.exitCode !== 0) {
          missingInspections += 1;
          if (missingInspections === 3) releaseInspections();
          await inspectionsGate;
        }
        return result;
      }
      if (args[0] === "network" && args[1] === "create") {
        networkCreateAttempts += 1;
        if (fake.state.networks.has(args[args.length - 1]!)) {
          return {
            stdout: "",
            stderr: `Error response from daemon: network with name ${args[args.length - 1]} already exists`,
            exitCode: 1,
          };
        }
      }
      return runner(args, options);
    });
    const manager = new ContainerManager({ downloads: allowAllDownloads, host: host(home), log: () => {} });
    const results = await Promise.allSettled(
      [1, 2, 3].map(async (index) => {
        const workspaceDir = join(dir, `workspace-${index}`);
        await mkdir(workspaceDir, { recursive: true });
        return manager.ensure(
          { id: `ws-network-${index}`, cwd: workspaceDir },
          { docker: racedDocker, settings },
        );
      }),
    );
    assert.deepEqual(
      results.map((result) => result.status),
      ["fulfilled", "fulfilled", "fulfilled"],
    );
    assert.equal(fake.state.networks.size, 1);
    assert.equal(missingInspections, 3);
    assert.equal(networkCreateAttempts, 3);
  });
});

test("fake docker network and inspect helpers stay consistent", async () => {
  const state = createFakeState();
  const fake = createFakeDocker(state);
  const result = await fake.docker.run(["network", "inspect", "paseo-container-workspaces"]);
  assert.equal(result.exitCode, 0);
  const parsed = JSON.parse(result.stdout);
  assert.equal(parsed[0].Labels[CONTAINER_LABEL], "1");
});

test("DockerCli can be constructed around a fake runner", async () => {
  const docker = new DockerCli("/usr/local/bin/docker", async (args) => ({
    stdout: args.join(","),
    stderr: "",
    exitCode: 0,
  }));
  assert.equal(await docker.runOrThrow(["ps", "-a"]), "ps,-a");
});

test("ensure keeps a busy container and recreates it when idle later", async () => {
  await withTempDir(async (dir) => {
    const workspaceDir = join(dir, "workspace");
    const home = join(dir, "home");
    await mkdir(workspaceDir);
    await mkdir(home);
    const messages: string[] = [];
    const fake = createFakeDocker();
    const manager = new ContainerManager({ downloads: allowAllDownloads,
      host: host(home),
      log: (message) => messages.push(message),
    });
    const workspace = { id: "ws-busy", cwd: workspaceDir };
    await manager.ensure(workspace, { docker: fake.docker, settings });
    fake.state.processes.push({ pid: 42, args: "npm run dev" });

    fake.state.images.add("repo/image:2");
    await mkdir(join(workspaceDir, ".paseo"));
    await writeFile(
      join(workspaceDir, ".paseo", "container.json"),
      JSON.stringify({ image: "repo/image:2" }),
    );
    const kept = await manager.ensure(workspace, {
      docker: fake.docker,
      settings,
    });
    assert.equal(kept.created, false);
    assert.equal(kept.recreated, false);
    assert.equal(kept.pending, true);
    assert.equal(fake.calls.filter((call) => call.args[0] === "run" && call.args.includes("--name")).length, 1);
    assert.ok(messages.some((message) => /applies later|keeping/i.test(message)));

    fake.state.processes = [
      { pid: 1, args: "/sbin/docker-init -- sleep infinity" },
      { pid: 7, args: "sleep infinity" },
      { pid: 55, args: "/paseo/codex exec-server --listen ws://0.0.0.0:48765" },
    ];
    const recreated = await manager.ensure(workspace, {
      docker: fake.docker,
      settings,
    });
    assert.equal(recreated.recreated, true);
    const runCalls = fake.calls.filter((call) => call.args[0] === "run" && call.args.includes("--name"));
    assert.equal(runCalls.length, 2);
  });
});

test("ensure records preparation failures per container and clears them on the next ensure", async () => {
  await withTempDir(async (dir) => {
    const workspaceDir = join(dir, "workspace");
    const home = join(dir, "home");
    const failureDir = join(dir, "failures");
    await mkdir(workspaceDir);
    await mkdir(home);
    await mkdir(join(workspaceDir, ".paseo"));
    const containerJson = join(workspaceDir, ".paseo", "container.json");
    await writeFile(containerJson, "{ broken");
    const fake = createFakeDocker();
    const manager = new ContainerManager({ downloads: allowAllDownloads,
      host: host(home),
      failureDir,
      log: () => {},
    });
    const workspace = { id: "ws-fail", cwd: workspaceDir };
    await assert.rejects(
      manager.ensure(workspace, { docker: fake.docker, settings }),
      /Invalid/,
    );
    const failureFile = join(failureDir, `${containerName("ws-fail")}.txt`);
    assert.match(await readFile(failureFile, "utf8"), /Invalid/);

    await writeFile(failureFile, "stale failure\n");
    await writeFile(containerJson, JSON.stringify({ image: "example/image:2" }));
    const result = await manager.ensure(workspace, { docker: fake.docker, settings });
    assert.equal(result.created, true);
    const exists = await stat(failureFile).then(
      () => true,
      () => false,
    );
    assert.equal(exists, false);
  });
});

async function pathExists(path: string): Promise<boolean> {
  return stat(path).then(
    () => true,
    () => false,
  );
}

test("remove deletes the workspace failure file even when no container exists", async () => {
  await withTempDir(async (dir) => {
    const failureDir = join(dir, "failures");
    const fake = createFakeDocker();
    const manager = new ContainerManager({ downloads: allowAllDownloads,
      host: host(join(dir, "home")),
      failureDir,
      log: () => {},
    });
    const workspaceId = "ws-never-existed";
    const failureFile = join(failureDir, `${containerName(workspaceId)}.txt`);
    await mkdir(failureDir, { recursive: true });
    await writeFile(failureFile, "pull failed\n");

    const removed = await manager.remove(workspaceId, fake.docker);
    assert.deepEqual(removed, { removedContainer: false, removedVolume: false });
    assert.equal(await pathExists(failureFile), false);

    await mkdir(failureFile);
    const again = await manager.remove(workspaceId, fake.docker);
    assert.deepEqual(again, { removedContainer: false, removedVolume: false });
  });
});

test("a late ensure failure after remove does not recreate the failure file", async () => {
  await withTempDir(async (dir) => {
    const workspaceDir = join(dir, "workspace");
    const home = join(dir, "home");
    const failureDir = join(dir, "failures");
    await mkdir(workspaceDir);
    await mkdir(home);
    const fake = createFakeDocker();
    let releasePull!: () => void;
    const pullGate = new Promise<void>((resolvePromise) => {
      releasePull = resolvePromise;
    });
    let pullStarted!: () => void;
    const pullStartedPromise = new Promise<void>((resolvePromise) => {
      pullStarted = resolvePromise;
    });
    const docker = new DockerCli("/usr/local/bin/docker", async (args, options) => {
      if (args[0] === "pull") {
        pullStarted();
        await pullGate;
        return { stdout: "", stderr: "pull failed", exitCode: 1 };
      }
      return fake.docker.runner(args, options);
    });
    const manager = new ContainerManager({ downloads: allowAllDownloads, host: host(home), failureDir, log: () => {} });
    const workspace = { id: "ws-late-failure", cwd: workspaceDir };
    const ensurePromise = manager.ensure(workspace, { docker, settings });
    await pullStartedPromise;
    await manager.remove(workspace.id, docker);
    releasePull();
    await assert.rejects(ensurePromise, /pull failed/);
    const failureFile = join(failureDir, `${containerName(workspace.id)}.txt`);
    assert.equal(await pathExists(failureFile), false);
    assert.equal(fake.state.containers.size, 0);
    assert.equal(fake.state.volumes.size, 0);
  });
});

test("a late ensure success after remove does not leave a container or volume behind", async () => {
  await withTempDir(async (dir) => {
    const workspaceDir = join(dir, "workspace");
    const home = join(dir, "home");
    const failureDir = join(dir, "failures");
    await mkdir(workspaceDir);
    await mkdir(home);
    const fake = createFakeDocker();
    let releaseRun!: () => void;
    const runGate = new Promise<void>((resolvePromise) => {
      releaseRun = resolvePromise;
    });
    let runStarted!: () => void;
    const runStartedPromise = new Promise<void>((resolvePromise) => {
      runStarted = resolvePromise;
    });
    const docker = new DockerCli("/usr/local/bin/docker", async (args, options) => {
      if (args[0] === "run" && args.includes("--name")) {
        runStarted();
        await runGate;
      }
      return fake.docker.runner(args, options);
    });
    const manager = new ContainerManager({ downloads: allowAllDownloads, host: host(home), failureDir, log: () => {} });
    const workspace = { id: "ws-late-success", cwd: workspaceDir };
    const ensurePromise = manager.ensure(workspace, { docker, settings });
    await runStartedPromise;
    await manager.remove(workspace.id, docker);
    releaseRun();
    await assert.rejects(ensurePromise, /cancelled/);
    assert.equal(fake.state.containers.has(containerName(workspace.id)), false);
    assert.equal(fake.state.volumes.has(volumeName(workspace.id)), false);
    const failureFile = join(failureDir, `${containerName(workspace.id)}.txt`);
    assert.equal(await pathExists(failureFile), false);
  });
});

test("cleanupOrphans deletes failure files only for missing or archived workspaces", async () => {
  await withTempDir(async (dir) => {
    const workspaceDir = join(dir, "workspace");
    const home = join(dir, "home");
    const failureDir = join(dir, "failures");
    await mkdir(workspaceDir);
    await mkdir(home);
    await mkdir(join(workspaceDir, ".paseo"));
    await writeFile(join(workspaceDir, ".paseo", "container.json"), "{ broken");
    const fake = createFakeDocker();
    const manager = new ContainerManager({ downloads: allowAllDownloads, host: host(home), failureDir, log: () => {} });
    for (const id of ["ws-active", "ws-archived", "ws-missing", "ws-error"]) {
      await assert.rejects(
        manager.ensure({ id, cwd: workspaceDir }, { docker: fake.docker, settings }),
        /Invalid/,
      );
    }
    const unknownFile = join(failureDir, `${containerName("ws-unknown")}.txt`);
    await writeFile(unknownFile, "no workspace header\n");
    await manager.cleanupOrphans(async (id) => {
      if (id === "ws-active") return { status: "active" } as const;
      if (id === "ws-archived") return { status: "archived" } as const;
      if (id === "ws-missing") return { status: "missing" } as const;
      throw new Error("lookup failed");
    }, fake.docker);
    const fileFor = (id: string) => join(failureDir, `${containerName(id)}.txt`);
    assert.equal(await pathExists(fileFor("ws-missing")), false);
    assert.equal(await pathExists(fileFor("ws-archived")), false);
    assert.equal(await pathExists(fileFor("ws-active")), true);
    assert.equal(await pathExists(fileFor("ws-error")), true);
    assert.equal(await pathExists(unknownFile), true);
  });
});

test("ensure refuses invalid stored memory before any Docker call", async () => {
  await withTempDir(async (dir) => {
    const workspaceDir = join(dir, "workspace");
    const home = join(dir, "home");
    const failureDir = join(dir, "failures");
    await mkdir(workspaceDir);
    await mkdir(home);
    for (const memory of ["tanta", "", "0", "0g", "255m"]) {
      const fake = createFakeDocker();
      const manager = new ContainerManager({ downloads: allowAllDownloads,
        host: host(home),
        failureDir,
        log: () => {},
      });
      await assert.rejects(
        manager.ensure(
          { id: `ws-bad-memory-${memory}`, cwd: workspaceDir },
          { docker: fake.docker, settings: { ...settings, memory } },
        ),
        (error: unknown) =>
          error instanceof Error && error.message === MEMORY_ERROR_MESSAGE,
      );
      assert.equal(fake.calls.length, 0);
      const failureFile = join(
        failureDir,
        `${containerName(`ws-bad-memory-${memory}`)}.txt`,
      );
      assert.match(await readFile(failureFile, "utf8"), /at least 256m/);
    }
  });
});


test("fake Docker rejects the wrong volume name template", async () => {
  const fake = createFakeDocker();
  const result = await fake.docker.run(["volume", "ls", "--format", "{{.Names}}"]);
  assert.notEqual(result.exitCode, 0);
  assert.match(result.stderr, /template parsing error/);
});


test("ensure writes a downloading marker while pulling and clears it when done", async () => {
  await withTempDir(async (dir) => {
    const workspaceDir = join(dir, "workspace");
    const home = join(dir, "home");
    const failureDir = join(dir, "failures");
    await mkdir(workspaceDir);
    await mkdir(home);
    const fake = createFakeDocker();
    fake.state.images.delete(settings.image);
    let releasePull!: () => void;
    fake.state.pullGate = new Promise<void>((resolvePromise) => {
      releasePull = resolvePromise;
    });
    let pullStarted!: () => void;
    const started = new Promise<void>((resolvePromise) => {
      pullStarted = resolvePromise;
    });
    fake.state.onPull = () => pullStarted();
    const manager = new ContainerManager({ downloads: allowAllDownloads,
      host: host(home),
      failureDir,
      log: () => {},
    });
    const workspace = { id: "ws-download", cwd: workspaceDir };
    const ensure = manager.ensure(workspace, { docker: fake.docker, settings });
    await started;
    const failureFile = join(failureDir, `${containerName(workspace.id)}.txt`);
    const deadline = Date.now() + 1000;
    while (Date.now() < deadline) {
      const content = await readFile(failureFile, "utf8").catch(() => "");
      if (isDownloadingContent(content)) break;
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 10));
    }
    const progress = await readFile(failureFile, "utf8");
    assert.match(progress, /^progress: Downloading image\.\.\.$/m);
    assert.equal(isDownloadingContent(progress), true);
    assert.equal(manager.isDownloadingContainer(containerName(workspace.id)), true);
    releasePull();
    await ensure;
    assert.equal(manager.isDownloadingContainer(containerName(workspace.id)), false);
    assert.equal(await pathExists(failureFile), false);
  });
});

test("a Dockerfile build writes progress before and during the build and clears it when done", async () => {
  await withTempDir(async (dir) => {
    const workspaceDir = join(dir, "workspace");
    const home = join(dir, "home");
    const failureDir = join(dir, "failures");
    await mkdir(join(workspaceDir, ".paseo"), { recursive: true });
    await mkdir(home);
    await writeFile(
      join(workspaceDir, ".paseo", "container.json"),
      JSON.stringify({ dockerfile: "Dockerfile" }),
    );
    await writeFile(join(workspaceDir, "Dockerfile"), "FROM example:1\n");
    const fake = createFakeDocker();
    let releaseBuild!: () => void;
    fake.state.buildGate = new Promise<void>((resolvePromise) => {
      releaseBuild = resolvePromise;
    });
    let buildStarted!: () => void;
    const started = new Promise<void>((resolvePromise) => {
      buildStarted = resolvePromise;
    });
    fake.state.onBuild = () => buildStarted();
    const manager = new ContainerManager({
      downloads: allowAllDownloads,
      host: host(home),
      failureDir,
      log: () => {},
    });
    const workspace = { id: "ws-build-progress", cwd: workspaceDir };
    const ensure = manager.ensure(workspace, { docker: fake.docker, settings });
    await started;
    const failureFile = join(failureDir, `${containerName(workspace.id)}.txt`);
    const deadline = Date.now() + 1000;
    while (Date.now() < deadline) {
      const content = await readFile(failureFile, "utf8").catch(() => "");
      if (content) break;
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 10));
    }
    const progress = await readFile(failureFile, "utf8");
    assert.match(progress, /^progress: Building image\.\.\.$/m);
    assert.equal(isDownloadingContent(progress), true);
    assert.equal(manager.isDownloadingContainer(containerName(workspace.id)), true);
    releaseBuild();
    await ensure;
    assert.equal(manager.isDownloadingContainer(containerName(workspace.id)), false);
    assert.equal(await pathExists(failureFile), false);
  });
});

test("plain image download errors explain Docker's reasons as sentences", () => {
  assert.match(
    plainImageDownloadError(
      "bad/image:1",
      "Error response from daemon: pull access denied for bad/image, repository does not exist or may require 'docker login'",
    ),
    /^Docker could not download image "bad\/image:1": access was denied/,
  );
  assert.match(
    plainImageDownloadError("gone:1", "manifest for gone:1 not found: manifest unknown"),
    /could not find image "gone:1"/,
  );
  assert.equal(
    plainImageDownloadError("Bad Image", "Error response from daemon: invalid reference format"),
    '"Bad Image" is not a valid image name.',
  );
  assert.match(
    plainImageDownloadError("app:1", "Get https://registry-1.docker.io: dial tcp: no such host"),
    /could not reach the registry/,
  );
  assert.doesNotMatch(
    plainImageDownloadError("app:1", "Error response from daemon: manifest unknown"),
    /Error response from daemon/,
  );
});

test("a failed repository Dockerfile build reports the useful build output", async () => {
  await withTempDir(async (dir) => {
    const workspaceDir = join(dir, "workspace");
    const home = join(dir, "home");
    const failureDir = join(dir, "failures");
    await mkdir(workspaceDir);
    await mkdir(home);
    await mkdir(join(workspaceDir, ".paseo"));
    await writeFile(
      join(workspaceDir, ".paseo", "container.json"),
      JSON.stringify({ dockerfile: "Dockerfile" }),
    );
    await writeFile(join(workspaceDir, "Dockerfile"), "FROM example:1\n");
    const fake = createFakeDocker();
    fake.state.failBuild =
      "Step 1/2 : FROM example:1\nStep 2/2 : RUN bad-command\nERROR: failed to solve: process did not complete";
    const manager = new ContainerManager({ downloads: allowAllDownloads,
      host: host(home),
      failureDir,
      log: () => {},
    });
    await assert.rejects(
      manager.ensure({ id: "ws-build-fail", cwd: workspaceDir }, { docker: fake.docker, settings }),
      (error: Error) => {
        assert.match(error.message, /Docker could not build the repository image/);
        assert.doesNotMatch(error.message, /download image/i);
        assert.match(error.message, /Step 1\/2/);
        assert.match(error.message, /ERROR: failed to solve: process did not complete/);
        return true;
      },
    );
    const failure = await readFile(
      join(failureDir, `${containerName("ws-build-fail")}.txt`),
      "utf8",
    );
    assert.match(failure, /Docker could not build the repository image/);
    assert.doesNotMatch(failure, /download image/i);
  });
});

test("ensure refuses a missing image or Dockerfile without approval and makes no download", async () => {
  await withTempDir(async (dir) => {
    const home = join(dir, "home");
    await mkdir(home);
    const fake = createFakeDocker();
    fake.state.images.delete(settings.image);
    const manager = new ContainerManager({
      host: host(home),
      failureDir: join(dir, "failures"),
      log: () => {},
    });
    const workspaceDir = join(dir, "workspace");
    await mkdir(workspaceDir);
    await assert.rejects(
      manager.ensure({ id: "ws-refused", cwd: workspaceDir }, { docker: fake.docker, settings }),
      (error: unknown) => {
        assert.ok(error instanceof DownloadNotApprovedError);
        assert.equal(
          error.message,
          'Image "example/image:1" is not on this machine. Open the Container button in this workspace and press Download image.',
        );
        return true;
      },
    );
    assert.equal(
      fake.calls.some((call) => call.args[0] === "pull" || call.args[0] === "build"),
      false,
    );
    assert.equal(fake.state.containers.size, 0);
    assert.equal(fake.state.volumes.size, 0);

    const repo = join(dir, "repo");
    await mkdir(join(repo, ".paseo"), { recursive: true });
    await writeFile(
      join(repo, ".paseo", "container.json"),
      JSON.stringify({ dockerfile: "Dockerfile" }),
    );
    await writeFile(join(repo, "Dockerfile"), "FROM example:1\n");
    await assert.rejects(
      manager.ensure({ id: "ws-build-refused", cwd: repo }, { docker: fake.docker, settings }),
      (error: unknown) => {
        assert.ok(error instanceof DownloadNotApprovedError);
        assert.match(error.message, /press Build image\./);
        return true;
      },
    );
    assert.equal(fake.calls.some((call) => call.args[0] === "build"), false);
    assert.equal(fake.state.containers.size, 0);
  });
});

test("an old container keeps working, and is started if stopped, when an image change fails", async () => {
  await withTempDir(async (dir) => {
    const workspaceDir = join(dir, "workspace");
    const home = join(dir, "home");
    const failureDir = join(dir, "failures");
    await mkdir(workspaceDir);
    await mkdir(home);
    const fake = createFakeDocker();
    fake.state.images.add("image-a");
    const approved = new Set(["image-a"]);
    const downloads = {
      isImageApproved: async (image: string) => approved.has(image),
    };
    const manager = new ContainerManager({
      downloads,
      host: host(home),
      failureDir,
      log: () => {},
    });
    const workspace = { id: "ws-keep", cwd: workspaceDir };
    await manager.ensure(workspace, {
      docker: fake.docker,
      settings: { ...settings, image: "image-a" },
    });
    const name = containerName(workspace.id);
    const original = fake.state.containers.get(name)!;
    const volume = fake.state.volumes.get(volumeName(workspace.id));
    const failureFile = join(failureDir, `${name}.txt`);

    original.running = false;
    const refused = await manager.ensure(workspace, {
      docker: fake.docker,
      settings: { ...settings, image: "image-b" },
    });
    assert.equal(refused.pending, true);
    assert.equal(refused.recreated, false);
    assert.equal(refused.started, true);
    assert.match(refused.pendingReason ?? "", /is not on this machine/);
    assert.equal(fake.state.containers.get(name), original);
    assert.equal(original.image, "image-a");
    assert.equal(original.running, true);
    assert.equal(await pathExists(failureFile), false);
    assert.equal(fake.calls.some((call) => call.args[0] === "rm"), false);
    assert.equal(fake.calls.some((call) => call.args[0] === "pull"), false);

    approved.add("image-c");
    fake.state.failPull = "pull failed";
    original.running = false;
    const failedPull = await manager.ensure(workspace, {
      docker: fake.docker,
      settings: { ...settings, image: "image-c" },
    });
    assert.equal(failedPull.pending, true);
    assert.equal(failedPull.started, true);
    assert.match(failedPull.pendingReason ?? "", /pull failed/);
    assert.equal(fake.state.containers.get(name), original);
    assert.equal(original.image, "image-a");
    assert.equal(original.running, true);
    assert.equal(await pathExists(failureFile), false);
    assert.equal(fake.calls.some((call) => call.args[0] === "rm"), false);

    approved.add("image-d");
    fake.state.failPull = undefined;
    fake.state.failBuild = "build failed";
    await mkdir(join(workspaceDir, ".paseo"), { recursive: true });
    await writeFile(
      join(workspaceDir, ".paseo", "container.json"),
      JSON.stringify({ dockerfile: "Dockerfile" }),
    );
    await writeFile(join(workspaceDir, "Dockerfile"), "FROM example:1\n");
    const buildSpec = await buildContainerSpec(workspace, settings, { host: host(home) });
    approved.add(buildSpec.image);
    const failedBuild = await manager.ensure(workspace, {
      docker: fake.docker,
      settings: { ...settings, image: "image-d" },
    });
    assert.equal(failedBuild.pending, true);
    assert.match(failedBuild.pendingReason ?? "", /build failed/);
    assert.equal(fake.state.containers.get(name), original);
    assert.equal(original.image, "image-a");
    assert.equal(fake.state.volumes.get(volumeName(workspace.id)), volume);
    assert.equal(await pathExists(failureFile), false);
  });
});

test("a memory limit lower than current use or unreadable stays pending and applies later", async () => {
  await withTempDir(async (dir) => {
    const workspaceDir = join(dir, "workspace");
    const home = join(dir, "home");
    await mkdir(workspaceDir);
    await mkdir(home);
    const fake = createFakeDocker();
    const manager = new ContainerManager({
      downloads: allowAllDownloads,
      host: host(home),
      log: () => {},
    });
    const workspace = { id: "ws-memory", cwd: workspaceDir };
    await manager.ensure(workspace, { docker: fake.docker, settings });
    const name = containerName(workspace.id);
    const container = fake.state.containers.get(name)!;
    fake.state.stats.set(name, {
      cpuPercent: 1,
      memoryBytes: 500 * 1024 ** 2,
      memoryLimitBytes: 1024 ** 3,
    });
    const deferred = await manager.ensure(workspace, {
      docker: fake.docker,
      settings: { ...settings, memory: "512m", cpus: 1, pidsLimit: 128 },
    });
    assert.equal(deferred.pending, true);
    assert.equal(deferred.limitsUpdated, true);
    assert.match(
      deferred.pendingReason ?? "",
      /uses 500 MB, the new limit is 512 MB: stop some work or restart the container/,
    );
    assert.equal(container.memoryBytes, 1024 ** 3);
    assert.equal(container.cpus, 1);
    assert.equal(container.pidsLimit, 128);
    assert.equal(container.running, true);

    fake.state.stats.set(name, {
      cpuPercent: 1,
      memoryBytes: 100 * 1024 ** 2,
      memoryLimitBytes: 1024 ** 3,
    });
    const applied = await manager.ensure(workspace, {
      docker: fake.docker,
      settings: { ...settings, memory: "512m", cpus: 1, pidsLimit: 128 },
    });
    assert.notEqual(applied.pending, true);
    assert.equal(applied.limitsUpdated, true);
    assert.equal(container.memoryBytes, 512 * 1024 ** 2);

    fake.state.stats.set(name, {
      cpuPercent: 1,
      memoryBytes: 100 * 1024 ** 2,
      memoryLimitBytes: 512 * 1024 ** 2,
    });
    fake.state.failStats = "stats failed";
    const unreadable = await manager.ensure(workspace, {
      docker: fake.docker,
      settings: { ...settings, memory: "256m" },
    });
    assert.equal(unreadable.pending, true);
    assert.match(unreadable.pendingReason ?? "", /could not be read/);
    assert.equal(container.memoryBytes, 512 * 1024 ** 2);
    assert.equal(container.running, true);
  });
});

test("ensure re-checks that the old container is idle after a long pull", async () => {
  await withTempDir(async (dir) => {
    const workspaceDir = join(dir, "workspace");
    const home = join(dir, "home");
    await mkdir(workspaceDir);
    await mkdir(home);
    const fake = createFakeDocker();
    fake.state.images.add("image-a");
    let releasePull!: () => void;
    fake.state.pullGate = new Promise<void>((resolvePromise) => {
      releasePull = resolvePromise;
    });
    let pullStarted!: () => void;
    const started = new Promise<void>((resolvePromise) => {
      pullStarted = resolvePromise;
    });
    fake.state.onPull = () => pullStarted();
    const manager = new ContainerManager({
      downloads: {
        isImageApproved: async (image) => image === "image-b",
      },
      host: host(home),
      log: () => {},
    });
    const workspace = { id: "ws-idle-recheck", cwd: workspaceDir };
    await manager.ensure(workspace, {
      docker: fake.docker,
      settings: { ...settings, image: "image-a" },
    });
    const name = containerName(workspace.id);
    const original = fake.state.containers.get(name)!;
    const ensure = manager.ensure(workspace, {
      docker: fake.docker,
      settings: { ...settings, image: "image-b" },
    });
    await started;
    fake.state.processes.push({ pid: 77, args: "npm run dev" });
    releasePull();
    const result = await ensure;
    assert.equal(result.pending, true);
    assert.equal(fake.state.containers.get(name), original);
    assert.equal(original.image, "image-a");
    assert.equal(fake.calls.some((call) => call.args[0] === "rm"), false);
  });
});

test("a changed repository Dockerfile asks for build approval again", async () => {
  await withTempDir(async (dir) => {
    const repo = join(dir, "repo");
    const home = join(dir, "home");
    await mkdir(join(repo, ".paseo"), { recursive: true });
    await mkdir(home);
    await writeFile(
      join(repo, ".paseo", "container.json"),
      JSON.stringify({ dockerfile: "Dockerfile" }),
    );
    await writeFile(join(repo, "Dockerfile"), "FROM example:1\n");
    const fake = createFakeDocker();
    const approved = new Set<string>();
    const manager = new ContainerManager({
      downloads: { isImageApproved: async (image) => approved.has(image) },
      host: host(home),
      log: () => {},
    });
    const workspace = { id: "ws-dockerfile", cwd: repo };
    const firstSpec = await buildContainerSpec(workspace, settings, { host: host(home) });
    approved.add(firstSpec.image);
    const first = await manager.ensure(workspace, { docker: fake.docker, settings });
    assert.equal(first.created, true);
    const name = containerName(workspace.id);
    const firstContainer = fake.state.containers.get(name)!;
    assert.equal(firstContainer.image, firstSpec.image);
    assert.equal(fake.calls.filter((call) => call.args[0] === "build").length, 1);

    await writeFile(join(repo, "Dockerfile"), "FROM example:2\n");
    const secondSpec = await buildContainerSpec(workspace, settings, { host: host(home) });
    assert.notEqual(secondSpec.image, firstSpec.image);
    const refused = await manager.ensure(workspace, { docker: fake.docker, settings });
    assert.equal(refused.pending, true);
    assert.match(refused.pendingReason ?? "", /press Build image/);
    assert.equal(fake.state.containers.get(name), firstContainer);
    assert.equal(fake.calls.filter((call) => call.args[0] === "build").length, 1);

    approved.add(secondSpec.image);
    const second = await manager.ensure(workspace, { docker: fake.docker, settings });
    assert.equal(second.recreated, true);
    assert.equal(fake.state.containers.get(name)?.image, secondSpec.image);
    assert.equal(fake.calls.filter((call) => call.args[0] === "build").length, 2);
  });
});

test("a broken downloads file approves no image download", async () => {
  await withTempDir(async (dir) => {
    const workspaceDir = join(dir, "workspace");
    const home = join(dir, "home");
    await mkdir(workspaceDir);
    await mkdir(home);
    const fake = createFakeDocker();
    fake.state.images.delete(settings.image);
    const { DownloadStore } = await import("../server/downloads");
    const downloadsPath = join(dir, "downloads.json");
    await writeFile(downloadsPath, "{broken\n");
    const downloads = new DownloadStore({ filePath: downloadsPath, log: () => {} });
    const manager = new ContainerManager({
      downloads,
      host: host(home),
      log: () => {},
    });
    await assert.rejects(
      manager.ensure({ id: "ws-broken-downloads", cwd: workspaceDir }, { docker: fake.docker, settings }),
      DownloadNotApprovedError,
    );
    assert.equal(fake.calls.some((call) => call.args[0] === "pull"), false);
  });
});

async function halfMadeSetup(dir: string) {
  const workspaceDir = join(dir, "ws");
  await mkdir(workspaceDir);
  const fake = createFakeDocker();
  fake.state.images.add("example/image:1");
  const make = (docker: DockerCli) => {
    const manager = new ContainerManager({
      downloads: allowAllDownloads,
      host: host(join(dir, "home")),
      failureDir: join(dir, "failures"),
      log: () => {},
    });
    return manager.ensure({ id: "ws-half", cwd: workspaceDir }, { docker, settings });
  };
  return { fake, make };
}

test("a docker run that times out after creating the container leaves nothing to reuse", async () => {
  await withTempDir(async (dir) => {
    const { fake, make } = await halfMadeSetup(dir);
    const slow = new DockerCli("/usr/local/bin/docker", async (args, options) => {
      const result = await fake.docker.run(args, options);
      if (args[0] === "run" && args.includes("--name")) throw new Error("Docker did not answer in 60 seconds.");
      return result;
    });
    await assert.rejects(make(slow), /did not answer/);
    assert.equal(fake.state.containers.size, 0);
    assert.equal(fake.state.volumes.size, 0);

    // A home volume from before is kept.
    await make(fake.docker);
    fake.state.containers.clear();
    await assert.rejects(make(slow), /did not answer/);
    assert.equal(fake.state.volumes.size, 1);
  });
});

test("a container whose setup a crash interrupted is replaced on the next launch", async () => {
  await withTempDir(async (dir) => {
    const { fake, make } = await halfMadeSetup(dir);
    let reached = false;
    const hanging = new DockerCli("/usr/local/bin/docker", async (args, options) => {
      if (args.includes(WRITE_PATH_PROFILE_SCRIPT)) {
        reached = true;
        return new Promise<never>(() => {});
      }
      return fake.docker.run(args, options);
    });
    void make(hanging);
    await waitFor(() => reached);
    const half = fake.state.containers.get(containerName("ws-half"));
    assert.ok(half);

    const result = await make(fake.docker);
    assert.equal(result.recreated, true);
    assert.notEqual(fake.state.containers.get(containerName("ws-half")), half);
    assert.ok(fake.calls.some((call) => call.args.includes(WRITE_PATH_PROFILE_SCRIPT)));

    const again = await make(fake.docker);
    assert.equal(again.created, false);
  });
});

test("only a failure that makes the container unsafe is marked so", async () => {
  await withTempDir(async (dir) => {
    const fake = createFakeDocker();
    const cwd = join(dir, "ws");
    await mkdir(cwd);
    const failureDir = join(dir, "failures");
    const manager = new ContainerManager({
      downloads: allowAllDownloads,
      host: host(join(dir, "home")),
      failureDir,
      log: () => {},
    });
    const ensure = (docker: DockerCli) => manager.ensure({ id: "ws-1", cwd }, { docker, settings });
    const failureFile = () => readFile(failureFilePath(failureDir, containerName("ws-1")), "utf8");
    await ensure(fake.docker);

    const flaky = new DockerCli("/usr/local/bin/docker", async () => ({
      stdout: "",
      stderr: "context deadline exceeded",
      exitCode: 1,
    }));
    await assert.rejects(ensure(flaky), /deadline/);
    assert.doesNotMatch(await failureFile(), /unsafe/);

    fake.state.containers.get(containerName("ws-1"))!.labels = {};
    await assert.rejects(ensure(fake.docker), /not managed/);
    const content = await failureFile();
    assert.match(content, /^workspace: ws-1\nunsafe: yes\n/);
    assert.doesNotMatch(failureMessageFromContent(content), /unsafe/);
  });
});

async function replaceSetup(dir: string) {
  const { fake, make } = await halfMadeSetup(dir);
  await make(fake.docker);
  const name = containerName("ws-half");
  const old = fake.state.containers.get(name)!;
  fake.state.images.add("other:1");
  const manager = new ContainerManager({
    downloads: allowAllDownloads,
    host: host(join(dir, "home")),
    failureDir: join(dir, "failures"),
    log: () => {},
  });
  const workspace = { id: "ws-half", cwd: join(dir, "ws") };
  const next = { ...settings, image: "other:1" };
  const change = (docker: DockerCli) => manager.ensure(workspace, { docker, settings: next });
  /** Intercepts the creation of the new container. */
  const during = (hook: () => Promise<DockerResult | void>) =>
    new DockerCli("/usr/local/bin/docker", async (args, options) => {
      if (args[0] === "run" && args.includes("--name")) {
        const result = await hook();
        if (result) return result;
      }
      return fake.docker.run(args, options);
    });
  const oldIsBack = () => {
    assert.deepEqual([...fake.state.containers.keys()], [name]);
    assert.equal(fake.state.containers.get(name), old);
    assert.equal(old.running, true);
  };
  return { fake, manager, name, old, workspace, change, during, oldIsBack };
}

test("a new image that docker run refuses leaves the previous container working", async () => {
  await withTempDir(async (dir) => {
    const { fake, change, during, oldIsBack } = await replaceSetup(dir);
    const refusing = during(async () => ({ stdout: "", stderr: "range of CPUs is from 0.01 to 4.00", exitCode: 125 }));
    const result = await change(refusing);
    assert.equal(result.pending, true);
    assert.match(result.pendingReason!, /range of CPUs/);
    oldIsBack();
    assert.equal(fake.state.volumes.size, 1);

    // The background retry does not move the container aside again for the same refusal.
    fake.calls.length = 0;
    assert.equal((await change(refusing)).pending, true);
    assert.equal(fake.calls.some((call) => call.args[0] === "rename"), false);
  });
});

test("a lost answer to the rename back never deletes the kept container", async () => {
  await withTempDir(async (dir) => {
    const { fake, manager, name, old, workspace, change, oldIsBack } = await replaceSetup(dir);
    const lossy = new DockerCli("/usr/local/bin/docker", async (args, options) => {
      if (args[0] === "run" && args.includes("--name")) {
        return { stdout: "", stderr: "refused", exitCode: 125 };
      }
      const result = await fake.docker.run(args, options);
      // The rename happens, but its answer does not arrive.
      if (args[0] === "rename" && args[1] === `${name}-previous`) throw new Error("timed out");
      return result;
    });
    await assert.rejects(change(lossy), /timed out/);
    oldIsBack();
    // The next launch keeps it too: it is not taken for a container whose setup never ended.
    await manager.ensure(workspace, { docker: fake.docker, settings });
    assert.equal(fake.state.containers.get(name), old);
  });
});

test("cancelling a replacement halfway brings the previous container back", async () => {
  await withTempDir(async (dir) => {
    const { manager, workspace, change, during, oldIsBack } = await replaceSetup(dir);
    const cancelling = during(async () => {
      await manager.cancelPreparation(resolveContainerTarget(workspace, { settings }));
    });
    await assert.rejects(change(cancelling), /cancel/i);
    oldIsBack();
  });
});

test("a replacement cut off by a crash is repaired on the next launch or at startup", async () => {
  for (const repair of ["launch", "startup", "archive"] as const) {
    await withTempDir(async (dir) => {
      const { fake, manager, name, old, workspace, change, oldIsBack } = await replaceSetup(dir);
      let reached = false;
      const crashing = new DockerCli("/usr/local/bin/docker", async (args, options) => {
        if (args.includes(WRITE_PATH_PROFILE_SCRIPT)) {
          reached = true;
          return new Promise<never>(() => {});
        }
        return fake.docker.run(args, options);
      });
      void change(crashing);
      await waitFor(() => reached);
      assert.equal(fake.state.containers.get(`${name}-previous`), old);

      const restarted = new ContainerManager({
        downloads: allowAllDownloads,
        host: host(join(dir, "home")),
        failureDir: join(dir, "failures"),
        log: () => {},
      });
      if (repair === "startup") {
        await restarted.cleanupOrphans(async () => ({ status: "active" }), fake.docker);
        oldIsBack();
      } else if (repair === "launch") {
        const result = await restarted.ensure(workspace, { docker: fake.docker, settings });
        assert.equal(result.created, false);
        oldIsBack();
      } else {
        await restarted.remove(workspace.id, fake.docker);
        assert.equal(fake.state.containers.size, 0);
        assert.equal(fake.state.volumes.size, 0);
      }
    });
  }
});

test("docker run never downloads an image by itself", async () => {
  await withTempDir(async (dir) => {
    const spec = await buildContainerSpec({ id: "ws-pull", cwd: dir }, settings, {
      host: host(join(dir, "home")),
      paseoHomeHash: "h",
    });
    const args = containerRunArgs(spec);
    assert.equal(args[args.indexOf("--pull") + 1], "never");
    assert.ok(args.indexOf("--pull") < args.indexOf(spec.image));
  });
});
