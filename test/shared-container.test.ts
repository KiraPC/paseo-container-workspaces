import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  assertSharedWorkspaceInMounts,
  buildContainerSpec,
  buildTargetSpec,
  configuredWorktreesRoot,
  containerName,
  ensureSharedWorktreesRoot,
  paseoHomeLabel,
  resolveContainerTarget,
  sharedContainerName,
  sharedVolumeName,
  TARGET_LABEL,
  WORKSPACE_LABEL,
  validateSharedFolders,
  type ContainerWorkspace,
} from "../server/container";
import {
  CONTAINER_METADATA_KEY,
  containerSettings,
  memoryBudgetFromLimits,
  sharedFolderSuggestions,
  sharedFoldersFromText,
  type ContainerSettingsValues,
} from "../shared/settings";

const settings: ContainerSettingsValues = {
  image: "default/image:1",
  memory: "1g",
  cpus: 2,
  dockerPath: "/usr/local/bin/docker",
  enabledByDefault: false,
  defaultMode: "own",
  turnOffBehavior: "stop" as const,
  pidsLimit: 512,
  shared: { folders: [] },
};

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "paseo-cw-shared-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("settings load without shared values and parse folders one per line", () => {
  const parsed = containerSettings.schema.parse({ image: "old/image:1" });
  assert.deepEqual(parsed.shared, { folders: [] });
  assert.deepEqual(sharedFoldersFromText(" ~/one \n\n/two\n "), ["~/one", "/two"]);
});

test("container value precedence is UI, repository, then default and shared ignores repository files", async () => {
  await withTempDir(async (dir) => {
    const workspaceDir = join(dir, "workspace");
    await mkdir(join(workspaceDir, ".paseo"), { recursive: true });
    await writeFile(
      join(workspaceDir, ".paseo", "container.json"),
      JSON.stringify({ image: "repo/image:2" }),
    );
    const workspace: ContainerWorkspace = {
      id: "ws-1",
      cwd: workspaceDir,
      metadata: {
        [CONTAINER_METADATA_KEY]: {
          mode: "own",
          image: "override/image:3",
          memory: "2g",
          cpus: 4,
          pidsLimit: 128,
        },
      },
    };
    const overrideSpec = await buildContainerSpec(workspace, settings);
    assert.equal(overrideSpec.image, "override/image:3");
    assert.equal(overrideSpec.memory, "2g");
    assert.equal(overrideSpec.cpus, 4);
    assert.equal(overrideSpec.pidsLimit, 128);
    assert.deepEqual(overrideSpec.origins, {
      image: "override",
      memory: "override",
      cpus: "override",
      pidsLimit: "override",
    });

    const repoSpec = await buildContainerSpec({ id: "ws-1", cwd: workspaceDir }, settings);
    assert.equal(repoSpec.image, "repo/image:2");
    assert.equal(repoSpec.memory, "1g");
    assert.deepEqual(repoSpec.origins, {
      image: "repository",
      memory: "default",
      cpus: "default",
      pidsLimit: "default",
    });

    const sharedSettings: ContainerSettingsValues = {
      ...settings,
      shared: {
        folders: [workspaceDir],
        image: "shared/image:4",
        memory: "3g",
        cpus: 3,
        pidsLimit: 64,
      },
    };
    const sharedWorkspace: ContainerWorkspace = {
      id: "ws-1",
      cwd: workspaceDir,
      metadata: { [CONTAINER_METADATA_KEY]: { mode: "shared" } },
    };
    const sharedTarget = resolveContainerTarget(sharedWorkspace, {
      settings: sharedSettings,
      sharedFolders: sharedSettings.shared.folders,
      worktreesRoot: join(dir, "worktrees"),
      paseoHome: join(dir, "paseo"),
    });
    const sharedSpec = await buildTargetSpec(sharedTarget, sharedSettings);
    assert.equal(sharedSpec.image, "shared/image:4");
    assert.equal(sharedSpec.memory, "3g");
    assert.equal(sharedSpec.cpus, 3);
    assert.equal(sharedSpec.pidsLimit, 64);
    assert.deepEqual(sharedSpec.origins, {
      image: "override",
      memory: "override",
      cpus: "override",
      pidsLimit: "override",
    });
    const sharedDefaultSpec = await buildTargetSpec(sharedTarget, {
      ...sharedSettings,
      shared: { folders: sharedSettings.shared.folders },
    });
    assert.equal(sharedDefaultSpec.image, "default/image:1");
    assert.equal(sharedDefaultSpec.origins.image, "default");

    await rm(join(workspaceDir, ".paseo"), { recursive: true, force: true });
    const defaultSpec = await buildContainerSpec({ id: "ws-1", cwd: workspaceDir }, settings);
    assert.equal(defaultSpec.image, "default/image:1");
    assert.equal(defaultSpec.origins.image, "default");
  });
});

