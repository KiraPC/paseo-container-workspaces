import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CONTAINER_LABEL,
  ContainerManager,
  HOME_LABEL,
  MODE_LABEL,
  TARGET_LABEL,
  WORKSPACE_LABEL,
  containerName,
  paseoHomeLabel,
  sharedContainerName,
  sharedVolumeName,
  volumeName,
} from "../server/container";
import {
  WorkspaceControl,
  type ControlAgentRecord,
  type ControlPaseo,
  type ControlScriptRecord,
  type ControlWorkspaceRecord,
} from "../server/control";
import { ContainerManagement, CODEX_STOP_REASON } from "../server/manage";
import { DockerCli } from "../server/docker";
import type { ContainerSettingsValues } from "../shared/settings";
import { createFakeDocker, type FakeDockerState } from "./fake-docker";

const allowAllDownloads = {
  isImageApproved: async () => true,
  isCodexEnabled: async () => true,
};

const BASE_SETTINGS: ContainerSettingsValues = {
  image: "mcr.microsoft.com/devcontainers/javascript-node:24",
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
  const dir = await mkdtemp(join(tmpdir(), "paseo-cw-manage-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

async function waitFor(check: () => boolean, timeoutMs = 500): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await sleep(5);
  }
  assert.fail("timed out waiting for condition");
}

interface FakeWorkspace {
  metadata: Record<string, unknown>;
  workspaceDirectory: string;
  scripts: ControlScriptRecord[];
  name?: string | null;
  title?: string | null;
  projectId?: string | null;
  projectRootPath?: string | null;
  projectDisplayName?: string | null;
  projectCustomName?: string | null;
  archivedAt?: string | null;
  archivingAt?: string | null;
}

interface FakeAgent extends ControlAgentRecord {
  refreshOverride?: () => ControlAgentRecord;
}

class ManageFakePaseo {
  readonly workspaces = new Map<string, FakeWorkspace>();
  readonly agents = new Map<string, FakeAgent>();
  readonly metadataWrites: Array<{ id: string; patch: Record<string, unknown> }> = [];
  readonly reloads: string[] = [];
  failWorkspaceList = false;
  failWorkspaceListMessage = "workspace list failed";
  failWorkspaceRefresh = false;
  readonly failRefreshIds = new Set<string>();
  readonly failMetadataIds = new Set<string>();
  readonly failReloadIds = new Set<string>();
  failAgentList = false;
  reloadGate?: (agentId: string) => Promise<void> | undefined;
  readonly paseo: ControlPaseo;

  constructor() {
    this.paseo = {
      config: { get: async () => ({ requestId: "r", config: { providers: {} } }) },
      workspaces: {
        list: async (options) => {
          if (this.failWorkspaceList) throw new Error(this.failWorkspaceListMessage);
          const projectId = options?.filter?.projectId;
          return {
            entries: [...this.workspaces.entries()]
              .filter(([, workspace]) => !projectId || workspace.projectId === projectId)
              .map(([id, workspace]) => ({
                id,
                workspaceDirectory: workspace.workspaceDirectory,
                metadata: { ...workspace.metadata },
                name: workspace.name ?? null,
                title: workspace.title ?? null,
                projectId: workspace.projectId ?? null,
                projectRootPath: workspace.projectRootPath ?? null,
                projectDisplayName: workspace.projectDisplayName ?? null,
                projectCustomName: workspace.projectCustomName ?? null,
                archivedAt: workspace.archivedAt ?? null,
                archivingAt: workspace.archivingAt ?? null,
                scripts: workspace.scripts,
              })),
            pageInfo: { hasMore: false, nextCursor: null },
          };
        },
        ref: (workspaceId: string) => ({
          refresh: async (): Promise<ControlWorkspaceRecord | null> => {
            if (this.failWorkspaceRefresh || this.failRefreshIds.has(workspaceId)) {
              throw new Error("workspace lookup failed");
            }
            const workspace = this.workspaces.get(workspaceId);
            if (!workspace) return null;
            return {
              metadata: { ...workspace.metadata },
              workspaceDirectory: workspace.workspaceDirectory,
              scripts: workspace.scripts,
              name: workspace.name ?? null,
              title: workspace.title ?? null,
              projectId: workspace.projectId ?? null,
              projectRootPath: workspace.projectRootPath ?? null,
              projectDisplayName: workspace.projectDisplayName ?? null,
              projectCustomName: workspace.projectCustomName ?? null,
              archivedAt: workspace.archivedAt ?? null,
              archivingAt: workspace.archivingAt ?? null,
            };
          },
          setMetadata: async (patch: Record<string, unknown>) => {
            if (this.failMetadataIds.has(workspaceId)) {
              throw new Error("metadata write failed");
            }
            this.metadataWrites.push({ id: workspaceId, patch: { ...patch } });
            const workspace = this.workspaces.get(workspaceId);
            if (!workspace) return;
            for (const [key, value] of Object.entries(patch)) {
              if (value === null) delete workspace.metadata[key];
              else workspace.metadata[key] = value;
            }
          },
        }),
      },
      agents: {
        list: async (options) => {
          if (this.failAgentList) throw new Error("agent list failed");
          const workspaceId = options?.filter?.workspaceId;
          const entries = [...this.agents.values()]
            .filter((agent) => !workspaceId || agent.workspaceId === workspaceId)
            .filter(
              (agent) =>
                options?.filter?.includeArchived !== false || !agent.archivedAt,
            )
            .map((agent) => ({
              agent: {
                id: agent.id,
                workspaceId: agent.workspaceId,
                provider: agent.provider,
                status: agent.status,
                backgroundWork: agent.backgroundWork,
                activeTurn: agent.activeTurn,
                archivedAt: agent.archivedAt,
                metadata: { ...(agent.metadata ?? {}) },
              },
            }));
          return { entries, pageInfo: { hasMore: false, nextCursor: null } };
        },
        ref: (agentId: string) => ({
          refresh: async () => {
            const agent = this.agents.get(agentId);
            if (!agent) return null;
            const value = agent.refreshOverride
              ? agent.refreshOverride()
              : {
                  id: agent.id,
                  workspaceId: agent.workspaceId,
                  provider: agent.provider,
                  status: agent.status,
                  backgroundWork: agent.backgroundWork,
                  activeTurn: agent.activeTurn,
                  archivedAt: agent.archivedAt,
                  metadata: { ...(agent.metadata ?? {}) },
                };
            return { agent: value };
          },
          reload: async () => {
            if (this.failReloadIds.has(agentId)) throw new Error("reload failed");
            const gate = this.reloadGate?.(agentId);
            if (gate) await gate;
            this.reloads.push(agentId);
            const agent = this.agents.get(agentId);
            return agent
              ? {
                  agent: {
                    id: agent.id,
                    workspaceId: agent.workspaceId,
                    provider: agent.provider,
                    status: agent.status,
                    backgroundWork: agent.backgroundWork,
                    activeTurn: agent.activeTurn,
                    archivedAt: agent.archivedAt,
                    metadata: { ...(agent.metadata ?? {}) },
                  },
                }
              : null;
          },
          setMetadata: async (patch: Record<string, unknown>) => {
            const agent = this.agents.get(agentId);
            if (!agent) return;
            agent.metadata = { ...(agent.metadata ?? {}) };
            for (const [key, value] of Object.entries(patch)) {
              if (value === null) delete agent.metadata[key];
              else agent.metadata[key] = value;
            }
          },
        }),
      },
    };
  }

  addWorkspace(
    id: string,
    cwd: string,
    metadata: Record<string, unknown>,
    details: Partial<FakeWorkspace> = {},
  ): void {
    this.workspaces.set(id, {
      metadata: { ...metadata },
      workspaceDirectory: cwd,
      scripts: details.scripts ?? [],
      ...details,
    });
  }

  addAgent(agent: FakeAgent): void {
    this.agents.set(agent.id, agent);
  }
}

interface HarnessOptions {
  dir: string;
  settings?: Partial<ContainerSettingsValues>;
  removalRetryMs?: number;
  prepareWaitMs?: number;
}

interface Harness {
  dir: string;
  paseoHome: string;
  fake: ManageFakePaseo;
  fakeDocker: ReturnType<typeof createFakeDocker>;
  manager: ContainerManager;
  control: WorkspaceControl;
  management: ContainerManagement;
  settings: ContainerSettingsValues;
  setSettings(patch: Partial<ContainerSettingsValues>): void;
  dispose(): void;
}

function createHarness(options: HarnessOptions): Harness {
  const { dir } = options;
  const paseoHome = join(dir, "paseo");
  let settings: ContainerSettingsValues = {
    ...BASE_SETTINGS,
    ...(options.settings ?? {}),
  };
  const fake = new ManageFakePaseo();
  const fakeDocker = createFakeDocker();
  const manager = new ContainerManager({ downloads: allowAllDownloads,
    host: {
      uid: 501,
      gid: 20,
      username: "tester",
      homeDir: join(dir, "home"),
    },
    paseoHome,
    log: () => {},
  });
  const control = new WorkspaceControl({
    manager,
    scripts: {
      bash: "/data/bin/bash",
      terminal: "/data/bin/terminal",
      command: "/data/bin/command",
    },
    getSettings: async () => settings,
    getDocker: () => fakeDocker.docker,
    failureDir: join(dir, "failures"),
    paseoHome,
    log: () => {},
    removalRetryMs: options.removalRetryMs ?? 20,
    removalRetryMaxMs: 20,
    prepareWaitMs: options.prepareWaitMs ?? 50,
  });
  const management = new ContainerManagement({
    manager,
    control,
    getSettings: async () => settings,
    getDocker: () => fakeDocker.docker,
    paseoHome,
    log: () => {},
  });
  return {
    dir,
    paseoHome,
    fake,
    fakeDocker,
    manager,
    control,
    management,
    get settings() {
      return settings;
    },
    setSettings(patch) {
      settings = { ...settings, ...patch };
    },
    dispose() {
      control.dispose();
    },
  };
}

const OWN_METADATA = {
  "container-workspaces.enabled": true,
  "container-workspaces.container": { mode: "own" },
};
const SHARED_METADATA = {
  "container-workspaces.enabled": true,
  "container-workspaces.container": { mode: "shared" },
};

async function addOwnWorkspace(
  harness: Harness,
  id: string,
  details: Partial<FakeWorkspace> = {},
): Promise<string> {
  const cwd = join(harness.dir, "work", id);
  await mkdir(cwd, { recursive: true });
  harness.fake.addWorkspace(id, cwd, OWN_METADATA, details);
  await harness.control.setEnabled(harness.fake.paseo, id, true);
  return cwd;
}

async function addSharedWorkspaces(
  harness: Harness,
  ids: string[],
): Promise<string[]> {
  const sharedRoot = join(harness.dir, "shared");
  await mkdir(sharedRoot, { recursive: true });
  harness.setSettings({
    shared: { folders: [await realpath(sharedRoot)] },
  });
  const cwds: string[] = [];
  for (const id of ids) {
    const cwd = join(sharedRoot, id);
    await mkdir(cwd, { recursive: true });
    harness.fake.addWorkspace(id, cwd, { ...SHARED_METADATA });
    cwds.push(cwd);
  }
  await harness.control.setEnabled(harness.fake.paseo, ids[0]!, true);
  return cwds;
}

async function performAction(
  harness: Harness,
  targetId: string,
  action: "stop" | "restart" | "delete" | "cleanup",
): Promise<void> {
  const prepared = await harness.management.prepareAction(
    harness.fake.paseo,
    targetId,
    action,
  );
  const shown = prepared.impact.needsConfirmation
    ? await harness.management.confirmAction(
        harness.fake.paseo,
        targetId,
        action,
        prepared.token,
      )
    : await harness.management.confirmAction(
        harness.fake.paseo,
        targetId,
        action,
        prepared.token,
      );
  assert.equal(shown.status, "done");
}

test("overview lists owned containers and computes stats and disk separately", async () => {
  await withTempDir(async (dir) => {
    const harness = createHarness({ dir });
    try {
      await addOwnWorkspace(harness, "ws-a", {
        name: "Alpha workspace",
        projectDisplayName: "Alpha project",
      });
      const shared = await addSharedWorkspaces(harness, ["ws-s"]);
      const ownName = containerName("ws-a");
      const sharedContainer = sharedContainerName(paseoHomeLabel(harness.paseoHome));
      const ownVolume = volumeName("ws-a");
      const sharedVol = sharedVolumeName(paseoHomeLabel(harness.paseoHome));
      harness.fakeDocker.state.stats.set(ownName, {
        cpuPercent: 12.5,
        memoryBytes: 128 * 1024 * 1024,
        memoryLimitBytes: 1024 ** 3,
      });
      harness.fakeDocker.state.stats.set(sharedContainer, {
        cpuPercent: 3,
        memoryBytes: 64 * 1024 * 1024,
        memoryLimitBytes: 1024 ** 3,
      });
      harness.fakeDocker.state.containers.get(ownName)!.sizeBytes = 2048;
      harness.fakeDocker.state.volumeBytes.set(ownVolume, 4096);
      harness.fakeDocker.state.containers.get(sharedContainer)!.sizeBytes = 1024;
      harness.fakeDocker.state.volumeBytes.set(sharedVol, 8192);

      const overview = await harness.management.overview(harness.fake.paseo);
      assert.equal(overview.dockerAvailable, true);
      assert.equal(overview.workspaceListComplete, true);
      assert.equal(overview.containers.length, 2);
      const own = overview.containers.find((entry) => entry.targetId === "ws-a");
      assert.ok(own);
      assert.equal(own.title, "Alpha workspace");
      assert.equal(own.subtitle, "Alpha project");
      assert.equal(own.running, true);
      assert.equal(own.memoryUsedBytes, 128 * 1024 * 1024);
      assert.equal(own.memoryLimitBytes, 1024 ** 3);
      assert.equal(own.cpuPercent, 12.5);
      assert.equal(own.cpuLimit, 2);
      const sharedEntry = overview.containers.find((entry) => entry.targetId === "shared");
      assert.ok(sharedEntry);
      assert.equal(sharedEntry.title, "Shared container");
      assert.deepEqual(sharedEntry.workspaceNames, ["ws-s"]);
      assert.equal(sharedEntry.subtitle, "ws-s");

      const statsCalls = harness.fakeDocker.calls.filter((call) => call.args[0] === "stats");
      assert.equal(statsCalls.length, 1);
      assert.ok(statsCalls[0]!.args.includes(ownName));
      assert.ok(statsCalls[0]!.args.includes(sharedContainer));

      const disk = await harness.management.diskUsage();
      assert.equal(disk.dockerAvailable, true);
      assert.equal(disk.error, null);
      const ownDisk = disk.entries.find((entry) => entry.targetId === "ws-a");
      assert.equal(ownDisk?.writableBytes, 2048);
      assert.equal(ownDisk?.homeBytes, 4096);
      const sharedDisk = disk.entries.find((entry) => entry.targetId === "shared");
      assert.equal(sharedDisk?.writableBytes, 1024);
      assert.equal(sharedDisk?.homeBytes, 8192);
      assert.equal(shared.length, 1);
    } finally {
      harness.dispose();
    }
  });
});

test("kept containers stay listed and can be deleted; shared is kept with no active workspace", async () => {
  await withTempDir(async (dir) => {
    const harness = createHarness({ dir });
    try {
      await addOwnWorkspace(harness, "ws-a", { name: "Alpha" });
      await harness.control.setEnabled(harness.fake.paseo, "ws-a", false);
      const ownName = containerName("ws-a");
      assert.equal(harness.fakeDocker.state.containers.get(ownName)?.running, false);
      assert.ok(harness.fakeDocker.state.volumes.has(volumeName("ws-a")));
      let overview = await harness.management.overview(harness.fake.paseo);
      const kept = overview.containers.find((entry) => entry.targetId === "ws-a");
      assert.ok(kept);
      assert.equal(kept.leftover, false);
      assert.equal(kept.workspaceOff, true);
      assert.equal(kept.running, false);
      assert.ok(!overview.leftovers.some((entry) => entry.targetId === "ws-a"));
      await performAction(harness, "ws-a", "delete");
      assert.equal(harness.fakeDocker.state.containers.has(ownName), false);
      assert.equal(harness.fakeDocker.state.volumes.has(volumeName("ws-a")), false);

      await addSharedWorkspaces(harness, ["ws-s"]);
      const sharedName = sharedContainerName(paseoHomeLabel(harness.paseoHome));
      await harness.control.setEnabled(harness.fake.paseo, "ws-s", false);
      assert.equal(harness.fakeDocker.state.containers.get(sharedName)?.running, false);
      overview = await harness.management.overview(harness.fake.paseo);
      const sharedEntry = overview.containers.find((entry) => entry.targetId === "shared");
      assert.ok(sharedEntry);
      assert.equal(sharedEntry.leftover, false);
      assert.equal(sharedEntry.running, false);
      assert.equal(sharedEntry.subtitle, "No active workspace");
      assert.ok(!overview.leftovers.some((entry) => entry.targetId === "shared"));
      await assert.rejects(
        harness.management.prepareAction(harness.fake.paseo, "shared", "cleanup"),
        /Delete/,
      );
      await performAction(harness, "shared", "delete");
      assert.equal(harness.fakeDocker.state.containers.has(sharedName), false);
      assert.equal(
        harness.fakeDocker.state.volumes.has(
          sharedVolumeName(paseoHomeLabel(harness.paseoHome)),
        ),
        false,
      );
    } finally {
      harness.dispose();
    }
  });
});

test("an active workspace's kept own container is not a leftover after it switches to Shared", async () => {
  await withTempDir(async (dir) => {
    const sharedRoot = join(dir, "shared");
    await mkdir(sharedRoot, { recursive: true });
    const harness = createHarness({ dir, settings: { shared: { folders: [await realpath(sharedRoot)] } } });
    try {
      await addOwnWorkspace(harness, "ws-a", { name: "Alpha" });
      const ownName = containerName("ws-a");
      assert.ok(harness.fakeDocker.state.containers.has(ownName));
      const workspace = harness.fake.workspaces.get("ws-a")!;
      workspace.workspaceDirectory = join(sharedRoot, "ws-a");
      await mkdir(workspace.workspaceDirectory, { recursive: true });
      await harness.control.updateWorkspaceConfig(harness.fake.paseo, "ws-a", { mode: "shared" });
      await waitFor(
        () => harness.fakeDocker.state.containers.get(ownName)?.running === false,
        1000,
      );
      const overview = await harness.management.overview(harness.fake.paseo);
      assert.ok(!overview.leftovers.some((entry) => entry.targetId === "ws-a"));
      const kept = overview.containers.find((entry) => entry.targetId === "ws-a");
      assert.ok(kept);
      assert.equal(kept.leftover, false);
      assert.equal(kept.running, false);
      await assert.rejects(
        harness.management.prepareAction(harness.fake.paseo, "ws-a", "cleanup"),
        /Delete/,
      );
    } finally {
      harness.dispose();
    }
  });
});

test("ownership refuses foreign containers, other homes and unknown ids", async () => {
  await withTempDir(async (dir) => {
    const harness = createHarness({ dir });
    try {
      const foreignName = "unrelated-container";
      harness.fakeDocker.state.containers.set(foreignName, {
        running: true,
        labels: { app: "other" },
      });
      const otherHome = "other-home";
      const otherName = containerName("ws-other");
      harness.fakeDocker.state.containers.set(otherName, {
        running: true,
        labels: {
          [CONTAINER_LABEL]: "1",
          [HOME_LABEL]: otherHome,
          [WORKSPACE_LABEL]: "ws-other",
          [TARGET_LABEL]: "ws-other",
          [MODE_LABEL]: "own",
        },
      });
      const overview = await harness.management.overview(harness.fake.paseo);
      assert.deepEqual(overview.containers, []);
      assert.deepEqual(overview.leftovers, []);

      await assert.rejects(
        harness.management.prepareAction(harness.fake.paseo, "ws-other", "stop"),
        /not managed by Container Workspaces|no longer there/,
      );
      assert.equal(harness.fakeDocker.state.containers.get(otherName)?.running, true);

      await assert.rejects(
        harness.management.prepareAction(harness.fake.paseo, "unknown-id", "delete"),
        /no longer there|not managed/,
      );
      await assert.rejects(
        harness.management.confirmAction(
          harness.fake.paseo,
          "ws-other",
          "stop",
          "not-a-token",
        ),
        /expired/,
      );

      const cwd = await addOwnWorkspace(harness, "ws-a");
      const targetName = containerName("ws-a");
      const prepared = await harness.management.prepareAction(
        harness.fake.paseo,
        "ws-a",
        "stop",
      );
      const current = harness.fakeDocker.state.containers.get(targetName)!;
      current.labels = { ...current.labels, [CONTAINER_LABEL]: "foreign" };
      await assert.rejects(
        harness.management.confirmAction(
          harness.fake.paseo,
          "ws-a",
          "stop",
          prepared.token,
        ),
        /not managed by Container Workspaces/,
      );
      assert.equal(current.running, true);
      assert.ok(cwd);
    } finally {
      harness.dispose();
    }
  });
});

test("a stale token with greater impact does nothing and shows the new impact", async () => {
  await withTempDir(async (dir) => {
    const harness = createHarness({ dir });
    try {
      await addOwnWorkspace(harness, "ws-a");
      const prepared = await harness.management.prepareAction(
        harness.fake.paseo,
        "ws-a",
        "stop",
      );
      assert.equal(prepared.impact.processes, 0);
      assert.equal(prepared.impact.needsConfirmation, false);
      harness.fakeDocker.state.processes.push({ pid: 99, args: "sleep 400" });
      const changed = await harness.management.confirmAction(
        harness.fake.paseo,
        "ws-a",
        "stop",
        prepared.token,
      );
      assert.equal(changed.status, "changed");
      assert.ok(changed.token);
      assert.equal(changed.impact?.processes, 1);
      assert.equal(changed.impact?.needsConfirmation, true);
      assert.equal(harness.fakeDocker.state.containers.get(containerName("ws-a"))?.running, true);
      const done = await harness.management.confirmAction(
        harness.fake.paseo,
        "ws-a",
        "stop",
        changed.token!,
      );
      assert.equal(done.status, "done");
      assert.equal(harness.fakeDocker.state.containers.get(containerName("ws-a"))?.running, false);
    } finally {
      harness.dispose();
    }
  });
});

test("unreadable usage is reported and treated as in use", async () => {
  await withTempDir(async (dir) => {
    const harness = createHarness({ dir });
    try {
      await addOwnWorkspace(harness, "ws-a");
      harness.fakeDocker.state.failProcessList = "process read failed";
      const overview = await harness.management.overview(harness.fake.paseo);
      const entry = overview.containers.find((candidate) => candidate.targetId === "ws-a");
      assert.ok(entry);
      assert.equal(entry.usage.unknown, true);
      assert.match(entry.usage.reasons.join(" "), /could not|treated as in use/i);
      const prepared = await harness.management.prepareAction(
        harness.fake.paseo,
        "ws-a",
        "stop",
      );
      assert.equal(prepared.impact.unknown, true);
      assert.equal(prepared.impact.needsConfirmation, true);
      assert.match(prepared.impact.interrupted.join(" "), /usage could not be checked/i);
    } finally {
      harness.dispose();
    }
  });
});

test("Stop stays stopped across status, pending apply and retry", async () => {
  await withTempDir(async (dir) => {
    const harness = createHarness({ dir, removalRetryMs: 30 });
    try {
      await addOwnWorkspace(harness, "ws-a");
      const name = containerName("ws-a");
      harness.setSettings({ image: "image-b" });
      harness.fakeDocker.state.images.add("image-b");
      const running = await harness.control.status(harness.fake.paseo, "ws-a");
      assert.deepEqual(running.pendingChanges, ["image"]);
      assert.ok(running.containerRunning);
      // Simulate stopping while a pending apply is armed: retry must not recreate/start it.
      harness.fakeDocker.state.containers.get(name)!.running = false;
      await sleep(100);
      assert.equal(harness.fakeDocker.state.containers.get(name)?.running, false);
      assert.notEqual(harness.fakeDocker.state.containers.get(name)?.image, "image-b");
      const stoppedStatus = await harness.control.status(harness.fake.paseo, "ws-a");
      assert.equal(stoppedStatus.containerRunning, false);
      assert.deepEqual(stoppedStatus.pendingChanges, ["image"]);
      await sleep(100);
      assert.equal(harness.fakeDocker.state.containers.get(name)?.running, false);

      // Starting it and pressing Stop keeps it stopped, and the pending change stays pending.
      harness.fakeDocker.state.containers.get(name)!.running = true;
      const prepared = await harness.management.prepareAction(
        harness.fake.paseo,
        "ws-a",
        "stop",
      );
      const result = await harness.management.confirmAction(
        harness.fake.paseo,
        "ws-a",
        "stop",
        prepared.token,
      );
      assert.equal(result.status, "done");
      assert.equal(harness.fakeDocker.state.containers.get(name)?.running, false);
      const imageAfterStop = harness.fakeDocker.state.containers.get(name)?.image;
      assert.notEqual(imageAfterStop, "image-b");
      await sleep(120);
      assert.equal(harness.fakeDocker.state.containers.get(name)?.running, false);
    } finally {
      harness.dispose();
    }
  });
});

test("Delete with a failing workspace removes nothing and names the workspace", async () => {
  await withTempDir(async (dir) => {
    const harness = createHarness({ dir });
    try {
      await addSharedWorkspaces(harness, ["ws-a", "ws-b"]);
      harness.fake.workspaces.get("ws-b")!.name = "Beta workspace";
      harness.fake.failMetadataIds.add("ws-b");
      const name = sharedContainerName(paseoHomeLabel(harness.paseoHome));
      const volume = sharedVolumeName(paseoHomeLabel(harness.paseoHome));
      const prepared = await harness.management.prepareAction(
        harness.fake.paseo,
        "shared",
        "delete",
      );
      assert.equal(prepared.impact.needsConfirmation, true);
      await assert.rejects(
        harness.management.confirmAction(
          harness.fake.paseo,
          "shared",
          "delete",
          prepared.token,
        ),
        /Could not turn off the container for Beta workspace/,
      );
      assert.ok(harness.fakeDocker.state.containers.has(name));
      assert.ok(harness.fakeDocker.state.volumes.has(volume));
      assert.equal(harness.fake.workspaces.get("ws-a")?.metadata["container-workspaces.enabled"], true);
      assert.equal(harness.fake.workspaces.get("ws-b")?.metadata["container-workspaces.enabled"], true);
    } finally {
      harness.dispose();
    }
  });
});

test("Delete of the shared container turns off every member and moves agents to the host", async () => {
  await withTempDir(async (dir) => {
    const harness = createHarness({ dir });
    try {
      await addSharedWorkspaces(harness, ["ws-a", "ws-b"]);
      harness.fake.addAgent({
        id: "agent-a",
        workspaceId: "ws-a",
        provider: "claude",
        status: "idle",
        metadata: {
          "container-workspaces.agent-side": "container",
          "container-workspaces.agent-target": "shared",
        },
      });
      harness.fake.addAgent({
        id: "agent-b-running",
        workspaceId: "ws-b",
        provider: "claude",
        status: "running",
        activeTurn: { id: "turn-1" },
        metadata: {
          "container-workspaces.agent-side": "container",
          "container-workspaces.agent-target": "shared",
        },
      });
      const name = sharedContainerName(paseoHomeLabel(harness.paseoHome));
      const volume = sharedVolumeName(paseoHomeLabel(harness.paseoHome));
      const prepared = await harness.management.prepareAction(
        harness.fake.paseo,
        "shared",
        "delete",
      );
      assert.equal(prepared.impact.workspaces.length, 2);
      assert.equal(prepared.impact.agents.length, 2);
      assert.equal(prepared.impact.needsConfirmation, true);
      const result = await harness.management.confirmAction(
        harness.fake.paseo,
        "shared",
        "delete",
        prepared.token,
      );
      assert.equal(result.status, "done");
      assert.equal(harness.fake.workspaces.get("ws-a")?.metadata["container-workspaces.enabled"], false);
      assert.equal(harness.fake.workspaces.get("ws-b")?.metadata["container-workspaces.enabled"], false);
      assert.equal(harness.fakeDocker.state.containers.has(name), false);
      assert.equal(harness.fakeDocker.state.volumes.has(volume), false);
      assert.ok(harness.fake.reloads.includes("agent-a"));
      assert.ok(harness.fake.reloads.includes("agent-b-running"));
      assert.equal(harness.fake.agents.get("agent-a")?.metadata?.["container-workspaces.agent-side"], "host");
      assert.equal(harness.fake.agents.get("agent-b-running")?.metadata?.["container-workspaces.agent-side"], "host");
    } finally {
      harness.dispose();
    }
  });
});

test("leftovers are withheld when the workspace list is incomplete", async () => {
  await withTempDir(async (dir) => {
    const harness = createHarness({ dir });
    try {
      await addOwnWorkspace(harness, "ws-a");
      const name = containerName("ws-a");
      harness.fake.workspaces.delete("ws-a");
      const complete = await harness.management.overview(harness.fake.paseo);
      assert.equal(complete.workspaceListComplete, true);
      assert.equal(complete.leftovers.length, 1);
      assert.equal(complete.containers.length, 0);

      harness.fake.failWorkspaceList = true;
      const incomplete = await harness.management.overview(harness.fake.paseo);
      assert.equal(incomplete.workspaceListComplete, false);
      assert.equal(incomplete.leftovers.length, 0);
      assert.equal(incomplete.containers.length, 1);
      assert.match(incomplete.warnings.join(" "), /workspace list/i);
      await assert.rejects(
        harness.management.prepareAction(harness.fake.paseo, "ws-a", "cleanup"),
        /Could not read the workspace list completely/,
      );
      assert.ok(harness.fakeDocker.state.containers.has(name));
      assert.deepEqual(complete.leftovers[0]?.workspaceNames, []);

      harness.fake.failWorkspaceList = false;
      const prepared = await harness.management.prepareAction(
        harness.fake.paseo,
        "ws-a",
        "cleanup",
      );
      assert.equal(prepared.impact.leftover, true);
      assert.equal(prepared.impact.needsConfirmation, true);
      assert.equal(
        (
          await harness.management.confirmAction(
            harness.fake.paseo,
            "ws-a",
            "cleanup",
            prepared.token,
          )
        ).status,
        "done",
      );
      assert.equal(harness.fakeDocker.state.containers.has(name), false);
      assert.equal(harness.fakeDocker.state.volumes.has(volumeName("ws-a")), false);
    } finally {
      harness.dispose();
    }
  });
});

test("Codex agents block Stop, reopen after Restart and move to the host on Delete", async () => {
  await withTempDir(async (dir) => {
    const harness = createHarness({ dir });
    try {
      await addOwnWorkspace(harness, "ws-a");
      harness.fake.addAgent({
        id: "codex-a",
        workspaceId: "ws-a",
        provider: "codex",
        status: "idle",
        metadata: {
          "container-workspaces.agent-side": "container",
          "container-workspaces.agent-target": "ws-a",
        },
      });
      harness.fake.addAgent({
        id: "codex-idle",
        workspaceId: "ws-a",
        provider: "codex",
        status: "idle",
        metadata: {
          "container-workspaces.agent-side": "container",
          "container-workspaces.agent-target": "ws-a",
        },
      });
      const name = containerName("ws-a");
      const overview = await harness.management.overview(harness.fake.paseo);
      const entry = overview.containers.find((item) => item.targetId === "ws-a");
      assert.equal(entry?.stopBlockedReason, CODEX_STOP_REASON);
      await assert.rejects(
        harness.management.prepareAction(harness.fake.paseo, "ws-a", "stop"),
        /Codex agent/,
      );
      assert.equal(harness.fakeDocker.state.containers.get(name)?.running, true);

      const restartPrepared = await harness.management.prepareAction(
        harness.fake.paseo,
        "ws-a",
        "restart",
      );
      assert.equal(restartPrepared.impact.needsConfirmation, true);
      harness.fake.reloads.length = 0;
      const restarted = await harness.management.confirmAction(
        harness.fake.paseo,
        "ws-a",
        "restart",
        restartPrepared.token,
      );
      assert.equal(restarted.status, "done");
      assert.ok(harness.fake.reloads.includes("codex-a"));
      assert.ok(harness.fake.reloads.includes("codex-idle"));
      assert.equal(harness.fake.agents.get("codex-a")?.metadata?.["container-workspaces.agent-side"], "container");
      assert.equal(harness.fake.agents.get("codex-idle")?.metadata?.["container-workspaces.agent-side"], "container");
      assert.equal(harness.fakeDocker.state.containers.get(name)?.running, true);

      harness.fake.agents.get("codex-a")!.status = "running";
      harness.fake.reloads.length = 0;
      const deletePrepared = await harness.management.prepareAction(
        harness.fake.paseo,
        "ws-a",
        "delete",
      );
      assert.equal(deletePrepared.impact.needsConfirmation, true);
      const deleted = await harness.management.confirmAction(
        harness.fake.paseo,
        "ws-a",
        "delete",
        deletePrepared.token,
      );
      assert.equal(deleted.status, "done");
      assert.ok(harness.fake.reloads.includes("codex-a"));
      assert.ok(harness.fake.reloads.includes("codex-idle"));
      assert.equal(harness.fake.agents.get("codex-a")?.metadata?.["container-workspaces.agent-side"], "host");
      assert.equal(harness.fake.agents.get("codex-idle")?.metadata?.["container-workspaces.agent-side"], "host");
      assert.equal(harness.fakeDocker.state.containers.has(name), false);
    } finally {
      harness.dispose();
    }
  });
});

test("a custom provider that extends Codex is treated as Codex from saved metadata", async () => {
  await withTempDir(async (dir) => {
    const harness = createHarness({ dir });
    try {
      await addOwnWorkspace(harness, "ws-a");
      harness.fake.addAgent({
        id: "work-gpt",
        workspaceId: "ws-a",
        provider: "work-gpt",
        status: "idle",
        metadata: {
          "container-workspaces.agent-side": "container",
          "container-workspaces.agent-target": "ws-a",
          "container-workspaces.agent-provider": "codex",
        },
      });
      const overview = await harness.management.overview(harness.fake.paseo);
      const entry = overview.containers.find((item) => item.targetId === "ws-a");
      assert.equal(entry?.stopBlockedReason, CODEX_STOP_REASON);
      await assert.rejects(
        harness.management.prepareAction(harness.fake.paseo, "ws-a", "stop"),
        /Codex agent/,
      );
      harness.fake.reloads.length = 0;
      const prepared = await harness.management.prepareAction(
        harness.fake.paseo,
        "ws-a",
        "restart",
      );
      const restarted = await harness.management.confirmAction(
        harness.fake.paseo,
        "ws-a",
        "restart",
        prepared.token,
      );
      assert.equal(restarted.status, "done");
      assert.deepEqual(harness.fake.reloads, ["work-gpt"]);
    } finally {
      harness.dispose();
    }
  });
});

test("reopening a Codex agent that waits for its container never deadlocks", async () => {
  await withTempDir(async (dir) => {
    const harness = createHarness({ dir });
    try {
      await addOwnWorkspace(harness, "ws-a");
      harness.fake.addAgent({
        id: "codex-a",
        workspaceId: "ws-a",
        provider: "codex",
        status: "idle",
        metadata: {
          "container-workspaces.agent-side": "container",
          "container-workspaces.agent-target": "ws-a",
        },
      });
      // Like agent.open.before: opening the agent waits for the container to be ready.
      let opened = 0;
      harness.fake.reloadGate = async () => {
        await Promise.race([
          harness.control.ensureWithLog(
            { id: "ws-a", cwd: join(harness.dir, "work", "ws-a"), metadata: OWN_METADATA },
            { settings: harness.settings, docker: harness.fakeDocker.docker },
            harness.fake.paseo,
          ),
          sleep(1000).then(() => {
            throw new Error("still being prepared");
          }),
        ]);
        opened += 1;
      };
      const prepared = await harness.management.prepareAction(harness.fake.paseo, "ws-a", "restart");
      const done = await harness.management.confirmAction(
        harness.fake.paseo,
        "ws-a",
        "restart",
        prepared.token,
      );
      assert.equal(done.status, "done");
      assert.equal(opened, 1);

      harness.fake.agents.get("codex-a")!.metadata = { "container-workspaces.agent-side": "host" };
      const status = await harness.control.setEnabled(harness.fake.paseo, "ws-a", true);
      assert.deepEqual(status.errors, []);
      assert.equal(opened, 2);
    } finally {
      harness.dispose();
    }
  });
});

test("workspaces without a container never count as users of the shared one", async () => {
  await withTempDir(async (dir) => {
    const root = join(dir, "work");
    await mkdir(join(root, "ws-on"), { recursive: true });
    await mkdir(join(root, "ws-plain"), { recursive: true });
    const harness = createHarness({
      dir,
      settings: { defaultMode: "shared", shared: { folders: [await realpath(root)] } },
    });
    try {
      harness.fake.addWorkspace("ws-on", join(root, "ws-on"), {
        "container-workspaces.enabled": true,
        "container-workspaces.container": { mode: "shared" },
      });
      harness.fake.addWorkspace("ws-plain", join(root, "ws-plain"), {});
      await harness.control.setEnabled(harness.fake.paseo, "ws-on", true);
      const overview = await harness.management.overview(harness.fake.paseo);
      assert.equal(overview.containers.length, 1);
      assert.equal(overview.containers[0]?.workspaceNames.length, 1);
      const prepared = await harness.management.prepareAction(harness.fake.paseo, "shared", "delete");
      assert.deepEqual(prepared.impact.workspaces.map((workspace) => workspace.id), ["ws-on"]);
      await harness.management.confirmAction(harness.fake.paseo, "shared", "delete", prepared.token);
      assert.deepEqual(harness.fake.workspaces.get("ws-plain")?.metadata, {});
    } finally {
      harness.dispose();
    }
  });
});

test("a confirmation survives work that ends or a changing process count", async () => {
  await withTempDir(async (dir) => {
    const harness = createHarness({ dir });
    try {
      await addOwnWorkspace(harness, "ws-a");
      harness.fakeDocker.state.processes.push({ pid: 98, args: "sleep 400" });
      const prepared = await harness.management.prepareAction(harness.fake.paseo, "ws-a", "stop");
      harness.fakeDocker.state.processes.push({ pid: 99, args: "sleep 401" });
      const done = await harness.management.confirmAction(
        harness.fake.paseo,
        "ws-a",
        "stop",
        prepared.token,
      );
      assert.equal(done.status, "done");
    } finally {
      harness.dispose();
    }
  });
});

test("an action waits for an in-flight launch and then stops the container", async () => {
  await withTempDir(async (dir) => {
    const harness = createHarness({ dir });
    try {
      await addOwnWorkspace(harness, "ws-a");
      const name = containerName("ws-a");
      const prepared = await harness.management.prepareAction(
        harness.fake.paseo,
        "ws-a",
        "stop",
      );
      let entered!: () => void;
      const enteredPromise = new Promise<void>((resolvePromise) => {
        entered = resolvePromise;
      });
      let release!: () => void;
      const gate = new Promise<void>((resolvePromise) => {
        release = resolvePromise;
      });
      // Below the manager's in-flight registry, so the launch is registered like a real one.
      const inner = harness.manager as unknown as {
        ensureInner(...args: unknown[]): Promise<unknown>;
      };
      const originalEnsureInner = inner.ensureInner.bind(harness.manager);
      inner.ensureInner = async (...args) => {
        entered();
        await gate;
        return originalEnsureInner(...args);
      };
      const workspace = {
        id: "ws-a",
        cwd: join(harness.dir, "work", "ws-a"),
        metadata: OWN_METADATA,
      };
      const launch = harness.control.ensureWithLog(
        workspace,
        {
          settings: harness.settings,
          docker: harness.fakeDocker.docker,
        },
        harness.fake.paseo,
      );
      await enteredPromise;
      const confirmPromise = harness.management.confirmAction(
        harness.fake.paseo,
        "ws-a",
        "stop",
        prepared.token,
      );
      await sleep(20);
      assert.equal(harness.fakeDocker.state.containers.get(name)?.running, true);
      release();
      await launch;
      const confirmed = await confirmPromise;
      assert.equal(confirmed.status, "done");
      assert.equal(harness.fakeDocker.state.containers.get(name)?.running, false);
    } finally {
      harness.dispose();
    }
  });
});

test("an action waits for a launch whose terminal preparation returned preparing", async () => {
  await withTempDir(async (dir) => {
    const harness = createHarness({ dir, prepareWaitMs: 10 });
    try {
      await addOwnWorkspace(harness, "ws-a");
      const name = containerName("ws-a");
      const prepared = await harness.management.prepareAction(
        harness.fake.paseo,
        "ws-a",
        "stop",
      );
      let entered!: () => void;
      const enteredPromise = new Promise<void>((resolvePromise) => {
        entered = resolvePromise;
      });
      let release!: () => void;
      const gate = new Promise<void>((resolvePromise) => {
        release = resolvePromise;
      });
      const originalRun = harness.fakeDocker.docker.run.bind(harness.fakeDocker.docker);
      let gated = false;
      harness.fakeDocker.docker.run = async (args, runOptions) => {
        if (!gated && args[0] === "container" && args[1] === "inspect") {
          gated = true;
          entered();
          await gate;
        }
        return originalRun(args, runOptions);
      };
      const preparing = await harness.control.prepareTerminal(
        harness.fake.paseo,
        "ws-a",
      );
      assert.equal(preparing.status, "preparing");
      await enteredPromise;
      const confirmPromise = harness.management.confirmAction(
        harness.fake.paseo,
        "ws-a",
        "stop",
        prepared.token,
      );
      await sleep(20);
      assert.equal(harness.fakeDocker.state.containers.get(name)?.running, true);
      release();
      const confirmed = await confirmPromise;
      assert.equal(confirmed.status, "done");
      assert.equal(harness.fakeDocker.state.containers.get(name)?.running, false);
    } finally {
      harness.dispose();
    }
  });
});

test("a failed Delete stops the container once nothing uses it, and can be repeated", async () => {
  await withTempDir(async (dir) => {
    const harness = createHarness({ dir });
    try {
      await addOwnWorkspace(harness, "ws-a");
      harness.fake.addAgent({
        id: "a1",
        workspaceId: "ws-a",
        status: "idle",
        metadata: { "container-workspaces.agent-side": "container" },
      });
      harness.fake.failReloadIds.add("a1");
      await assert.rejects(performAction(harness, "ws-a", "delete"), /reload failed/);
      const container = harness.fakeDocker.state.containers.get(containerName("ws-a"))!;
      harness.fake.failReloadIds.clear();
      await waitFor(() => !container.running, 2000);
      await performAction(harness, "ws-a", "delete");
      assert.equal(harness.fakeDocker.state.containers.size, 0);
    } finally {
      harness.dispose();
    }
  });
});