test("target resolution chooses global shared identity from the Paseo home without needing a project", async () => {
  const settingsShared: ContainerSettingsValues = {
    ...settings,
    defaultMode: "shared",
    turnOffBehavior: "stop" as const,
    shared: { folders: ["/tmp/example"] },
  };
  const ownWorkspace: ContainerWorkspace = {
    id: "ws-own",
    cwd: "/repo",
    metadata: { [CONTAINER_METADATA_KEY]: { mode: "own" } },
  };
  const own = resolveContainerTarget(ownWorkspace, { settings: settingsShared });
  assert.equal(own.mode, "own");
  assert.equal(own.id, "ws-own");
  assert.equal(own.containerName, containerName("ws-own"));

  const sharedWorkspace: ContainerWorkspace = {
    id: "ws-a",
    cwd: "/repo",
    metadata: { [CONTAINER_METADATA_KEY]: { mode: "shared" } },
  };
  const homeA = join("/tmp", "paseo-a");
  const homeB = join("/tmp", "paseo-b");
  const sharedA = resolveContainerTarget(sharedWorkspace, {
    settings: settingsShared,
    sharedFolders: settingsShared.shared.folders,
    worktreesRoot: join(homeA, "worktrees"),
    paseoHome: homeA,
    paseoHomeHash: paseoHomeLabel(homeA),
  });
  const sharedB = resolveContainerTarget(sharedWorkspace, {
    settings: settingsShared,
    sharedFolders: settingsShared.shared.folders,
    worktreesRoot: join(homeB, "worktrees"),
    paseoHome: homeB,
    paseoHomeHash: paseoHomeLabel(homeB),
  });
  assert.equal(sharedA.mode, "shared");
  assert.equal(sharedA.id, "shared");
  assert.equal(sharedA.containerName, sharedContainerName(paseoHomeLabel(homeA)));
  assert.equal(sharedA.volumeName, sharedVolumeName(paseoHomeLabel(homeA)));
  assert.notEqual(sharedA.containerName, sharedB.containerName);
  assert.notEqual(sharedA.volumeName, sharedB.volumeName);

  const forcedOwn = resolveContainerTarget(
    { ...sharedWorkspace, untrusted: true },
    { settings: settingsShared },
  );
  assert.equal(forcedOwn.mode, "own");
  assert.equal(forcedOwn.id, "ws-a");
});

test("configured worktrees root comes from Paseo config worktrees.root", async () => {
  await withTempDir(async (dir) => {
    assert.equal(await configuredWorktreesRoot(dir), null);
    await writeFile(join(dir, "config.json"), JSON.stringify({ worktrees: {} }));
    assert.equal(await configuredWorktreesRoot(dir), null);
    await writeFile(
      join(dir, "config.json"),
      JSON.stringify({ worktrees: { root: "relative/wt" } }),
    );
    assert.equal(await configuredWorktreesRoot(dir), resolve(dir, "relative/wt"));
    await writeFile(
      join(dir, "config.json"),
      JSON.stringify({ worktrees: { root: "~/custom-worktrees" } }),
    );
    assert.equal(await configuredWorktreesRoot(dir), join(homedir(), "custom-worktrees"));
    await writeFile(join(dir, "config.json"), "{broken");
    await assert.rejects(configuredWorktreesRoot(dir), /Invalid Paseo config/);
    await writeFile(
      join(dir, "config.json"),
      JSON.stringify({ worktrees: { root: 42 } }),
    );
    await assert.rejects(configuredWorktreesRoot(dir), /worktrees\.root must be a string/);
    await rm(join(dir, "config.json"));
    await mkdir(join(dir, "config.json"));
    await assert.rejects(configuredWorktreesRoot(dir), /Could not read Paseo config/);
  });
});

test("shared folders are validated against real paths and collapsed", async () => {
  await withTempDir(async (dir) => {
    const home = join(dir, "home");
    const paseoHome = join(home, ".paseo");
    const outer = join(dir, "shared");
    const inner = join(outer, "nested");
    const linked = join(dir, "link");
    const file = join(dir, "file.txt");
    await mkdir(home, { recursive: true });
    await mkdir(paseoHome, { recursive: true });
    await mkdir(inner, { recursive: true });
    await writeFile(file, "x");
    await symlink(outer, linked);
    const valid = await validateSharedFolders([inner, outer, linked, "~/../shared"], {
      paseoHome,
      homeDir: home,
    });
    assert.deepEqual(valid.errors, []);
    assert.deepEqual(valid.folders, [await realpath(outer)]);

    await assert.rejects(
      validateSharedFolders(["~/does-not-exist"], { paseoHome, homeDir: home }).then((r) => {
        if (r.errors.length) throw new Error(r.errors.join(" "));
      }),
      /does not exist/,
    );
    const badHome = await validateSharedFolders(["~"], { paseoHome, homeDir: home });
    assert.match(badHome.errors.join(" "), /home folder/);
    const badParent = await validateSharedFolders([dir], { paseoHome, homeDir: home });
    assert.match(badParent.errors.join(" "), /contains the home folder/);
    const badInside = await validateSharedFolders([join(paseoHome, "sub")], {
      paseoHome,
      homeDir: home,
    });
    assert.match(badInside.errors.join(" "), /Paseo home|does not exist/);
    const badContains = await validateSharedFolders([home], { paseoHome, homeDir: home });
    assert.match(badContains.errors.join(" "), /home folder|contains/);
    const badRoot = await validateSharedFolders(["/"], { paseoHome, homeDir: home });
    assert.match(badRoot.errors.join(" "), /cannot be shared/);
    const badFile = await validateSharedFolders([file], { paseoHome, homeDir: home });
    assert.match(badFile.errors.join(" "), /not a folder/);
    const badRelative = await validateSharedFolders(["relative"], { paseoHome, homeDir: home });
    assert.match(badRelative.errors.join(" "), /absolute path or start with ~/);
    const mixed = await validateSharedFolders([outer, "/missing"], {
      paseoHome,
      homeDir: home,
    });
    assert.deepEqual(mixed.folders, []);
    assert.ok(mixed.errors.length > 0);
  });
});

test("shared mounts include configured folders and the whole worktrees root without a per-repo folder", async () => {
  await withTempDir(async (dir) => {
    const folder = join(dir, "workspace");
    const worktreesRoot = join(dir, "worktrees");
    const paseoHome = join(dir, "paseo");
    await mkdir(folder, { recursive: true });
    const workspace: ContainerWorkspace = {
      id: "ws-a",
      cwd: folder,
      metadata: { [CONTAINER_METADATA_KEY]: { mode: "shared" } },
    };
    const target = resolveContainerTarget(workspace, {
      settings: { ...settings, defaultMode: "shared", shared: { folders: [folder] } },
      sharedFolders: [folder],
      worktreesRoot,
      paseoHome,
      paseoHomeHash: paseoHomeLabel(paseoHome),
    });
    const before = await buildTargetSpec(target, settings);
    await assert.rejects(stat(worktreesRoot));
    const realFolder = await realpath(folder);
    assert.ok(before.mounts.some((mount) => mount.source === realFolder));
    assert.ok(before.mounts.some((mount) => mount.source.endsWith("/worktrees")));
    assert.equal(before.labels[TARGET_LABEL], "shared");
    assert.equal(before.labels[WORKSPACE_LABEL], "shared");
    assert.equal(before.labels["dev.paseo.container-workspaces.project"], undefined);
    await ensureSharedWorktreesRoot(target);
    const after = await buildTargetSpec(target, settings);
    assert.equal(after.fingerprint, before.fingerprint);
    assert.deepEqual(after.mounts, before.mounts);
    await mkdir(join(worktreesRoot, "later-worktree"), { recursive: true });
    const later = resolveContainerTarget(
      {
        id: "ws-b",
        cwd: join(worktreesRoot, "later-worktree"),
        metadata: { [CONTAINER_METADATA_KEY]: { mode: "shared" } },
      },
      {
        settings: { ...settings, defaultMode: "shared", shared: { folders: [folder] } },
        sharedFolders: [folder],
        worktreesRoot,
        paseoHome,
        paseoHomeHash: paseoHomeLabel(paseoHome),
      },
    );
    await assertSharedWorkspaceInMounts(later, later.workspaces[0]!);
    const laterSpec = await buildTargetSpec(later, settings);
    assert.equal(laterSpec.fingerprint, before.fingerprint);
  });
});

test("shared availability requires directory, git top level and git common dir in mounts", async () => {
  await withTempDir(async (dir) => {
    const sharedRoot = join(dir, "shared");
    const repo = join(sharedRoot, "repo");
    const app = join(repo, "app");
    const outside = join(dir, "outside");
    const worktreesRoot = join(dir, "worktrees");
    const paseoHome = join(dir, "paseo");
    await mkdir(app, { recursive: true });
    await mkdir(outside, { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: repo });
    const makeTarget = (cwd: string, folders: string[]) => {
      const workspace: ContainerWorkspace = {
        id: "ws",
        cwd,
        metadata: { [CONTAINER_METADATA_KEY]: { mode: "shared" } },
      };
      return {
        workspace,
        target: resolveContainerTarget(workspace, {
          settings: { ...settings, defaultMode: "shared", shared: { folders } },
          sharedFolders: folders,
          worktreesRoot,
          paseoHome,
          paseoHomeHash: paseoHomeLabel(paseoHome),
        }),
      };
    };

    const noFolders = makeTarget(app, []);
    await assert.rejects(
      assertSharedWorkspaceInMounts(noFolders.target, noFolders.workspace),
      /Shared folders must be chosen first/,
    );

    const subfolder = makeTarget(app, [await realpath(app)]);
    await assert.rejects(
      assertSharedWorkspaceInMounts(subfolder.target, subfolder.workspace),
      new RegExp(`${(await realpath(repo)).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} is not in the shared folders`),
    );

    const outsideWorkspace = makeTarget(outside, [await realpath(sharedRoot)]);
    await assert.rejects(
      assertSharedWorkspaceInMounts(outsideWorkspace.target, outsideWorkspace.workspace),
      new RegExp(`${(await realpath(outside)).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} is not in the shared folders`),
    );

    const inside = makeTarget(app, [await realpath(sharedRoot)]);
    await assertSharedWorkspaceInMounts(inside.target, inside.workspace);
  });
});

test("memory budget sums running limits and warns above Docker total", () => {
  assert.deepEqual(memoryBudgetFromLimits(["1g", "2g"], 4 * 1024 ** 3), {
    totalBytes: 4 * 1024 ** 3,
    usedBytes: 3 * 1024 ** 3,
    overBudget: false,
  });
  assert.deepEqual(memoryBudgetFromLimits(["3g", "2g"], 4 * 1024 ** 3), {
    totalBytes: 4 * 1024 ** 3,
    usedBytes: 5 * 1024 ** 3,
    overBudget: true,
  });
});


test("folder suggestions come from project parents and exclude forbidden folders", () => {
  const suggestions = sharedFolderSuggestions(
    [
      "/home/user/workspace/a",
      "/home/user/workspace/b",
      "/home/user/other/c",
      "/home/user/project",
      "/home/user/.paseo/inside",
      "/srv/code/d",
    ],
    { homeDir: "/home/user", paseoHome: "/home/user/.paseo" },
  );
  assert.deepEqual(suggestions, [
    { path: "/home/user/workspace", label: "~/workspace", projectCount: 2 },
    { path: "/home/user/other", label: "~/other", projectCount: 1 },
    { path: "/srv/code", label: "/srv/code", projectCount: 1 },
  ]);
});
