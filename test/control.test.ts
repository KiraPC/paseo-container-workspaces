import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { createHash } from "node:crypto";
import {
  CODEX_TURN_REASON,
  CONTAINER_LABEL,
  ContainerManager,
  HOME_LABEL,
  SPEC_LABEL,
  WORKSPACE_LABEL,
  buildContainerSpec,
  containerName,
  paseoHomeLabel,
  resolveContainerTarget,
  sharedContainerName,
  sharedVolumeName,
  volumeName,
  type ContainerTarget,
} from "../server/container";
import {
  WorkspaceControl,
  terminalMarkerFromRequest,
  type ControlAgentRecord,
  type ControlManager,
  type ControlPaseo,
  type ControlScriptRecord,
  type ControlWorkspaceRecord,
} from "../server/control";
import { registerHooks } from "../server/hooks";
import { DockerCli } from "../server/docker";
import type { ContainerSettingsValues } from "../shared/settings";
import {
  CONTAINER_OFF_TERMINAL_MESSAGE,
  CONTAINER_TERMINAL_COMMAND,
  containerStatusSchema,
} from "../shared/control";
import { createFakeDocker } from "./fake-docker";
import { ProjectImageStore } from "../server/project-images";
import { DownloadNotApprovedError, DownloadStore } from "../server/downloads";

const allowAllDownloads = {
  isImageApproved: async () => true,
  isCodexEnabled: async () => true,
};

const settings: ContainerSettingsValues = {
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
  const dir = await mkdtemp(join(tmpdir(), "paseo-cw-control-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function waitFor(check: () => boolean, timeoutMs = 500): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 5));
  }
  assert.fail("timed out waiting for condition");
}

async function waitForAsync(
  check: () => Promise<boolean>,
  timeoutMs = 1000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 5));
  }
  assert.fail("timed out waiting for condition");
}

interface FakeWorkspace {
  metadata: Record<string, unknown>;
  workspaceDirectory: string;
  scripts: ControlScriptRecord[];
  projectId?: string | null;
  projectRootPath?: string | null;
  workspaceKind?: "directory" | "local_checkout" | "checkout" | "worktree" | null;
  worktreeSlug?: string | null;
}

interface FakeAgent extends ControlAgentRecord {
  refreshOverride?: () => ControlAgentRecord;
}

class FakePaseo {
  readonly workspaces = new Map<string, FakeWorkspace>();
  readonly agents = new Map<string, FakeAgent>();
  readonly metadataWrites: Array<{ id: string; patch: Record<string, unknown> }> = [];
  readonly reloads: string[] = [];
  failWorkspaceRefresh = false;
  failWorkspaceList = false;
  reloadGate?: (agentId: string) => Promise<void> | undefined;
  config: Record<string, unknown> = { providers: {} };
  readonly paseo: ControlPaseo;

  constructor() {
    const fakeThis = this;
    this.paseo = {
      config: {
        get: async () => ({ requestId: "r", config: this.config }),
      },
      workspaces: {
        list: async (options) => {
          if (fakeThis.failWorkspaceList) throw new Error("workspace list failed");
          const projectId = options?.filter?.projectId;
          return {
            entries: [...this.workspaces.entries()]
              .filter(([, workspace]) => !projectId || workspace.projectId === projectId)
              .map(([id, workspace]) => ({
                id,
                workspaceDirectory: workspace.workspaceDirectory,
                metadata: workspace.metadata,
                projectId: workspace.projectId ?? null,
                projectRootPath: workspace.projectRootPath ?? null,
                workspaceKind: workspace.workspaceKind ?? null,
                worktreeSlug: workspace.worktreeSlug ?? null,
              })),
            pageInfo: { hasMore: false, nextCursor: null },
          };
        },
        ref: (workspaceId: string) => ({
          refresh: async (): Promise<ControlWorkspaceRecord | null> => {
            if (this.failWorkspaceRefresh) throw new Error("workspace lookup failed");
            const workspace = this.workspaces.get(workspaceId);
            if (!workspace) return null;
            return {
              metadata: { ...workspace.metadata },
              workspaceDirectory: workspace.workspaceDirectory,
              scripts: workspace.scripts,
              projectId: workspace.projectId ?? null,
              projectRootPath: workspace.projectRootPath ?? null,
              workspaceKind: workspace.workspaceKind ?? null,
              worktreeSlug: workspace.worktreeSlug ?? null,
            };
          },
          setMetadata: async (patch: Record<string, unknown>) => {
            this.metadataWrites.push({ id: workspaceId, patch });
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
          const workspaceId = options?.filter?.workspaceId;
          const entries = [...this.agents.values()]
            .filter((agent) => !workspaceId || agent.workspaceId === workspaceId)
            .map((agent) => ({
              agent: {
                id: agent.id,
                workspaceId: agent.workspaceId,
                provider: agent.provider,
                status: agent.status,
                backgroundWork: agent.backgroundWork,
                activeTurn: agent.activeTurn,
                archivedAt: agent.archivedAt,
                metadata: agent.metadata ? { ...agent.metadata } : {},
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
                  metadata: agent.metadata ? { ...agent.metadata } : {},
                };
            return { agent: value };
          },
          reload: async () => {
            const gate = this.reloadGate?.(agentId);
            if (gate) await gate;
            this.reloads.push(agentId);
            const agent = this.agents.get(agentId);
            return agent
              ? {
                  agent: {
                    id: agent.id,
                    workspaceId: agent.workspaceId,
                    status: agent.status,
                    backgroundWork: agent.backgroundWork,
                    activeTurn: agent.activeTurn,
                    archivedAt: agent.archivedAt,
                    metadata: agent.metadata ? { ...agent.metadata } : {},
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
    metadata: Record<string, unknown> = {},
    details: {
      projectId?: string | null;
      projectRootPath?: string | null;
      workspaceKind?: "directory" | "local_checkout" | "checkout" | "worktree" | null;
      worktreeSlug?: string | null;
    } = {},
  ): void {
    this.workspaces.set(id, {
      metadata: { ...metadata },
      workspaceDirectory: cwd,
      scripts: [],
      projectId: details.projectId ?? null,
      projectRootPath: details.projectRootPath ?? null,
      workspaceKind: details.workspaceKind ?? null,
      worktreeSlug: details.worktreeSlug ?? null,
    });
  }

  addAgent(agent: FakeAgent): void {
    this.agents.set(agent.id, agent);
  }
}

function sharedNameFor(dir: string): string {
  return sharedContainerName(paseoHomeLabel(join(dir, "paseo")));
}

function resolveContainerTargetForTest(main: string, dir: string) {
  const paseoHome = join(dir, "paseo");
  return resolveContainerTarget(
    {
      id: "ws-b",
      cwd: main,
      metadata: { "container-workspaces.container": { mode: "shared" } },
    },
    {
      settings: { ...settings, defaultMode: "shared", shared: { folders: [main] } },
      mode: "shared",
      worktreesRoot: join(paseoHome, "worktrees"),
      sharedFolders: [main],
      paseoHome,
      paseoHomeHash: paseoHomeLabel(paseoHome),
    },
  );
}

function idleDocker(): DockerCli {
  return new DockerCli("/usr/local/bin/docker", async () => ({
    stdout: "",
    stderr: "",
    exitCode: 0,
  }));
}

function createControl(
  dir: string,
  fake: FakePaseo,
  options: {
    manager?: ControlManager;
    docker?: DockerCli;
    removalRetryMs?: number;
    removalRetryMaxMs?: number;
    prepareWaitMs?: number;
    terminalGraceMs?: number;
    markerTtlMs?: number;
    getSettings?: () => Promise<ContainerSettingsValues>;
    log?: (message: string) => void;
    projectImages?: ProjectImageStore;
    serverPaseo?: ControlPaseo;
    downloads?: {
      isImageApproved(image: string): Promise<boolean>;
      isCodexEnabled(): Promise<boolean>;
    };
  } = {},
): WorkspaceControl {
  const fakeDocker = createFakeDocker();
  return new WorkspaceControl({
    manager:
      options.manager ??
      new ContainerManager({ downloads: allowAllDownloads,
        host: {
          uid: 501,
          gid: 20,
          username: "tester",
          homeDir: join(dir, "home"),
        },
        paseoHome: join(dir, "paseo"),
        log: () => {},
      }),
    scripts: { bash: "/data/bin/bash", terminal: "/data/bin/terminal", command: "/data/bin/command" },
    getSettings: options.getSettings ?? (async () => settings),
    getDocker: () => options.docker ?? fakeDocker.docker,
    failureDir: join(dir, "failures"),
    downloads: options.downloads ?? allowAllDownloads,
    projectImages:
      options.projectImages ??
      new ProjectImageStore({
        filePath: join(dir, "project-images.json"),
        log: () => {},
      }),
    paseoHome: join(dir, "paseo"),
    serverPaseo: options.serverPaseo,
    log: options.log ?? (() => {}),
    removalRetryMs: options.removalRetryMs ?? 10,
    removalRetryMaxMs: options.removalRetryMaxMs,
    prepareWaitMs: options.prepareWaitMs ?? 50,
    terminalGraceMs: options.terminalGraceMs,
    markerTtlMs: options.markerTtlMs,
  });
}

function registerTestHooks(
  dir: string,
  fake: FakePaseo,
  manager: ControlManager,
  docker: DockerCli,
  control: WorkspaceControl,
) {
  const handlers = new Map<string, (...args: unknown[]) => Promise<unknown>>();
  const server = {
    addHook(name: string, handler: (...args: unknown[]) => Promise<unknown>) {
      handlers.set(name, handler);
      return () => {
        handlers.delete(name);
      };
    },
  } as unknown as PluginServerContext;
  const unregister = registerHooks(server, {
    manager,
    scripts: {
      bash: "/data/bin/bash",
      terminal: "/data/bin/terminal",
      command: "/data/bin/command",
    },
    getSettings: async () => settings,
    getDocker: () => docker,
    failureDir: join(dir, "failures"),
    log: () => {},
    control,
  });
  return { handlers, unregister };
}

async function setupWorkspace(dir: string, id: string, metadata: Record<string, unknown> = {}): Promise<string> {
  const cwd = join(dir, id);
  await mkdir(cwd, { recursive: true });
  return cwd;
}

test("workspace state follows metadata instead of staying sticky", async () => {
  await withTempDir(async (dir) => {
    const fake = new FakePaseo();
    const cwd = await setupWorkspace(dir, "ws-a", { "container-workspaces.enabled": true });
    fake.addWorkspace("ws-a", cwd, { "container-workspaces.enabled": true });
    const control = createControl(dir, fake);
    const first = await control.resolveWorkspaceAccess(fake.paseo, "ws-a", cwd);
    assert.equal(first.enabled, true);
    fake.workspaces.get("ws-a")!.metadata["container-workspaces.enabled"] = false;
    const second = await control.resolveWorkspaceAccess(fake.paseo, "ws-a", cwd);
    assert.equal(second.enabled, false);
    assert.equal(second.workspaceId, null);
    control.dispose();
  });
});

test("two workspaces sharing a directory do not change each other's switch", async () => {
  await withTempDir(async (dir) => {
    const fake = new FakePaseo();
    const cwd = await setupWorkspace(dir, "shared");
    fake.addWorkspace("ws-a", cwd, { "container-workspaces.enabled": true });
    fake.addWorkspace("ws-b", cwd, { "container-workspaces.enabled": true });
    const control = createControl(dir, fake);
    assert.equal((await control.resolveWorkspaceAccess(fake.paseo, "ws-a", cwd)).enabled, true);
    assert.equal((await control.resolveWorkspaceAccess(fake.paseo, "ws-b", cwd)).enabled, true);
    fake.workspaces.get("ws-a")!.metadata["container-workspaces.enabled"] = false;
    assert.equal((await control.resolveWorkspaceAccess(fake.paseo, "ws-a", cwd)).enabled, false);
    assert.equal((await control.resolveWorkspaceAccess(fake.paseo, "ws-b", cwd)).enabled, true);
    const byCwd = await control.resolveWorkspaceAccess(fake.paseo, null, cwd);
    assert.equal(byCwd.workspaceId, "ws-b");
    fake.workspaces.get("ws-b")!.metadata["container-workspaces.enabled"] = false;
    assert.equal((await control.resolveWorkspaceAccess(fake.paseo, "ws-b", cwd)).enabled, false);
    const none = await control.resolveWorkspaceAccess(fake.paseo, null, cwd);
    assert.equal(none.enabled, false);
    control.dispose();
  });
});

test("a failed lookup for a known-enabled workspace still fails closed", async () => {
  await withTempDir(async (dir) => {
    const fake = new FakePaseo();
    const cwd = await setupWorkspace(dir, "ws-a", { "container-workspaces.enabled": true });
    fake.addWorkspace("ws-a", cwd, { "container-workspaces.enabled": true });
    const control = createControl(dir, fake);
    const known = await control.resolveWorkspaceAccess(fake.paseo, "ws-a", cwd);
    assert.equal(known.enabled, true);
    fake.failWorkspaceRefresh = true;
    const failed = await control.resolveWorkspaceAccess(fake.paseo, "ws-a", cwd);
    assert.equal(failed.enabled, true);
    assert.equal(failed.workspaceId, "ws-a");
    assert.ok(failed.workspace);
    control.dispose();
  });
});

test("unknown workspace lookup failures refuse instead of falling back to the host", async () => {
  await withTempDir(async (dir) => {
    const fake = new FakePaseo();
    const cwd = await setupWorkspace(dir, "ws-unknown");
    fake.failWorkspaceRefresh = true;
    const control = createControl(dir, fake);
    await assert.rejects(
      control.resolveWorkspaceAccess(fake.paseo, "ws-unknown", cwd),
      /Could not read the workspace settings/,
    );
    control.dispose();
  });
});

test("turning on reloads only idle agents without background work", async () => {
  await withTempDir(async (dir) => {
    const fake = new FakePaseo();
    const cwd = await setupWorkspace(dir, "ws-a", { "container-workspaces.enabled": false });
    fake.addWorkspace("ws-a", cwd, { "container-workspaces.enabled": false });
    fake.addAgent({ id: "a-idle", workspaceId: "ws-a", status: "idle" });
    fake.addAgent({ id: "a-running", workspaceId: "ws-a", status: "running" });
    fake.addAgent({
      id: "a-background",
      workspaceId: "ws-a",
      status: "idle",
      backgroundWork: { count: 2 },
    });
    fake.addAgent({
      id: "a-flip",
      workspaceId: "ws-a",
      status: "idle",
      refreshOverride: () => ({
        id: "a-flip",
        workspaceId: "ws-a",
        status: "running",
        metadata: {},
      }),
    });
    const control = createControl(dir, fake);
    const status = await control.setEnabled(fake.paseo, "ws-a", true);
    assert.equal(status.enabled, true);
    assert.deepEqual(fake.reloads, ["a-idle"]);
    assert.equal(
      fake.agents.get("a-idle")?.metadata?.["container-workspaces.agent-side"],
      "container",
    );
    assert.equal(fake.agents.get("a-running")?.metadata?.["container-workspaces.agent-side"], undefined);
    assert.equal(status.pendingAgents, 3);
    control.dispose();
  });
});

test("concurrent on and off clicks are serialized and the last one wins", async () => {
  await withTempDir(async (dir) => {
    const fake = new FakePaseo();
    const cwd = await setupWorkspace(dir, "ws-a", { "container-workspaces.enabled": false });
    fake.addWorkspace("ws-a", cwd, { "container-workspaces.enabled": false });
    let releaseEnsure!: () => void;
    const ensureGate = new Promise<void>((resolvePromise) => {
      releaseEnsure = resolvePromise;
    });
    let ensureStarted!: () => void;
    const started = new Promise<void>((resolvePromise) => {
      ensureStarted = resolvePromise;
    });
    class GateManager implements ControlManager {
      containerExists = false;
      ensureCalls = 0;
      removeCalls = 0;
      active = 0;
      maxActive = 0;
      async ensureTarget() {
        this.ensureCalls += 1;
        this.active += 1;
        this.maxActive = Math.max(this.maxActive, this.active);
        ensureStarted();
        await ensureGate;
        this.containerExists = true;
        this.active -= 1;
        return {
          containerName: containerName("ws-a"),
          volumeName: "v",
          created: true,
          recreated: false,
          started: false,
          missingTools: [],
        };
      }
      async ensure() {
        return this.ensureTarget();
      }
      async removeTarget() {
        this.removeCalls += 1;
        this.containerExists = false;
        return {};
      }
      async remove() {
        return this.removeTarget();
      }
      async cleanupOrphans() {
        return {};
      }
      async hasManagedContainer() {
        return this.containerExists;
      }
      async containerState() {
        return { exists: this.containerExists, running: this.containerExists };
      }
    }
    const manager = new GateManager();
    const control = createControl(dir, fake, {
      manager,
      docker: idleDocker(),
      getSettings: async () => ({ ...settings, turnOffBehavior: "delete" }),
    });
    const onPromise = control.setEnabled(fake.paseo, "ws-a", true);
    await started;
    const offPromise = control.setEnabled(fake.paseo, "ws-a", false);
    releaseEnsure();
    const [onStatus, offStatus] = await Promise.all([onPromise, offPromise]);
    assert.equal(onStatus.enabled, true);
    assert.equal(offStatus.enabled, false);
    assert.equal(fake.workspaces.get("ws-a")?.metadata["container-workspaces.enabled"], false);
    assert.equal(manager.ensureCalls, 1);
    assert.equal(manager.removeCalls, 1);
    assert.equal(manager.maxActive, 1);
    assert.deepEqual(
      fake.metadataWrites.filter((write) => "container-workspaces.enabled" in write.patch),
      [
        {
          id: "ws-a",
          patch: {
            "container-workspaces.enabled": true,
            "container-workspaces.container": { mode: "own" },
          },
        },
        { id: "ws-a", patch: { "container-workspaces.enabled": false } },
      ],
    );
    control.dispose();
  });
});

test("deferred stop waits for container processes to finish and keeps the container", async () => {
  await withTempDir(async (dir) => {
    const fake = new FakePaseo();
    const cwd = await setupWorkspace(dir, "ws-a", { "container-workspaces.enabled": false });
    fake.addWorkspace("ws-a", cwd, { "container-workspaces.enabled": false });
    const fakeDocker = createFakeDocker();
    const control = createControl(dir, fake, {
      docker: fakeDocker.docker,
      removalRetryMs: 10,
    });
    await control.setEnabled(fake.paseo, "ws-a", true);
    const name = containerName("ws-a");
    assert.ok(fakeDocker.state.containers.has(name));
    fakeDocker.state.processes.push({ pid: 42, args: "npm run dev" });
    const off = await control.setEnabled(fake.paseo, "ws-a", false);
    assert.equal(off.enabled, false);
    assert.equal(off.inUse, true);
    assert.equal(fakeDocker.state.containers.get(name)?.running, true);
    fakeDocker.state.processes = fakeDocker.state.processes.filter(
      (process) => process.args !== "npm run dev",
    );
    await waitFor(() => fakeDocker.state.containers.get(name)?.running === false);
    assert.ok(fakeDocker.state.volumes.has(volumeName("ws-a")));
    control.dispose();
  });
});

test("turning off stops and keeps the container and home folder, and turning on starts it again", async () => {
  await withTempDir(async (dir) => {
    const fake = new FakePaseo();
    const cwd = await setupWorkspace(dir, "ws-a", { "container-workspaces.enabled": false });
    fake.addWorkspace("ws-a", cwd, { "container-workspaces.enabled": false });
    const fakeDocker = createFakeDocker();
    const control = createControl(dir, fake, { docker: fakeDocker.docker });
    await control.setEnabled(fake.paseo, "ws-a", true);
    const name = containerName("ws-a");
    const volumeNameForWorkspace = volumeName("ws-a");
    const container = fakeDocker.state.containers.get(name)!;
    const volume = fakeDocker.state.volumes.get(volumeNameForWorkspace);
    const off = await control.setEnabled(fake.paseo, "ws-a", false);
    assert.equal(off.enabled, false);
    assert.equal(fakeDocker.state.containers.get(name), container);
    assert.equal(container.running, false);
    assert.equal(fakeDocker.state.volumes.get(volumeNameForWorkspace), volume);
    assert.equal(fakeDocker.state.containers.size, 1);
    assert.equal(fakeDocker.state.volumes.size, 1);
    const on = await control.setEnabled(fake.paseo, "ws-a", true);
    assert.equal(on.enabled, true);
    assert.equal(fakeDocker.state.containers.get(name), container);
    assert.equal(container.running, true);
    assert.equal(fakeDocker.state.volumes.get(volumeNameForWorkspace), volume);
    assert.equal(fakeDocker.calls.filter((call) => call.args[0] === "run" && call.args.includes("--name")).length, 1);
    control.dispose();
  });
});

test("the delete turn-off setting removes the container and home folder", async () => {
  await withTempDir(async (dir) => {
    const fake = new FakePaseo();
    const cwd = await setupWorkspace(dir, "ws-a", { "container-workspaces.enabled": false });
    fake.addWorkspace("ws-a", cwd, { "container-workspaces.enabled": false });
    const fakeDocker = createFakeDocker();
    const control = createControl(dir, fake, {
      docker: fakeDocker.docker,
      getSettings: async () => ({ ...settings, turnOffBehavior: "delete" }),
    });
    await control.setEnabled(fake.paseo, "ws-a", true);
    const name = containerName("ws-a");
    assert.ok(fakeDocker.state.containers.has(name));
    await control.setEnabled(fake.paseo, "ws-a", false);
    assert.equal(fakeDocker.state.containers.has(name), false);
    assert.equal(fakeDocker.state.volumes.has(volumeName("ws-a")), false);
    control.dispose();
  });
});

test("changing mode away from own uses the turn-off setting for the old own container", async (t) => {
  for (const behavior of ["stop", "delete"] as const) {
    await t.test(behavior, async () => {
      await withTempDir(async (dir) => {
        const main = join(dir, "main");
        await mkdir(main, { recursive: true });
        const fake = new FakePaseo();
        fake.addWorkspace(
          "ws-a",
          main,
          {
            "container-workspaces.enabled": true,
            "container-workspaces.container": { mode: "own" },
          },
          { projectId: "p1", projectRootPath: main },
        );
        const fakeDocker = createFakeDocker();
        const control = createControl(dir, fake, {
          docker: fakeDocker.docker,
          removalRetryMs: 10,
          getSettings: async () => ({
            ...settings,
            turnOffBehavior: behavior,
            shared: { folders: [await realpath(main)] },
          }),
        });
        await control.setEnabled(fake.paseo, "ws-a", true);
        const ownName = containerName("ws-a");
        assert.ok(fakeDocker.state.containers.has(ownName));
        await control.updateWorkspaceConfig(fake.paseo, "ws-a", { mode: "shared" });
        if (behavior === "delete") {
          await waitFor(() => !fakeDocker.state.containers.has(ownName), 1000);
          assert.equal(fakeDocker.state.volumes.has(volumeName("ws-a")), false);
        } else {
          await waitFor(
            () => fakeDocker.state.containers.get(ownName)?.running === false,
            1000,
          );
          assert.ok(fakeDocker.state.containers.has(ownName));
          assert.ok(fakeDocker.state.volumes.has(volumeName("ws-a")));
        }
        assert.ok(
          fakeDocker.state.containers.has(sharedNameFor(dir)),
          "the new shared container exists",
        );
        control.dispose();
      });
    });
  }
});

test("archiving deletes the own container and home even when the workspace uses Shared", async () => {
  await withTempDir(async (dir) => {
    const main = join(dir, "main");
    const cwd = join(main, "a");
    await mkdir(cwd, { recursive: true });
    const fake = new FakePaseo();
    fake.addWorkspace(
      "ws-a",
      cwd,
      {
        "container-workspaces.enabled": true,
        "container-workspaces.container": { mode: "own" },
      },
      { projectId: "p1", projectRootPath: main },
    );
    const fakeDocker = createFakeDocker();
    const control = createControl(dir, fake, {
      docker: fakeDocker.docker,
      removalRetryMs: 10,
      getSettings: async () => ({
        ...settings,
        shared: { folders: [await realpath(main)] },
      }),
    });
    await control.setEnabled(fake.paseo, "ws-a", true);
    const ownName = containerName("ws-a");
    assert.ok(fakeDocker.state.containers.has(ownName));
    await control.updateWorkspaceConfig(fake.paseo, "ws-a", { mode: "shared" });
    const sharedName = sharedNameFor(dir);
    assert.ok(fakeDocker.state.containers.has(sharedName));
    const metadata = fake.workspaces.get("ws-a")!.metadata;
    const prepared = await control.archiveWorkspace(fake.paseo, {
      id: "ws-a",
      cwd,
      untrusted: false,
      metadata,
    });
    fake.workspaces.delete("ws-a");
    const removed = await control.removeArchivedWorkspace(fake.paseo, prepared.workspace);
    assert.equal(removed.removed, true);
    assert.equal(fakeDocker.state.containers.has(ownName), false);
    assert.equal(fakeDocker.state.volumes.has(volumeName("ws-a")), false);
    assert.ok(fakeDocker.state.containers.has(sharedName));
    assert.equal(fakeDocker.state.containers.get(sharedName)?.running, false);
    assert.ok(
      fakeDocker.state.volumes.has(sharedVolumeName(paseoHomeLabel(join(dir, "paseo")))),
    );
    control.dispose();
  });
});

test("archive removes a container even when the switch is off", async () => {
  await withTempDir(async (dir) => {
    const fake = new FakePaseo();
    const cwd = await setupWorkspace(dir, "ws-a", { "container-workspaces.enabled": false });
    fake.addWorkspace("ws-a", cwd, { "container-workspaces.enabled": false });
    const fakeDocker = createFakeDocker();
    const manager = new ContainerManager({ downloads: allowAllDownloads,
      host: { uid: 501, gid: 20, username: "tester", homeDir: join(dir, "home") },
      log: () => {},
    });
    const control = createControl(dir, fake, {
      manager,
      docker: fakeDocker.docker,
    });
    await manager.ensure(
      { id: "ws-a", cwd },
      { docker: fakeDocker.docker, settings },
    );
    assert.ok(fakeDocker.state.containers.has(containerName("ws-a")));
    const prepared = await control.archiveWorkspace(fake.paseo, {
      id: "ws-a",
      cwd,
      untrusted: false,
      metadata: { "container-workspaces.enabled": false },
    });
    assert.equal(prepared.needsRemoval, true);
    fake.workspaces.delete("ws-a");
    await control.removeArchivedWorkspace(fake.paseo, prepared.workspace);
    assert.equal(fakeDocker.state.containers.has(containerName("ws-a")), false);
    control.dispose();
  });
});

test("container terminal marker is one-use and does not leak", async () => {
  await withTempDir(async (dir) => {
    const fake = new FakePaseo();
    const cwd = await setupWorkspace(dir, "ws-a", { "container-workspaces.enabled": true });
    fake.addWorkspace("ws-a", cwd, { "container-workspaces.enabled": true });
    const fakeDocker = createFakeDocker();
    const manager = new ContainerManager({ downloads: allowAllDownloads,
      host: { uid: 501, gid: 20, username: "tester", homeDir: join(dir, "home") },
      log: () => {},
    });
    const control = createControl(dir, fake, {
      manager,
      docker: fakeDocker.docker,
    });
    const handlers = new Map<string, (...args: unknown[]) => Promise<unknown>>();
    const server = {
      addHook(name: string, handler: (...args: unknown[]) => Promise<unknown>) {
        handlers.set(name, handler);
        return () => {
          handlers.delete(name);
        };
      },
    } as unknown as PluginServerContext;
    const unregister = registerHooks(server, {
      manager,
      scripts: {
        bash: "/data/bin/bash",
        terminal: "/data/bin/terminal",
        command: "/data/bin/command",
      },
      getSettings: async () => settings,
      getDocker: () => fakeDocker.docker,
      failureDir: join(dir, "failures"),
      log: () => {},
      control,
    });
    const prepared = await control.prepareTerminal(fake.paseo, "ws-a");
    assert.equal(prepared.status, "ready");
    assert.ok(prepared.marker);
    assert.ok(fakeDocker.state.containers.has(containerName("ws-a")));
    const request = {
      workspaceId: "ws-a",
      cwd,
      command: CONTAINER_TERMINAL_COMMAND,
      args: [prepared.marker!],
      env: { CUSTOM: "1" },
      source: "client",
      name: "Container terminal",
      input: null,
      wrap: undefined,
    };
    assert.equal(terminalMarkerFromRequest(request), prepared.marker);
    const hook = handlers.get("terminal.create.before");
    assert.ok(hook);
    const result = (await hook({ request }, { paseo: fake.paseo, signal: new AbortController().signal })) as {
      env: Record<string, string>;
      wrap: string[];
    };
    assert.equal(result.wrap[0], "/data/bin/terminal");
    assert.equal(result.wrap[2], containerName("ws-a"));
    assert.equal(result.env.CUSTOM, "1");
    assert.equal(result.env.PASEO_CW_TERMINAL_TITLE, "Container terminal");
    assert.ok(!JSON.stringify(result.env).includes(prepared.marker!));
    assert.ok(!JSON.stringify(result.wrap).includes(prepared.marker!));
    assert.equal(fake.workspaces.get("ws-a")?.metadata["container-workspaces.enabled"], true);

    await assert.rejects(
      hook({ request }, { paseo: fake.paseo, signal: new AbortController().signal }),
      /marker is invalid or was already used/,
    );

    const unknown = await control.prepareTerminal(fake.paseo, "ws-a");
    fake.failWorkspaceRefresh = true;
    await assert.rejects(
      hook(
        {
          request: {
            ...request,
            args: [unknown.marker!],
          },
        },
        { paseo: fake.paseo, signal: new AbortController().signal },
      ),
      /workspace lookup failed/,
    );
    unregister();
    control.dispose();
  });
});

test("prepareTerminal refuses while the switch is off and starts nothing", async () => {
  await withTempDir(async (dir) => {
    const fake = new FakePaseo();
    const cwd = await setupWorkspace(dir, "ws-a", { "container-workspaces.enabled": false });
    fake.addWorkspace("ws-a", cwd, { "container-workspaces.enabled": false });
    const fakeDocker = createFakeDocker();
    const control = createControl(dir, fake, { docker: fakeDocker.docker });
    await assert.rejects(
      control.prepareTerminal(fake.paseo, "ws-a"),
      /The container is off in this workspace/,
    );
    assert.equal(fakeDocker.state.containers.size, 0);
    control.dispose();
  });
});

test("prepareTerminal reports preparing while the container ensure is still running", async () => {
  await withTempDir(async (dir) => {
    const fake = new FakePaseo();
    const cwd = await setupWorkspace(dir, "ws-a", { "container-workspaces.enabled": true });
    fake.addWorkspace("ws-a", cwd, { "container-workspaces.enabled": true });
    let release!: () => void;
    const gate = new Promise<void>((resolvePromise) => {
      release = resolvePromise;
    });
    class GateManager implements ControlManager {
      async ensureTarget() {
        await gate;
        return {
          containerName: containerName("ws-a"),
          volumeName: "v",
          created: true,
          recreated: false,
          started: false,
          missingTools: [],
        };
      }
      async ensure() {
        return this.ensureTarget();
      }
      async removeTarget() {
        return {};
      }
      async remove() {
        return {};
      }
      async cleanupOrphans() {
        return {};
      }
      async hasManagedContainer() {
        return false;
      }
      async containerState() {
        return { exists: true, running: true };
      }
    }
    const control = createControl(dir, fake, {
      manager: new GateManager(),
      docker: idleDocker(),
      prepareWaitMs: 10,
    });
    const first = await control.prepareTerminal(fake.paseo, "ws-a");
    assert.deepEqual(first, { status: "preparing", marker: null });
    release();
    await waitFor(() => true);
    const second = await control.prepareTerminal(fake.paseo, "ws-a");
    assert.equal(second.status, "ready");
    assert.ok(second.marker);
    control.dispose();
  });
});

test("archive removes a container unconditionally even with a live process", async () => {
  await withTempDir(async (dir) => {
    const fake = new FakePaseo();
    const cwd = await setupWorkspace(dir, "ws-a", { "container-workspaces.enabled": false });
    fake.addWorkspace("ws-a", cwd, { "container-workspaces.enabled": false });
    const fakeDocker = createFakeDocker();
    const manager = new ContainerManager({ downloads: allowAllDownloads,
      host: { uid: 501, gid: 20, username: "tester", homeDir: join(dir, "home") },
      log: () => {},
    });
    const control = createControl(dir, fake, { manager, docker: fakeDocker.docker });
    await manager.ensure({ id: "ws-a", cwd }, { docker: fakeDocker.docker, settings });
    fakeDocker.state.processes.push({ pid: 42, args: "sleep 600" });
    const prepared = await control.archiveWorkspace(fake.paseo, {
      id: "ws-a",
      cwd,
      untrusted: false,
      metadata: { "container-workspaces.enabled": false },
    });
    assert.equal(prepared.needsRemoval, true);
    fake.workspaces.delete("ws-a");
    const removed = await control.removeArchivedWorkspace(fake.paseo, prepared.workspace);
    assert.deepEqual(removed.errors, []);
    assert.equal(fakeDocker.state.containers.has(containerName("ws-a")), false);
    control.dispose();
  });
});

test("status counts only the workspace's terminals in the container", async () => {
  await withTempDir(async (dir) => {
    const fake = new FakePaseo();
    const cwd = await setupWorkspace(dir, "ws-a", { "container-workspaces.enabled": false });
    fake.addWorkspace("ws-a", cwd, { "container-workspaces.enabled": false });
    const fakeDocker = createFakeDocker();
    const control = createControl(dir, fake, { docker: fakeDocker.docker });
    await control.setEnabled(fake.paseo, "ws-a", true);
    fakeDocker.state.processes.push(
      { pid: 42, args: "bash", tag: "paseo-cw-terminal-ws-a-1-1-1" },
      { pid: 43, args: "vim", tag: "paseo-cw-terminal-ws-a-1-1-1" },
      { pid: 44, args: "bash", tag: "paseo-cw-terminal-ws-a-2-2-2" },
      { pid: 45, args: "bash", tag: "paseo-cw-terminal-ws-b-3-3-3" },
      { pid: 46, args: "npm test", tag: "paseo-cw-agent-ws-a-4-4-4" },
    );
    const status = await control.status(fake.paseo, "ws-a");
    assert.equal(status.openTerminals, 2);
    control.dispose();
  });
});

test("host scripts do not block stopping the container", async () => {
  await withTempDir(async (dir) => {
    const fake = new FakePaseo();
    const cwd = await setupWorkspace(dir, "ws-a", { "container-workspaces.enabled": false });
    fake.addWorkspace("ws-a", cwd, { "container-workspaces.enabled": false });
    fake.workspaces.get("ws-a")!.scripts = [{ lifecycle: "running", scriptName: "dev" }];
    const fakeDocker = createFakeDocker();
    const control = createControl(dir, fake, { docker: fakeDocker.docker, removalRetryMs: 500 });
    await control.setEnabled(fake.paseo, "ws-a", true);
    const name = containerName("ws-a");
    assert.ok(fakeDocker.state.containers.has(name));
    const off = await control.setEnabled(fake.paseo, "ws-a", false);
    assert.equal(off.enabled, false);
    assert.equal(off.inUse, false);
    assert.equal(fakeDocker.state.containers.has(name), true);
    assert.equal(fakeDocker.state.containers.get(name)?.running, false);
    assert.equal(off.openTerminals, 0);
    assert.equal(off.runningScripts, 1);
    control.dispose();
  });
});

test("deferred removal cannot remove a container prepared by a concurrent turn-on", async () => {
  await withTempDir(async (dir) => {
    const fake = new FakePaseo();
    const cwd = await setupWorkspace(dir, "ws-a", { "container-workspaces.enabled": false });
    fake.addWorkspace("ws-a", cwd, { "container-workspaces.enabled": false });
    let exists = false;
    let releaseRemoval!: () => void;
    const removalGate = new Promise<void>((resolvePromise) => {
      releaseRemoval = resolvePromise;
    });
    let removalStarted!: () => void;
    const removalStartedPromise = new Promise<void>((resolvePromise) => {
      removalStarted = resolvePromise;
    });
    let blockRemoval = false;
    class RaceManager implements ControlManager {
      async ensureTarget() {
        exists = true;
        return {
          containerName: containerName("ws-a"),
          volumeName: "v",
          created: true,
          recreated: false,
          started: false,
          missingTools: [],
        };
      }
      async ensure() {
        return this.ensureTarget();
      }
      async removeTarget() {
        if (blockRemoval) {
          removalStarted();
          await removalGate;
        }
        exists = false;
        return {};
      }
      async remove() {
        return this.removeTarget();
      }
      async cleanupOrphans() {
        return {};
      }
      async hasManagedContainer() {
        return exists;
      }
      async containerState() {
        return { exists, running: exists };
      }
    }
    const manager = new RaceManager();
    const fakeDocker = createFakeDocker();
    const control = createControl(dir, fake, {
      manager,
      docker: fakeDocker.docker,
      removalRetryMs: 10_000,
      getSettings: async () => ({ ...settings, turnOffBehavior: "delete" }),
    });
    await control.setEnabled(fake.paseo, "ws-a", true);
    fakeDocker.state.processes.push({ pid: 42, args: "sleep 600" });
    // Removal is blocked by a process, so a deferred entry is created.
    await control.setEnabled(fake.paseo, "ws-a", false);
    fakeDocker.state.processes = [];
    assert.equal(exists, true);
    blockRemoval = true;
    const retry = (control as unknown as { retryDeferredRemoval(id: string): Promise<void> })
      .retryDeferredRemoval("ws-a");
    await removalStartedPromise;
    const turnOn = control.setEnabled(fake.paseo, "ws-a", true);
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 20));
    releaseRemoval();
    await Promise.all([retry, turnOn]);
    assert.equal(fake.workspaces.get("ws-a")?.metadata["container-workspaces.enabled"], true);
    assert.equal(exists, true);
    control.dispose();
  });
});

test("consuming a terminal marker keeps the target in use for a short grace period", async () => {
  await withTempDir(async (dir) => {
    const fake = new FakePaseo();
    const cwd = await setupWorkspace(dir, "ws-a", { "container-workspaces.enabled": true });
    fake.addWorkspace("ws-a", cwd, { "container-workspaces.enabled": true });
    const fakeDocker = createFakeDocker();
    const manager = new ContainerManager({ downloads: allowAllDownloads,
      host: { uid: 501, gid: 20, username: "tester", homeDir: join(dir, "home") },
      log: () => {},
    });
    const control = createControl(dir, fake, {
      manager,
      docker: fakeDocker.docker,
      removalRetryMs: 10,
      terminalGraceMs: 50,
      markerTtlMs: 10_000,
    });
    const prepared = await control.prepareTerminal(fake.paseo, "ws-a");
    assert.equal(prepared.status, "ready");
    await control.handleContainerTerminalRequest(fake.paseo, {
      workspaceId: "ws-a",
      cwd,
      command: CONTAINER_TERMINAL_COMMAND,
      args: [prepared.marker!],
      env: {},
    });
    const off = await control.setEnabled(fake.paseo, "ws-a", false);
    assert.equal(off.inUse, true);
    const name = containerName("ws-a");
    assert.equal(fakeDocker.state.containers.get(name)?.running, true);
    await waitFor(() => fakeDocker.state.containers.get(name)?.running === false, 1000);
    assert.ok(fakeDocker.state.containers.has(name));
    control.dispose();
  });
});

test("unused terminal markers expire", async () => {
  await withTempDir(async (dir) => {
    const fake = new FakePaseo();
    const cwd = await setupWorkspace(dir, "ws-a", { "container-workspaces.enabled": true });
    fake.addWorkspace("ws-a", cwd, { "container-workspaces.enabled": true });
    const fakeDocker = createFakeDocker();
    const manager = new ContainerManager({ downloads: allowAllDownloads,
      host: { uid: 501, gid: 20, username: "tester", homeDir: join(dir, "home") },
      log: () => {},
    });
    const control = createControl(dir, fake, {
      manager,
      docker: fakeDocker.docker,
      removalRetryMs: 10,
      markerTtlMs: 30,
      terminalGraceMs: 10_000,
    });
    const prepared = await control.prepareTerminal(fake.paseo, "ws-a");
    assert.equal(prepared.status, "ready");
    const off = await control.setEnabled(fake.paseo, "ws-a", false);
    assert.equal(off.inUse, true);
    const name = containerName("ws-a");
    assert.equal(fakeDocker.state.containers.get(name)?.running, true);
    await waitFor(() => fakeDocker.state.containers.get(name)?.running === false, 1000);
    assert.ok(fakeDocker.state.containers.has(name));
    await assert.rejects(
      control.handleContainerTerminalRequest(fake.paseo, {
        workspaceId: "ws-a",
        cwd,
        command: CONTAINER_TERMINAL_COMMAND,
        args: [prepared.marker!],
        env: {},
      }),
      /marker is invalid or was already used/,
    );
    control.dispose();
  });
});

test("agent.turn.after moves an idle agent whose side differs from the switch", async () => {
  await withTempDir(async (dir) => {
    const fake = new FakePaseo();
    const cwd = await setupWorkspace(dir, "ws-a", { "container-workspaces.enabled": false });
    fake.addWorkspace("ws-a", cwd, { "container-workspaces.enabled": false });
    fake.addAgent({
      id: "a-container",
      workspaceId: "ws-a",
      status: "idle",
      metadata: { "container-workspaces.agent-side": "container" },
    });
    fake.addAgent({
      id: "a-busy",
      workspaceId: "ws-a",
      status: "idle",
      metadata: { "container-workspaces.agent-side": "container" },
      refreshOverride: () => ({
        id: "a-busy",
        workspaceId: "ws-a",
        status: "running",
        metadata: { "container-workspaces.agent-side": "container" },
      }),
    });
    const fakeDocker = createFakeDocker();
    const manager = new ContainerManager({ downloads: allowAllDownloads,
      host: { uid: 501, gid: 20, username: "tester", homeDir: join(dir, "home") },
      log: () => {},
    });
    const control = createControl(dir, fake, { manager, docker: fakeDocker.docker });
    const { handlers, unregister } = registerTestHooks(dir, fake, manager, fakeDocker.docker, control);
    const hook = handlers.get("agent.turn.after");
    assert.ok(hook);
    await hook(
      { agent: { id: "a-container", workspaceId: "ws-a" }, turnId: "t1", outcome: { kind: "completed" } },
      { paseo: fake.paseo, signal: new AbortController().signal },
    );
    assert.deepEqual(fake.reloads, ["a-container"]);
    assert.equal(
      fake.agents.get("a-container")?.metadata?.["container-workspaces.agent-side"],
      "host",
    );
    await hook(
      { agent: { id: "a-busy", workspaceId: "ws-a" }, turnId: "t2", outcome: { kind: "completed" } },
      { paseo: fake.paseo, signal: new AbortController().signal },
    );
    assert.deepEqual(fake.reloads, ["a-container"]);
    unregister();
    control.dispose();
  });
});

test("startup stops kept containers for explicitly switched-off workspaces only", async () => {
  await withTempDir(async (dir) => {
    const fake = new FakePaseo();
    const offCwd = await setupWorkspace(dir, "ws-off", { "container-workspaces.enabled": false });
    const terminalCwd = await setupWorkspace(dir, "ws-terminal");
    fake.addWorkspace("ws-off", offCwd, { "container-workspaces.enabled": false });
    fake.addWorkspace("ws-terminal", terminalCwd, {});
    const fakeDocker = createFakeDocker();
    const manager = new ContainerManager({ downloads: allowAllDownloads,
      host: { uid: 501, gid: 20, username: "tester", homeDir: join(dir, "home") },
      log: () => {},
    });
    await manager.ensure({ id: "ws-off", cwd: offCwd }, { docker: fakeDocker.docker, settings });
    await manager.ensure({ id: "ws-terminal", cwd: terminalCwd }, { docker: fakeDocker.docker, settings });
    const control = createControl(dir, fake, {
      manager,
      docker: fakeDocker.docker,
      removalRetryMs: 10,
    });
    await control.maybeCleanupOrphans(fake.paseo);
    await waitFor(
      () => fakeDocker.state.containers.get(containerName("ws-off"))?.running === false,
      1000,
    );
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 40));
    assert.equal(fakeDocker.state.containers.get(containerName("ws-off"))?.running, false);
    assert.ok(fakeDocker.state.volumes.has(volumeName("ws-off")));
    assert.equal(fakeDocker.state.containers.get(containerName("ws-terminal"))?.running, true);
    control.dispose();
  });
});

test("removal errors are retried with backoff and logged once while unchanged", async () => {
  await withTempDir(async (dir) => {
    const fake = new FakePaseo();
    const cwd = await setupWorkspace(dir, "ws-a", { "container-workspaces.enabled": false });
    fake.addWorkspace("ws-a", cwd, { "container-workspaces.enabled": false });
    let exists = false;
    let removeAttempts = 0;
    class FailingManager implements ControlManager {
      async ensureTarget() {
        exists = true;
        return {
          containerName: containerName("ws-a"),
          volumeName: "v",
          created: true,
          recreated: false,
          started: false,
          missingTools: [],
        };
      }
      async ensure() {
        return this.ensureTarget();
      }
      async removeTarget() {
        removeAttempts += 1;
        throw new Error("docker remove failed");
      }
      async remove() {
        return this.removeTarget();
      }
      async cleanupOrphans() {
        return {};
      }
      async hasManagedContainer() {
        return exists;
      }
      async containerState() {
        return { exists, running: exists };
      }
    }
    const logs: string[] = [];
    const control = createControl(dir, fake, {
      manager: new FailingManager(),
      docker: idleDocker(),
      removalRetryMs: 5,
      removalRetryMaxMs: 20,
      log: (message) => logs.push(message),
      getSettings: async () => ({ ...settings, turnOffBehavior: "delete" }),
    });
    await control.setEnabled(fake.paseo, "ws-a", true);
    const off = await control.setEnabled(fake.paseo, "ws-a", false);
    assert.ok(off.errors.some((error) => error.includes("docker remove failed")));
    await waitFor(() => removeAttempts >= 3, 1000);
    const repeated = logs.filter((line) => line.includes("docker remove failed"));
    assert.equal(repeated.length, 1);
    control.dispose();
  });
});

test("a known switched-off workspace returns host even when a terminal container exists", async () => {
  await withTempDir(async (dir) => {
    const fake = new FakePaseo();
    const cwd = await setupWorkspace(dir, "ws-a", { "container-workspaces.enabled": false });
    fake.addWorkspace("ws-a", cwd, { "container-workspaces.enabled": false });
    const fakeDocker = createFakeDocker();
    const manager = new ContainerManager({ downloads: allowAllDownloads,
      host: { uid: 501, gid: 20, username: "tester", homeDir: join(dir, "home") },
      log: () => {},
    });
    const control = createControl(dir, fake, { manager, docker: fakeDocker.docker });
    assert.equal((await control.resolveWorkspaceAccess(fake.paseo, "ws-a", cwd)).enabled, false);
    await manager.ensure({ id: "ws-a", cwd }, { docker: fakeDocker.docker, settings });
    fake.workspaces.delete("ws-a");
    const access = await control.resolveWorkspaceAccess(fake.paseo, "ws-a", cwd);
    assert.equal(access.enabled, false);
    assert.equal(access.workspaceId, null);
    control.dispose();
  });
});

test("failed archive removal is retried with backoff", async () => {
  await withTempDir(async (dir) => {
    const fake = new FakePaseo();
    const cwd = await setupWorkspace(dir, "ws-a", { "container-workspaces.enabled": false });
    fake.addWorkspace("ws-a", cwd, { "container-workspaces.enabled": false });
    let exists = true;
    let attempts = 0;
    class ArchiveFailManager implements ControlManager {
      async ensureTarget() {
        exists = true;
        return {
          containerName: containerName("ws-a"),
          volumeName: "v",
          created: true,
          recreated: false,
          started: false,
          missingTools: [],
        };
      }
      async ensure() {
        return this.ensureTarget();
      }
      async removeTarget() {
        attempts += 1;
        if (attempts === 1) throw new Error("archive remove failed");
        exists = false;
        return {};
      }
      async remove() {
        return this.removeTarget();
      }
      async cleanupOrphans() {
        return {};
      }
      async hasManagedContainer() {
        return exists;
      }
      async containerState() {
        return { exists, running: exists };
      }
    }
    const logs: string[] = [];
    const control = createControl(dir, fake, {
      manager: new ArchiveFailManager(),
      docker: idleDocker(),
      removalRetryMs: 5,
      removalRetryMaxMs: 20,
      log: (message) => logs.push(message),
    });
    const prepared = await control.archiveWorkspace(fake.paseo, {
      id: "ws-a",
      cwd,
      untrusted: false,
      metadata: { "container-workspaces.enabled": false },
    });
    fake.workspaces.delete("ws-a");
    const first = await control.removeArchivedWorkspace(fake.paseo, prepared.workspace);
    assert.equal(first.removed, false);
    assert.ok(first.errors.some((error) => error.includes("archive remove failed")));
    await waitFor(() => exists === false, 1000);
    assert.ok(attempts >= 2);
    assert.equal(
      logs.filter((line) => line.includes("archive remove failed")).length,
      1,
    );
    control.dispose();
  });
});

test("deferred removal retries reconcile idle agents with finished background work", async () => {
  await withTempDir(async (dir) => {
    const fake = new FakePaseo();
    const cwd = await setupWorkspace(dir, "ws-a", { "container-workspaces.enabled": false });
    fake.addWorkspace("ws-a", cwd, { "container-workspaces.enabled": false });
    const fakeDocker = createFakeDocker();
    const manager = new ContainerManager({ downloads: allowAllDownloads,
      host: { uid: 501, gid: 20, username: "tester", homeDir: join(dir, "home") },
      log: () => {},
    });
    const control = createControl(dir, fake, {
      manager,
      docker: fakeDocker.docker,
      removalRetryMs: 10,
    });
    await control.setEnabled(fake.paseo, "ws-a", true);
    fake.addAgent({
      id: "a-bg",
      workspaceId: "ws-a",
      status: "idle",
      backgroundWork: { count: 1 },
      metadata: { "container-workspaces.agent-side": "container" },
    });
    const off = await control.setEnabled(fake.paseo, "ws-a", false);
    assert.equal(off.inUse, true);
    const name = containerName("ws-a");
    assert.equal(fakeDocker.state.containers.get(name)?.running, true);
    fake.agents.get("a-bg")!.backgroundWork = { count: 0 };
    await waitFor(() => fakeDocker.state.containers.get(name)?.running === false, 1000);
    assert.ok(fakeDocker.state.containers.has(name));
    assert.ok(fakeDocker.state.volumes.has(volumeName("ws-a")));
    assert.ok(fake.reloads.includes("a-bg"));
    assert.equal(fake.agents.get("a-bg")?.metadata?.["container-workspaces.agent-side"], "host");
    control.dispose();
  });
});


test("shared container survives one member switching off or archiving while another uses it", async () => {
  await withTempDir(async (dir) => {
    const main = join(dir, "main");
    await mkdir(main, { recursive: true });
    const paseoHome = join(dir, "paseo");
    const folder = join(paseoHome, "worktrees");
    const cwdA = join(folder, "a");
    const cwdB = join(folder, "b");
    await mkdir(cwdA, { recursive: true });
    await mkdir(cwdB, { recursive: true });
    const fake = new FakePaseo();
    const metadata = {
      "container-workspaces.enabled": true,
      "container-workspaces.container": { mode: "shared" },
    };
    fake.addWorkspace("ws-a", cwdA, metadata, {
      projectId: "p1",
      projectRootPath: main,
      workspaceKind: "worktree",
      worktreeSlug: "a",
    });
    fake.addWorkspace("ws-b", cwdB, metadata, {
      projectId: "p2",
      projectRootPath: main,
      workspaceKind: "worktree",
      worktreeSlug: "b",
    });
    const fakeDocker = createFakeDocker();
    const manager = new ContainerManager({ downloads: allowAllDownloads,
      host: { uid: 501, gid: 20, username: "tester", homeDir: join(dir, "home") },
      paseoHome,
      log: () => {},
    });
    const control = createControl(dir, fake, {
      manager,
      docker: fakeDocker.docker,
      removalRetryMs: 10,
      getSettings: async () => ({
        ...settings,
        shared: { folders: [await realpath(main)] },
      }),
    });
    await control.setEnabled(fake.paseo, "ws-a", true);
    const sharedName = sharedNameFor(dir);
    assert.ok(fakeDocker.state.containers.has(sharedName));
    assert.equal(fakeDocker.state.containers.has(containerName("ws-a")), false);
    fakeDocker.state.processes.push({ pid: 42, args: "sleep 300" });
    const offA = await control.setEnabled(fake.paseo, "ws-a", false);
    assert.equal(offA.inUse, true);
    assert.ok(fakeDocker.state.containers.has(sharedName));

    const archived = await control.archiveWorkspace(fake.paseo, {
      id: "ws-a",
      cwd: cwdA,
      untrusted: false,
      metadata: fake.workspaces.get("ws-a")!.metadata,
    });
    fake.workspaces.delete("ws-a");
    const removed = await control.removeArchivedWorkspace(fake.paseo, archived.workspace);
    assert.equal(removed.removed, false);
    assert.ok(fakeDocker.state.containers.has(sharedName));

    const offB = await control.setEnabled(fake.paseo, "ws-b", false);
    assert.equal(offB.inUse, true);
    assert.equal(fakeDocker.state.containers.get(sharedName)?.running, true);
    fakeDocker.state.processes = fakeDocker.state.processes.filter((p) => p.args !== "sleep 300");
    await waitFor(
      () => fakeDocker.state.containers.get(sharedName)?.running === false,
      1000,
    );
    assert.ok(fakeDocker.state.containers.has(sharedName));
    assert.ok(fakeDocker.state.volumes.has(sharedVolumeName(paseoHomeLabel(join(dir, "paseo")))));
    control.dispose();
  });
});

test("limit changes update a running container in place and a refused change stays pending", async () => {
  await withTempDir(async (dir) => {
    const fake = new FakePaseo();
    const cwd = await setupWorkspace(dir, "ws-a", { "container-workspaces.enabled": false });
    fake.addWorkspace("ws-a", cwd, { "container-workspaces.enabled": false });
    const fakeDocker = createFakeDocker();
    const control = createControl(dir, fake, { docker: fakeDocker.docker });
    await control.setEnabled(fake.paseo, "ws-a", true);
    const container = fakeDocker.state.containers.get(containerName("ws-a"))!;
    const status = await control.updateWorkspaceConfig(fake.paseo, "ws-a", {
      overrides: { memory: "2g", cpus: 3, pidsLimit: 128 },
    });
    assert.equal(status.effective.memory, "2g");
    assert.equal(status.effective.memoryOrigin, "workspace");
    assert.equal(fakeDocker.state.containers.get(containerName("ws-a")), container);
    assert.equal(container.memoryBytes, 2 * 1024 ** 3);
    assert.equal(container.cpus, 3);
    assert.equal(container.pidsLimit, 128);
    assert.deepEqual(fake.workspaces.get("ws-a")?.metadata["container-workspaces.container"], {
      mode: "own",
      memory: "2g",
      cpus: 3,
      pidsLimit: 128,
    });

    fakeDocker.state.failUpdate = "Cannot update memory limit to below current usage";
    const refused = await control.updateWorkspaceConfig(fake.paseo, "ws-a", {
      overrides: { memory: "4g" },
    });
    assert.ok(
      refused.pendingChanges.some((change) => change.includes("memory")),
      JSON.stringify(refused.pendingChanges),
    );
    assert.match(refused.pendingReason ?? "", /Cannot update memory limit/);
    assert.equal(
      (fake.workspaces.get("ws-a")?.metadata["container-workspaces.container"] as { memory?: string })
        .memory,
      "4g",
    );
    assert.equal(container.memoryBytes, 2 * 1024 ** 3);
    assert.equal(container.running, true);
    control.dispose();
  });
});

test("a lowered memory limit waits until it fits and applies while work is running", async () => {
  await withTempDir(async (dir) => {
    const fake = new FakePaseo();
    const cwd = await setupWorkspace(dir, "ws-a", { "container-workspaces.enabled": true });
    fake.addWorkspace("ws-a", cwd, { "container-workspaces.enabled": true });
    const fakeDocker = createFakeDocker();
    const control = createControl(dir, fake, {
      docker: fakeDocker.docker,
      removalRetryMs: 10,
    });
    await control.setEnabled(fake.paseo, "ws-a", true);
    const name = containerName("ws-a");
    const container = fakeDocker.state.containers.get(name)!;
    fakeDocker.state.stats.set(name, {
      cpuPercent: 5,
      memoryBytes: 250 * 1024 ** 2,
      memoryLimitBytes: 1024 ** 3,
    });
    fakeDocker.state.processes.push({ pid: 42, args: "npm run dev" });
    const status = await control.updateWorkspaceConfig(fake.paseo, "ws-a", {
      overrides: { memory: "256m" },
    });
    assert.ok(
      status.pendingChanges.some((change) => change.includes("memory")),
      JSON.stringify(status.pendingChanges),
    );
    assert.match(
      status.pendingReason ?? "",
      /uses 250 MB, the new limit is 256 MB: stop some work or restart the container/,
    );
    assert.equal(container.memoryBytes, 1024 ** 3);
    assert.equal(container.running, true);
    fakeDocker.state.stats.set(name, {
      cpuPercent: 5,
      memoryBytes: 100 * 1024 ** 2,
      memoryLimitBytes: 1024 ** 3,
    });
    await waitFor(() => container.memoryBytes === 256 * 1024 ** 2, 1000);
    assert.ok(fakeDocker.state.processes.some((process) => process.args === "npm run dev"));
    control.dispose();
  });
});

test("a pending image change is applied after the last process stops", async () => {
  await withTempDir(async (dir) => {
    const fake = new FakePaseo();
    const cwd = await setupWorkspace(dir, "ws-a", {
      "container-workspaces.enabled": true,
      "container-workspaces.container": { mode: "own", image: "image-a" },
    });
    fake.addWorkspace("ws-a", cwd, {
      "container-workspaces.enabled": true,
      "container-workspaces.container": { mode: "own", image: "image-a" },
    });
    const fakeDocker = createFakeDocker();
    fakeDocker.state.images.add("image-a");
    fakeDocker.state.images.add("image-b");
    const control = createControl(dir, fake, {
      docker: fakeDocker.docker,
      removalRetryMs: 10,
    });
    await control.setEnabled(fake.paseo, "ws-a", true);
    assert.equal(fakeDocker.state.containers.get(containerName("ws-a"))?.image, "image-a");
    fakeDocker.state.processes.push({ pid: 42, args: "npm run dev" });
    const status = await control.updateWorkspaceConfig(fake.paseo, "ws-a", {
      overrides: { image: "image-b" },
    });
    assert.ok(
      status.pendingChanges.some((change) => change.includes("image")),
      JSON.stringify(status.pendingChanges),
    );
    assert.equal(fakeDocker.state.containers.get(containerName("ws-a"))?.image, "image-a");
    fakeDocker.state.processes = fakeDocker.state.processes.filter(
      (process) => process.args !== "npm run dev",
    );
    await waitFor(
      () => fakeDocker.state.containers.get(containerName("ws-a"))?.image === "image-b",
      1500,
    );
    control.dispose();
  });
});

test("an own container created before shared targets keeps its identity and fingerprint", async () => {
  await withTempDir(async (dir) => {
    const cwd = await mkdir(join(dir, "workspace"), { recursive: true }).then(() =>
      join(dir, "workspace"),
    );
    const fakeDocker = createFakeDocker();
    const host = { uid: 501, gid: 20, username: "tester", homeDir: join(dir, "home") };
    const paseoHome = join(dir, "paseo");
    const manager = new ContainerManager({ downloads: allowAllDownloads, host, paseoHome, log: () => {} });
    const workspace = { id: "ws-a", cwd };
    await manager.ensure(workspace, { docker: fakeDocker.docker, settings });
    const homeHash = paseoHomeLabel(paseoHome);
    const spec = await buildContainerSpec(workspace, settings, {
      host,
      paseoHomeHash: homeHash,
    });
    const legacyFingerprint = createHash("sha256")
      .update(
        JSON.stringify({
          image: spec.image,
          memory: spec.memory,
          cpus: spec.cpus,
          pidsLimit: spec.pidsLimit,
          user: spec.user,
          env: spec.env,
          mounts: spec.mounts,
          volume: spec.volumeName,
          network: "paseo-container-workspaces",
          publish: "127.0.0.1::48765",
          command: ["sleep", "infinity"],
          init: true,
          home: homeHash,
        }),
      )
      .digest("hex");
    const container = fakeDocker.state.containers.get(containerName("ws-a"))!;
    container.labels = {
      [CONTAINER_LABEL]: "1",
      [WORKSPACE_LABEL]: "ws-a",
      [SPEC_LABEL]: legacyFingerprint,
      [HOME_LABEL]: homeHash,
    };
    const callsBefore = fakeDocker.calls.length;
    const result = await manager.ensure(workspace, {
      docker: fakeDocker.docker,
      settings,
    });
    assert.equal(result.created, true);
    assert.equal(result.recreated, true);
    assert.notEqual(fakeDocker.state.containers.get(containerName("ws-a")), container);
    const after = fakeDocker.calls.slice(callsBefore).map((call) => call.args);
    assert.equal(after.some((args) => args[0] === "rm" || args[0] === "run"), true);

    const callsBeforeSecond = fakeDocker.calls.length;
    const second = await manager.ensure(workspace, { docker: fakeDocker.docker, settings });
    assert.equal(second.created, false);
    assert.equal(second.recreated, false);
    const secondCalls = fakeDocker.calls.slice(callsBeforeSecond).map((call) => call.args);
    assert.equal(secondCalls.some((args) => args[0] === "rm" || args[0] === "run"), false);
  });
});

test("manager reports memory budget from running plugin containers", async () => {
  await withTempDir(async (dir) => {
    const fakeDocker = createFakeDocker();
    const homeHash = paseoHomeLabel(join(dir, "paseo"));
    fakeDocker.state.memoryTotalBytes = 3 * 1024 ** 3;
    fakeDocker.state.containers.set("paseo-cw-one", {
      running: true,
      memoryBytes: 2 * 1024 ** 3,
      labels: {
        [CONTAINER_LABEL]: "1",
        [HOME_LABEL]: homeHash,
        "dev.paseo.container-workspaces.memory": "1g",
      },
    });
    const manager = new ContainerManager({ downloads: allowAllDownloads,
      host: { uid: 501, gid: 20, username: "tester", homeDir: join(dir, "home") },
      paseoHome: join(dir, "paseo"),
      log: () => {},
    });
    const budget = await manager.memoryBudget(fakeDocker.docker);
    assert.equal(budget.totalBytes, 3 * 1024 ** 3);
    assert.equal(budget.usedBytes, 2 * 1024 ** 3);
    assert.equal(budget.overBudget, false);
  });
});


test("changing mode moves idle agents to the new target and reconciles running ones at turn end", async () => {
  await withTempDir(async (dir) => {
    const main = join(dir, "main");
    await mkdir(main, { recursive: true });
    const fake = new FakePaseo();
    const metadata = {
      "container-workspaces.enabled": true,
      "container-workspaces.container": { mode: "own" },
    };
    fake.addWorkspace("ws-a", main, metadata, {
      projectId: "p1",
      projectRootPath: main,
    });
    fake.addAgent({
      id: "a-idle",
      workspaceId: "ws-a",
      status: "idle",
      metadata: { "container-workspaces.agent-side": "container" },
    });
    fake.addAgent({
      id: "a-running",
      workspaceId: "ws-a",
      status: "running",
      metadata: { "container-workspaces.agent-side": "container" },
    });
    const fakeDocker = createFakeDocker();
    const control = createControl(dir, fake, {
      docker: fakeDocker.docker,
      removalRetryMs: 10,
      getSettings: async () => ({
        ...settings,
        shared: { folders: [await realpath(main)] },
      }),
    });
    await control.setEnabled(fake.paseo, "ws-a", true);
    const ownName = containerName("ws-a");
    const sharedName = sharedNameFor(dir);
    assert.ok(fakeDocker.state.containers.has(ownName));
    const status = await control.updateWorkspaceConfig(fake.paseo, "ws-a", {
      mode: "shared",
    });
    assert.equal(status.mode, "shared");
    assert.ok(fake.reloads.includes("a-idle"));
    assert.equal(
      fake.agents.get("a-idle")?.metadata?.["container-workspaces.agent-target"],
      "shared",
    );
    assert.equal(
      fake.agents.get("a-running")?.metadata?.["container-workspaces.agent-target"],
      undefined,
    );
    assert.equal(status.pendingAgents, 1);
    assert.ok(fakeDocker.state.containers.has(sharedName));
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 40));
    assert.ok(fakeDocker.state.containers.has(ownName), "running agent keeps old target");

    fake.agents.get("a-running")!.status = "idle";
    fake.agents.get("a-running")!.activeTurn = null;
    const { handlers, unregister } = registerTestHooks(
      dir,
      fake,
      new ContainerManager({ downloads: allowAllDownloads,
        host: { uid: 501, gid: 20, username: "tester", homeDir: join(dir, "home") },
        paseoHome: join(dir, "paseo"),
        log: () => {},
      }),
      fakeDocker.docker,
      control,
    );
    const turn = handlers.get("agent.turn.after");
    assert.ok(turn);
    await turn(
      { agent: { id: "a-running", workspaceId: "ws-a" }, turnId: "t", outcome: { kind: "completed" } },
      { paseo: fake.paseo, signal: new AbortController().signal },
    );
    assert.ok(fake.reloads.includes("a-running"));
    assert.equal(
      fake.agents.get("a-running")?.metadata?.["container-workspaces.agent-target"],
      "shared",
    );
    await waitFor(
      () => fakeDocker.state.containers.get(ownName)?.running === false,
      1000,
    );
    assert.ok(fakeDocker.state.containers.has(ownName));
    assert.ok(fakeDocker.state.volumes.has(volumeName("ws-a")));
    unregister();
    control.dispose();
  });
});

test("running agents stay attached to the old shared target until their turn ends", async () => {
  await withTempDir(async (dir) => {
    const main = join(dir, "main");
    await mkdir(main, { recursive: true });
    const fake = new FakePaseo();
    fake.addWorkspace(
      "ws-a",
      main,
      {
        "container-workspaces.enabled": true,
        "container-workspaces.container": { mode: "shared" },
      },
      { projectId: "p1", projectRootPath: main },
    );
    fake.addAgent({
      id: "a-running",
      workspaceId: "ws-a",
      status: "running",
      metadata: {
        "container-workspaces.agent-side": "container",
        "container-workspaces.agent-target": "shared",
      },
    });
    const fakeDocker = createFakeDocker();
    const control = createControl(dir, fake, {
      docker: fakeDocker.docker,
      removalRetryMs: 10,
      getSettings: async () => ({
        ...settings,
        shared: { folders: [await realpath(main)] },
      }),
    });
    await control.setEnabled(fake.paseo, "ws-a", true);
    const oldShared = sharedNameFor(dir);
    assert.ok(fakeDocker.state.containers.has(oldShared));
    await control.updateWorkspaceConfig(fake.paseo, "ws-a", { mode: "own" });
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 50));
    assert.ok(
      fakeDocker.state.containers.has(oldShared),
      "running agent keeps the old shared target",
    );
    fake.agents.get("a-running")!.status = "idle";
    fake.agents.get("a-running")!.activeTurn = null;
    const { handlers, unregister } = registerTestHooks(
      dir,
      fake,
      new ContainerManager({ downloads: allowAllDownloads,
        host: { uid: 501, gid: 20, username: "tester", homeDir: join(dir, "home") },
        paseoHome: join(dir, "paseo"),
        log: () => {},
      }),
      fakeDocker.docker,
      control,
    );
    const turn = handlers.get("agent.turn.after");
    assert.ok(turn);
    await turn(
      { agent: { id: "a-running", workspaceId: "ws-a" }, turnId: "t", outcome: { kind: "completed" } },
      { paseo: fake.paseo, signal: new AbortController().signal },
    );
    assert.equal(
      fake.agents.get("a-running")?.metadata?.["container-workspaces.agent-target"],
      "ws-a",
    );
    await waitFor(
      () => fakeDocker.state.containers.get(oldShared)?.running === false,
      1000,
    );
    assert.ok(fakeDocker.state.containers.has(oldShared));
    unregister();
    control.dispose();
  });
});

test("enabled workspaces without a stored mode stay own and enabling records the mode", async () => {
  await withTempDir(async (dir) => {
    const cwd = await setupWorkspace(dir, "ws-a", { "container-workspaces.enabled": true });
    const fake = new FakePaseo();
    fake.addWorkspace("ws-a", cwd, { "container-workspaces.enabled": true }, {
      projectId: "p1",
      projectRootPath: cwd,
    });
    let currentSettings: ContainerSettingsValues = {
      ...settings,
      defaultMode: "shared",
      turnOffBehavior: "stop" as const,
      shared: { folders: [await realpath(cwd)] },
    };
    const fakeDocker = createFakeDocker();
    const control = createControl(dir, fake, {
      docker: fakeDocker.docker,
      getSettings: async () => currentSettings,
    });
    assert.equal((await control.resolveTarget(fake.paseo, { id: "ws-a", cwd, metadata: fake.workspaces.get("ws-a")!.metadata })).mode, "own");

    fake.workspaces.get("ws-a")!.metadata = {};
    await control.setEnabled(fake.paseo, "ws-a", true);
    assert.deepEqual(
      fake.workspaces.get("ws-a")?.metadata["container-workspaces.container"],
      { mode: "shared" },
    );
    currentSettings = { ...currentSettings, defaultMode: "own" };
    const target = await control.resolveTarget(fake.paseo, {
      id: "ws-a",
      cwd,
      metadata: fake.workspaces.get("ws-a")!.metadata,
    });
    assert.equal(target.mode, "shared");
    control.dispose();
  });
});

test("configured worktrees root from paseo config is used for shared mounts", async () => {
  await withTempDir(async (dir) => {
    const main = join(dir, "repo");
    const base = join(dir, "configured-worktrees");
    await mkdir(main, { recursive: true });
    const fake = new FakePaseo();
    await mkdir(join(dir, "paseo"), { recursive: true });
    await writeFile(
      join(dir, "paseo", "config.json"),
      JSON.stringify({ worktrees: { root: base } }),
    );
    fake.addWorkspace(
      "ws-a",
      main,
      {
        "container-workspaces.container": { mode: "shared" },
      },
      { projectId: "p1", projectRootPath: main },
    );
    const control = createControl(dir, fake);
    const sharedSettings: ContainerSettingsValues = {
      ...settings,
      shared: { folders: [await realpath(main)] },
    };
    const target = await control.resolveTarget(
      fake.paseo,
      {
        id: "ws-a",
        cwd: main,
        metadata: { "container-workspaces.container": { mode: "shared" } },
      },
      sharedSettings,
    );
    assert.equal(target.worktreesRoot, base);
    await assert.rejects(stat(base));
    control.dispose();
  });
});

test("resume recovery stops old own and shared targets while leaving terminal-only containers", async () => {
  await withTempDir(async (dir) => {
    const fake = new FakePaseo();
    const cwd = await setupWorkspace(dir, "ws-a");
    const main = join(dir, "main");
    await mkdir(main, { recursive: true });
    fake.addWorkspace(
      "ws-a",
      cwd,
      { "container-workspaces.enabled": true, "container-workspaces.container": { mode: "shared" } },
      { projectId: "p1", projectRootPath: main },
    );
    const fakeDocker = createFakeDocker();
    const manager = new ContainerManager({ downloads: allowAllDownloads,
      host: { uid: 501, gid: 20, username: "tester", homeDir: join(dir, "home") },
      paseoHome: join(dir, "paseo"),
      log: () => {},
    });
    await manager.ensure({ id: "ws-a", cwd }, { docker: fakeDocker.docker, settings });
    assert.ok(fakeDocker.state.containers.has(containerName("ws-a")));
    const control = createControl(dir, fake, {
      manager,
      docker: fakeDocker.docker,
      removalRetryMs: 10,
      getSettings: async () => ({
        ...settings,
        shared: { folders: [await realpath(cwd)] },
      }),
    });
    await control.resumeDeferredRemovals(fake.paseo);
    await waitFor(
      () => fakeDocker.state.containers.get(containerName("ws-a"))?.running === false,
      1000,
    );
    assert.ok(fakeDocker.state.containers.has(containerName("ws-a")));
    assert.ok(fakeDocker.state.volumes.has(volumeName("ws-a")));
    control.dispose();
  });

  await withTempDir(async (dir) => {
    const fake = new FakePaseo();
    const cwd = await setupWorkspace(dir, "ws-a", {
      "container-workspaces.enabled": true,
      "container-workspaces.container": { mode: "own" },
    });
    const main = join(dir, "main");
    await mkdir(main, { recursive: true });
    fake.addWorkspace(
      "ws-a",
      cwd,
      {
        "container-workspaces.enabled": true,
        "container-workspaces.container": { mode: "own" },
      },
      { projectId: "p1", projectRootPath: main },
    );
    fake.addWorkspace(
      "ws-b",
      main,
      { "container-workspaces.enabled": true, "container-workspaces.container": { mode: "own" } },
      { projectId: "p1", projectRootPath: main },
    );
    const fakeDocker = createFakeDocker();
    const manager = new ContainerManager({ downloads: allowAllDownloads,
      host: { uid: 501, gid: 20, username: "tester", homeDir: join(dir, "home") },
      paseoHome: join(dir, "paseo"),
      log: () => {},
    });
    const sharedTarget = resolveContainerTargetForTest(main, dir);
    await manager.ensureTarget(sharedTarget, { docker: fakeDocker.docker, settings });
    assert.ok(fakeDocker.state.containers.has(sharedNameFor(dir)));
    const control = createControl(dir, fake, {
      manager,
      docker: fakeDocker.docker,
      removalRetryMs: 10,
    });
    await control.resumeDeferredRemovals(fake.paseo);
    await waitFor(
      () => fakeDocker.state.containers.get(sharedNameFor(dir))?.running === false,
      1000,
    );
    assert.ok(fakeDocker.state.containers.has(sharedNameFor(dir)));
    control.dispose();
  });
});

test("switching back to a retiring target keeps its container and volume", async () => {
  await withTempDir(async (dir) => {
    const main = join(dir, "main");
    await mkdir(main, { recursive: true });
    const fake = new FakePaseo();
    const fakeDocker = createFakeDocker();
    fake.addWorkspace(
      "ws-a",
      main,
      {
        "container-workspaces.enabled": true,
        "container-workspaces.container": { mode: "own" },
      },
      { projectId: "p1", projectRootPath: main },
    );
    const control = createControl(dir, fake, {
      docker: fakeDocker.docker,
      removalRetryMs: 80,
      getSettings: async () => ({
        ...settings,
        shared: { folders: [await realpath(main)] },
      }),
    });
    await control.setEnabled(fake.paseo, "ws-a", true);
    const ownName = containerName("ws-a");
    fakeDocker.state.processes.push({ pid: 42, args: "npm run dev" });
    await control.updateWorkspaceConfig(fake.paseo, "ws-a", { mode: "shared" });
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 20));
    await control.updateWorkspaceConfig(fake.paseo, "ws-a", { mode: "own" });
    fakeDocker.state.processes = fakeDocker.state.processes.filter(
      (process) => process.args !== "npm run dev",
    );
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 160));
    assert.ok(fakeDocker.state.containers.has(ownName));
    assert.ok(fakeDocker.state.volumes.has(volumeName("ws-a")));
    control.dispose();
  });
});

test("pending image recreation keeps the home volume and does not wait for idle agents", async () => {
  await withTempDir(async (dir) => {
    const fake = new FakePaseo();
    const cwd = await setupWorkspace(dir, "ws-a", {
      "container-workspaces.enabled": true,
      "container-workspaces.container": { mode: "own", image: "image-a" },
    });
    fake.addWorkspace("ws-a", cwd, {
      "container-workspaces.enabled": true,
      "container-workspaces.container": { mode: "own", image: "image-a" },
    });
    fake.addAgent({
      id: "a-claude",
      workspaceId: "ws-a",
      provider: "claude",
      status: "idle",
      metadata: {
        "container-workspaces.agent-side": "container",
        "container-workspaces.agent-target": "ws-a",
      },
    });
    fake.addAgent({
      id: "a-codex",
      workspaceId: "ws-a",
      provider: "codex",
      status: "idle",
      metadata: {
        "container-workspaces.agent-side": "container",
        "container-workspaces.agent-target": "ws-a",
      },
    });
    const fakeDocker = createFakeDocker();
    fakeDocker.state.images.add("image-a");
    fakeDocker.state.images.add("image-b");
    const control = createControl(dir, fake, {
      docker: fakeDocker.docker,
      removalRetryMs: 10,
    });
    await control.setEnabled(fake.paseo, "ws-a", true);
    const volume = fakeDocker.state.volumes.get(volumeName("ws-a"));
    assert.ok(volume);
    fakeDocker.state.processes.push({ pid: 42, args: "npm run dev" });
    await control.updateWorkspaceConfig(fake.paseo, "ws-a", {
      overrides: { image: "image-b" },
    });
    fakeDocker.state.processes = fakeDocker.state.processes.filter(
      (process) => process.args !== "npm run dev",
    );
    await waitFor(
      () => fakeDocker.state.containers.get(containerName("ws-a"))?.image === "image-b",
      1000,
    );
    assert.equal(fakeDocker.state.volumes.get(volumeName("ws-a")), volume);
    await waitFor(() => fake.reloads.includes("a-codex"), 1000);
    assert.equal(fake.reloads.filter((id) => id === "a-codex").length, 1);
    assert.equal(fake.reloads.includes("a-claude"), false);
    control.dispose();
  });
});

test("refreshTargetMembers returns an empty member list when no shared member remains", async () => {
  await withTempDir(async (dir) => {
    const fake = new FakePaseo();
    const cwd = await setupWorkspace(dir, "ws-a");
    const main = join(dir, "main");
    await mkdir(main, { recursive: true });
    fake.addWorkspace(
      "ws-a",
      main,
      { "container-workspaces.container": { mode: "shared" } },
      { projectId: "p1", projectRootPath: main },
    );
    const control = createControl(dir, fake);
    const sharedSettings: ContainerSettingsValues = {
      ...settings,
      shared: { folders: [await realpath(main)] },
    };
    const target = await control.resolveTarget(
      fake.paseo,
      {
        id: "ws-a",
        cwd: main,
        metadata: { "container-workspaces.container": { mode: "shared" } },
      },
      sharedSettings,
    );
    fake.workspaces.delete("ws-a");
    const refreshed = await (control as unknown as {
      refreshTargetMembers(
        paseo: ControlPaseo,
        target: ContainerTarget,
        settings: ContainerSettingsValues,
      ): Promise<ContainerTarget>;
    }).refreshTargetMembers(fake.paseo, target, sharedSettings);
    assert.deepEqual(refreshed.workspaces, []);
    control.dispose();
  });
});

test("status returns own and shared values, origins and shared availability reasons", async () => {
  await withTempDir(async (dir) => {
    const main = join(dir, "main");
    const outside = join(dir, "outside");
    await mkdir(main, { recursive: true });
    await mkdir(outside, { recursive: true });
    const fake = new FakePaseo();
    fake.addWorkspace(
      "ws-a",
      main,
      {
        "container-workspaces.enabled": true,
        "container-workspaces.container": {
          mode: "own",
          memory: "2g",
        },
      },
      { projectId: "p1", projectRootPath: main },
    );
    const sharedSettings: ContainerSettingsValues = {
      ...settings,
      shared: { folders: [await realpath(main)], memory: "3g" },
    };
    const control = createControl(dir, fake, {
      getSettings: async () => sharedSettings,
      docker: idleDocker(),
    });
    const status = await control.status(fake.paseo, "ws-a");
    assert.equal(status.modeSettings.own.effective.memory, "2g");
    assert.equal(status.modeSettings.own.effective.memoryOrigin, "workspace");
    assert.equal(status.modeSettings.shared.overrides.memory, "3g");
    assert.equal(status.modeSettings.shared.effective.memory, "3g");
    assert.equal(status.modeSettings.shared.effective.memoryOrigin, "shared");
    assert.equal(status.modeSettings.shared.available, true);
    control.dispose();

    const untrustedFake = new FakePaseo();
    untrustedFake.addWorkspace("ws-u", main, {
      "container-workspaces.untrusted": true,
      "container-workspaces.container": { mode: "shared" },
    });
    const untrustedControl = createControl(dir, untrustedFake);
    const untrustedStatus = await untrustedControl.status(untrustedFake.paseo, "ws-u");
    assert.equal(untrustedStatus.modeSettings.shared.available, false);
    assert.match(untrustedStatus.modeSettings.shared.unavailableReason ?? "", /untrusted/i);
    untrustedControl.dispose();

    const noFoldersFake = new FakePaseo();
    noFoldersFake.addWorkspace("ws-nf", main, {
      "container-workspaces.container": { mode: "shared" },
    });
    const noFoldersControl = createControl(dir, noFoldersFake);
    const noFoldersStatus = await noFoldersControl.status(noFoldersFake.paseo, "ws-nf");
    assert.equal(noFoldersStatus.modeSettings.shared.available, false);
    assert.match(
      noFoldersStatus.modeSettings.shared.unavailableReason ?? "",
      /Shared folders must be chosen first/,
    );
    noFoldersControl.dispose();

    const outsideFake = new FakePaseo();
    outsideFake.addWorkspace(
      "ws-out",
      outside,
      { "container-workspaces.container": { mode: "shared" } },
      { projectId: "p2", projectRootPath: main },
    );
    const outsideControl = createControl(dir, outsideFake, {
      getSettings: async () => ({
        ...settings,
        shared: { folders: [await realpath(main)] },
      }),
    });
    const outsideStatus = await outsideControl.status(outsideFake.paseo, "ws-out");
    assert.equal(outsideStatus.modeSettings.shared.available, false);
    assert.match(outsideStatus.modeSettings.shared.unavailableReason ?? "", /is not in the shared folders/);
    outsideControl.dispose();
  });
});

test("fractional memory is truncated to whole bytes and does not repeat docker update", async () => {
  const settingsFractional: ContainerSettingsValues = {
    ...settings,
    memory: "0.3g",
  };
  await withTempDir(async (dir) => {
    const cwd = await setupWorkspace(dir, "ws-a");
    const fakeDocker = createFakeDocker();
    const manager = new ContainerManager({ downloads: allowAllDownloads,
      host: { uid: 501, gid: 20, username: "tester", homeDir: join(dir, "home") },
      paseoHome: join(dir, "paseo"),
      log: () => {},
    });
    await manager.ensure({ id: "ws-a", cwd }, { docker: fakeDocker.docker, settings: settingsFractional });
    const container = fakeDocker.state.containers.get(containerName("ws-a"))!;
    assert.equal(container.memoryBytes, 322122547);
    const before = fakeDocker.calls.filter((call) => call.args[0] === "update").length;
    await manager.ensure({ id: "ws-a", cwd }, { docker: fakeDocker.docker, settings: settingsFractional });
    const after = fakeDocker.calls.filter((call) => call.args[0] === "update").length;
    assert.equal(after, before);
  });
});


test("container recreation during ensure reopens idle Codex agents but not Claude agents", async () => {
  await withTempDir(async (dir) => {
    const fake = new FakePaseo();
    const cwd = await setupWorkspace(dir, "ws-a", {
      "container-workspaces.enabled": true,
      "container-workspaces.container": { mode: "own", image: "image-a" },
    });
    fake.addWorkspace("ws-a", cwd, {
      "container-workspaces.enabled": true,
      "container-workspaces.container": { mode: "own", image: "image-a" },
    });
    fake.addAgent({
      id: "a-codex",
      workspaceId: "ws-a",
      provider: "codex",
      status: "idle",
      metadata: {
        "container-workspaces.agent-side": "container",
        "container-workspaces.agent-target": "ws-a",
      },
    });
    fake.addAgent({
      id: "a-claude",
      workspaceId: "ws-a",
      provider: "claude",
      status: "idle",
      metadata: {
        "container-workspaces.agent-side": "container",
        "container-workspaces.agent-target": "ws-a",
      },
    });
    const fakeDocker = createFakeDocker();
    fakeDocker.state.images.add("image-a");
    fakeDocker.state.images.add("image-b");
    const control = createControl(dir, fake, { docker: fakeDocker.docker });
    await control.setEnabled(fake.paseo, "ws-a", true);
    await control.updateWorkspaceConfig(fake.paseo, "ws-a", {
      overrides: { image: "image-b" },
    });
    await waitFor(() => fake.reloads.includes("a-codex"), 1000);
    assert.equal(fake.reloads.includes("a-claude"), false);
    control.dispose();
  });
});


test("config updates and switch removal serialize on the target lock", async () => {
  await withTempDir(async (dir) => {
    const fake = new FakePaseo();
    const cwd = await setupWorkspace(dir, "ws-a", { "container-workspaces.enabled": true });
    fake.addWorkspace(
      "ws-a",
      cwd,
      {
        "container-workspaces.enabled": true,
        "container-workspaces.container": { mode: "own", image: "image-a" },
      },
    );
    let exists = true;
    let active = 0;
    let maxActive = 0;
    let releaseLimits!: () => void;
    const limitsGate = new Promise<void>((resolvePromise) => {
      releaseLimits = resolvePromise;
    });
    let limitsStarted!: () => void;
    const started = new Promise<void>((resolvePromise) => {
      limitsStarted = resolvePromise;
    });
    class SlowManager implements ControlManager {
      private async track<T>(run: () => Promise<T>): Promise<T> {
        active += 1;
        maxActive = Math.max(maxActive, active);
        try {
          return await run();
        } finally {
          active -= 1;
        }
      }
      async ensureTarget() {
        return this.track(async () => {
          exists = true;
          return {
            containerName: containerName("ws-a"),
            volumeName: "v",
            created: false,
            recreated: false,
            started: false,
            missingTools: [],
          };
        });
      }
      async ensure() {
        return this.ensureTarget();
      }
      async removeTarget() {
        return this.track(async () => {
          exists = false;
          return {};
        });
      }
      async remove() {
        return this.removeTarget();
      }
      async cleanupOrphans() {
        return {};
      }
      async hasManagedContainer() {
        return exists;
      }
      async containerState() {
        return this.track(async () => ({ exists, running: exists }));
      }
      async applyTargetLimits() {
        return this.track(async () => {
          limitsStarted();
          await limitsGate;
          return { updated: false };
        });
      }
    }
    const control = createControl(dir, fake, {
      manager: new SlowManager(),
      docker: idleDocker(),
    });
    const update = control.updateWorkspaceConfig(fake.paseo, "ws-a", {
      overrides: { memory: "2g" },
    });
    await started;
    const off = control.setEnabled(fake.paseo, "ws-a", false);
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 20));
    releaseLimits();
    await Promise.all([update, off]);
    assert.equal(maxActive, 1);
    control.dispose();
  });
});


test("reading status does not create the shared worktrees root but enabling does", async () => {
  await withTempDir(async (dir) => {
    const main = join(dir, "repo");
    await mkdir(main, { recursive: true });
    const paseoHome = join(dir, "paseo");
    const folder = join(paseoHome, "worktrees");
    const fake = new FakePaseo();
    fake.addWorkspace(
      "ws-a",
      main,
      {
        "container-workspaces.enabled": true,
        "container-workspaces.container": { mode: "shared" },
      },
      { projectId: "p1", projectRootPath: main },
    );
    const control = createControl(dir, fake, {
      docker: createFakeDocker().docker,
      getSettings: async () => ({
        ...settings,
        shared: { folders: [await realpath(main)] },
      }),
    });
    await control.status(fake.paseo, "ws-a");
    await assert.rejects(stat(folder));
    await control.setEnabled(fake.paseo, "ws-a", true);
    assert.equal((await stat(folder)).isDirectory(), true);
    control.dispose();
  });
});


test("ensure does not await Codex reopening and skips the agent whose open triggered recreation", async () => {
  await withTempDir(async (dir) => {
    const fake = new FakePaseo();
    const cwd = await setupWorkspace(dir, "ws-a");
    fake.addWorkspace("ws-a", cwd, { "container-workspaces.enabled": true });
    for (const id of ["a-trigger", "a-other"]) {
      fake.addAgent({
        id,
        workspaceId: "ws-a",
        provider: "codex",
        status: "idle",
        metadata: {
          "container-workspaces.agent-side": "container",
          "container-workspaces.agent-target": "ws-a",
        },
      });
    }
    let release!: () => void;
    const gate = new Promise<void>((resolvePromise) => {
      release = resolvePromise;
    });
    fake.reloadGate = (agentId) => (agentId === "a-other" ? gate : undefined);
    class RecreatingManager implements ControlManager {
      async ensureTarget() {
        return {
          containerName: containerName("ws-a"),
          volumeName: "v",
          created: false,
          recreated: true,
          started: false,
          missingTools: [],
        };
      }
      async ensure() {
        return this.ensureTarget();
      }
      async removeTarget() {
        return {};
      }
      async remove() {
        return {};
      }
      async cleanupOrphans() {
        return {};
      }
      async hasManagedContainer() {
        return true;
      }
      async containerState() {
        return { exists: true, running: true };
      }
    }
    const control = createControl(dir, fake, { manager: new RecreatingManager() });
    const ensure = control.ensureWithLog(
      { id: "ws-a", cwd, metadata: { "container-workspaces.enabled": true } },
      { settings, docker: idleDocker() },
      fake.paseo,
      { triggerAgentId: "a-trigger" },
    );
    await ensure;
    assert.equal(fake.reloads.includes("a-trigger"), false);
    assert.equal(fake.reloads.includes("a-other"), false);
    release();
    await waitFor(() => fake.reloads.includes("a-other"), 1000);
    assert.equal(fake.reloads.includes("a-trigger"), false);
    control.dispose();
  });
});

test("deferred retirement moves a now-free background agent from an enabled workspace to its new target", async () => {
  await withTempDir(async (dir) => {
    const main = join(dir, "main");
    await mkdir(main, { recursive: true });
    const fake = new FakePaseo();
    fake.addWorkspace(
      "ws-a",
      main,
      {
        "container-workspaces.enabled": true,
        "container-workspaces.container": { mode: "shared" },
      },
      { projectId: "p1", projectRootPath: main },
    );
    fake.addAgent({
      id: "a-bg",
      workspaceId: "ws-a",
      status: "idle",
      backgroundWork: { count: 1 },
      metadata: {
        "container-workspaces.agent-side": "container",
        "container-workspaces.agent-target": "shared",
      },
    });
    const fakeDocker = createFakeDocker();
    const control = createControl(dir, fake, {
      docker: fakeDocker.docker,
      removalRetryMs: 20,
      getSettings: async () => ({
        ...settings,
        shared: { folders: [await realpath(main)] },
      }),
    });
    await control.setEnabled(fake.paseo, "ws-a", true);
    const oldShared = sharedNameFor(dir);
    assert.ok(fakeDocker.state.containers.has(oldShared));
    await control.updateWorkspaceConfig(fake.paseo, "ws-a", { mode: "own" });
    fake.agents.get("a-bg")!.backgroundWork = { count: 0 };
    await waitFor(
      () => fake.agents.get("a-bg")?.metadata?.["container-workspaces.agent-target"] === "ws-a",
      1500,
    );
    await waitFor(
      () => fakeDocker.state.containers.get(oldShared)?.running === false,
      1500,
    );
    assert.ok(fakeDocker.state.containers.has(oldShared));
    assert.ok(fake.reloads.includes("a-bg"));
    control.dispose();
  });
});


test("Codex agents reopen on a plain container start and at turn end after a script start", async () => {
  await withTempDir(async (dir) => {
    const fake = new FakePaseo();
    const cwd = await setupWorkspace(dir, "ws-a", {
      "container-workspaces.enabled": true,
      "container-workspaces.container": { mode: "own" },
    });
    fake.addWorkspace("ws-a", cwd, {
      "container-workspaces.enabled": true,
      "container-workspaces.container": { mode: "own" },
    });
    fake.addAgent({
      id: "codex-a",
      workspaceId: "ws-a",
      provider: "codex",
      status: "idle",
      metadata: {
        "container-workspaces.agent-side": "container",
        "container-workspaces.agent-target": "ws-a",
        "container-workspaces.agent-container-started": "old-start",
      },
    });
    const fakeDocker = createFakeDocker();
    const manager = new ContainerManager({ downloads: allowAllDownloads,
      host: { uid: 501, gid: 20, username: "tester", homeDir: join(dir, "home") },
      paseoHome: join(dir, "paseo"),
      log: () => {},
    });
    const control = createControl(dir, fake, {
      manager,
      docker: fakeDocker.docker,
    });
    await manager.ensure({ id: "ws-a", cwd }, { docker: fakeDocker.docker, settings });
    const name = containerName("ws-a");
    const container = fakeDocker.state.containers.get(name)!;
    container.running = false;
    const result = await control.ensureWithLog(
      { id: "ws-a", cwd, metadata: fake.workspaces.get("ws-a")!.metadata },
      { settings, docker: fakeDocker.docker },
      fake.paseo,
    );
    assert.equal(result.started, true);
    await waitFor(() => fake.reloads.includes("codex-a"), 1000);
    assert.equal(fake.reloads.filter((id) => id === "codex-a").length, 1);
    assert.equal(
      fake.agents.get("codex-a")?.metadata?.["container-workspaces.agent-container-started"],
      container.startedAt,
    );

    // The launch script can start the container by itself; the turn end checks the start time.
    const newStart = container.startedAt;
    fake.agents.get("codex-a")!.metadata = {
      ...fake.agents.get("codex-a")!.metadata,
      "container-workspaces.agent-container-started": "an-older-start",
    };
    fake.reloads.length = 0;
    const { handlers, unregister } = registerTestHooks(
      dir,
      fake,
      manager,
      fakeDocker.docker,
      control,
    );
    const turn = handlers.get("agent.turn.after");
    assert.ok(turn);
    await turn(
      { agent: { id: "codex-a", workspaceId: "ws-a" }, turnId: "t", outcome: { kind: "completed" } },
      { paseo: fake.paseo, signal: new AbortController().signal },
    );
    await waitFor(() => fake.reloads.includes("codex-a"), 1000);
    assert.equal(
      fake.agents.get("codex-a")?.metadata?.["container-workspaces.agent-container-started"],
      newStart,
    );
    unregister();
    control.dispose();
  });
});

test("shared target resolution does not list workspaces", async () => {
  await withTempDir(async (dir) => {
    const main = join(dir, "main");
    await mkdir(main, { recursive: true });
    const fake = new FakePaseo();
    fake.failWorkspaceList = true;
    const control = createControl(dir, fake, {
      getSettings: async () => ({
        ...settings,
        shared: { folders: [await realpath(main)] },
      }),
    });
    const target = await control.resolveTarget(
      fake.paseo,
      {
        id: "ws-a",
        cwd: main,
        metadata: { "container-workspaces.container": { mode: "shared" } },
      },
      { ...settings, shared: { folders: [await realpath(main)] } },
    );
    assert.equal(target.id, "shared");
    control.dispose();
  });
});

test("a failed workspace list never removes the shared container", async () => {
  await withTempDir(async (dir) => {
    const main = join(dir, "main");
    await mkdir(main, { recursive: true });
    const fake = new FakePaseo();
    fake.addWorkspace("ws-a", main, {
      "container-workspaces.enabled": true,
      "container-workspaces.container": { mode: "shared" },
    });
    const fakeDocker = createFakeDocker();
    const control = createControl(dir, fake, {
      docker: fakeDocker.docker,
      removalRetryMs: 10,
      getSettings: async () => ({
        ...settings,
        shared: { folders: [await realpath(main)] },
      }),
    });
    await control.setEnabled(fake.paseo, "ws-a", true);
    const name = sharedNameFor(dir);
    assert.ok(fakeDocker.state.containers.has(name));
    fake.failWorkspaceList = true;
    const off = await control.setEnabled(fake.paseo, "ws-a", false);
    assert.equal(off.enabled, false);
    assert.ok(fakeDocker.state.containers.has(name));
    control.dispose();
  });
});

test("turning on shared without folders fails closed with the shared folder message", async () => {
  await withTempDir(async (dir) => {
    const cwd = await setupWorkspace(dir, "ws-a", {
      "container-workspaces.enabled": false,
      "container-workspaces.container": { mode: "shared" },
    });
    const fake = new FakePaseo();
    fake.addWorkspace("ws-a", cwd, {
      "container-workspaces.enabled": false,
      "container-workspaces.container": { mode: "shared" },
    });
    const fakeDocker = createFakeDocker();
    const control = createControl(dir, fake, { docker: fakeDocker.docker });
    await assert.rejects(
      control.setEnabled(fake.paseo, "ws-a", true),
      /Shared folders must be chosen first/,
    );
    assert.equal(fake.workspaces.get("ws-a")?.metadata["container-workspaces.enabled"], false);
    assert.equal(fakeDocker.state.containers.size, 0);
    control.dispose();
  });
});

test("shared override updates preserve folders in candidate settings", async () => {
  await withTempDir(async (dir) => {
    const main = join(dir, "main");
    await mkdir(main, { recursive: true });
    const fake = new FakePaseo();
    fake.addWorkspace("ws-a", main, {
      "container-workspaces.enabled": true,
      "container-workspaces.container": { mode: "shared" },
    });
    const captured: { settings: ContainerSettingsValues | null } = { settings: null };
    class CaptureManager implements ControlManager {
      async ensureTarget() {
        return {
          containerName: "x",
          volumeName: "v",
          created: true,
          recreated: false,
          started: false,
          missingTools: [],
        };
      }
      async ensure() {
        return this.ensureTarget();
      }
      async removeTarget() {
        return {};
      }
      async remove() {
        return {};
      }
      async cleanupOrphans() {
        return {};
      }
      async hasManagedContainer() {
        return false;
      }
      async applyTargetLimits(_target: ContainerTarget, candidate: ContainerSettingsValues) {
        captured.settings = candidate;
        return { updated: false };
      }
    }
    const folders = [await realpath(main)];
    const control = createControl(dir, fake, {
      manager: new CaptureManager(),
      getSettings: async () => ({ ...settings, shared: { folders } }),
    });
    await control.applyConfigOverrides(fake.paseo, "ws-a", { memory: "3g" });
    assert.deepEqual(captured.settings?.shared, { folders, memory: "3g" });
    control.dispose();
  });
});


test("a bad stored shared folder fails closed with a clear error and never mounts partially", async () => {
  await withTempDir(async (dir) => {
    const main = join(dir, "main");
    await mkdir(main, { recursive: true });
    const missing = join(dir, "missing-folder");
    const fake = new FakePaseo();
    fake.addWorkspace("ws-a", main, {
      "container-workspaces.enabled": true,
      "container-workspaces.container": { mode: "shared" },
    });
    const fakeDocker = createFakeDocker();
    const control = createControl(dir, fake, {
      docker: fakeDocker.docker,
      getSettings: async () => ({
        ...settings,
        shared: { folders: [missing] },
      }),
    });
    const target = await control.resolveTarget(
      fake.paseo,
      {
        id: "ws-a",
        cwd: main,
        metadata: { "container-workspaces.container": { mode: "shared" } },
      },
      { ...settings, shared: { folders: [missing] } },
    );
    assert.equal(target.mode, "shared");
    assert.equal(target.id, "shared");
    await assert.rejects(
      control.setEnabled(fake.paseo, "ws-a", true),
      /does not exist/,
    );
    const status = await control.status(fake.paseo, "ws-a");
    assert.equal(status.mode, "shared");
    assert.equal(status.containerTargetId, "shared");
    assert.equal(status.modeSettings.shared.available, false);
    assert.match(status.modeSettings.shared.unavailableReason ?? "", /does not exist/);
    assert.match(status.errors.join("\n"), /does not exist/);
    assert.equal(fakeDocker.state.containers.size, 0);
    control.dispose();
  });
});

test("shared workspaces can leave and archive after shared folders are removed", async (t) => {
  for (const [label, replacement] of [
    ["empty shared folders", null],
    ["a missing shared folder", "missing"],
  ] as const) {
    await t.test(label, async () => {
      await withTempDir(async (dir) => {
        const main = join(dir, "main");
        const cwdA = join(main, "a");
        const cwdB = join(main, "b");
        await mkdir(cwdA, { recursive: true });
        await mkdir(cwdB, { recursive: true });
        const paseoHome = join(dir, "paseo");
        const metadata = {
          "container-workspaces.enabled": true,
          "container-workspaces.container": { mode: "shared" },
        };
        const fake = new FakePaseo();
        fake.addWorkspace("ws-a", cwdA, metadata, {
          projectId: "p1",
          projectRootPath: main,
        });
        fake.addWorkspace("ws-b", cwdB, metadata, {
          projectId: "p2",
          projectRootPath: main,
        });
        let folders = [await realpath(main)];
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
        const killed: string[] = [];
        const originalKill = manager.killWorkspaceProcesses.bind(manager);
        manager.killWorkspaceProcesses = async (target, workspaceId, docker) => {
          killed.push(workspaceId);
          await originalKill(target, workspaceId, docker).catch(() => {});
        };
        const control = createControl(dir, fake, {
          manager,
          docker: fakeDocker.docker,
          removalRetryMs: 10,
          getSettings: async () => ({ ...settings, shared: { folders } }),
        });
        try {
          await control.setEnabled(fake.paseo, "ws-a", true);
          const sharedName = sharedNameFor(dir);
          assert.ok(fakeDocker.state.containers.has(sharedName));
          folders =
            replacement === null
              ? []
              : [join(dir, "missing-folder")];

          const offA = await control.setEnabled(fake.paseo, "ws-a", false);
          assert.equal(offA.enabled, false);
          assert.equal(
            fake.workspaces.get("ws-a")?.metadata["container-workspaces.enabled"],
            false,
          );
          assert.ok(fakeDocker.state.containers.has(sharedName));

          const ownA = await control.updateWorkspaceConfig(fake.paseo, "ws-a", {
            mode: "own",
          });
          assert.equal(ownA.mode, "own");
          assert.equal(
            (
              fake.workspaces.get("ws-a")?.metadata[
                "container-workspaces.container"
              ] as { mode?: string }
            ).mode,
            "own",
          );

          const preparedB = await control.archiveWorkspace(fake.paseo, {
            id: "ws-b",
            cwd: cwdB,
            untrusted: false,
            metadata: fake.workspaces.get("ws-b")!.metadata,
          });
          fake.workspaces.delete("ws-b");
          const removedB = await control.removeArchivedWorkspace(
            fake.paseo,
            preparedB.workspace,
          );
          assert.equal(removedB.removed, false);
          assert.ok(killed.includes("ws-b"));
          assert.ok(fakeDocker.state.containers.has(sharedName));
          assert.equal(
            fakeDocker.state.containers.get(sharedName)?.running,
            false,
          );
          assert.ok(
            fakeDocker.state.volumes.has(
              sharedVolumeName(paseoHomeLabel(paseoHome)),
            ),
          );
        } finally {
          control.dispose();
        }
      });
    });
  }
});

test("status reports the real shared target and error when shared folders are unavailable", async () => {
  await withTempDir(async (dir) => {
    const main = join(dir, "main");
    await mkdir(main, { recursive: true });
    const paseoHome = join(dir, "paseo");
    const metadata = {
      "container-workspaces.enabled": true,
      "container-workspaces.container": { mode: "shared" },
    };
    const fake = new FakePaseo();
    fake.addWorkspace("ws-a", main, metadata);
    let folders = [await realpath(main)];
    const fakeDocker = createFakeDocker();
    const control = createControl(dir, fake, {
      docker: fakeDocker.docker,
      getSettings: async () => ({
        ...settings,
        shared: { folders, memory: "2g" },
      }),
    });
    try {
      await control.setEnabled(fake.paseo, "ws-a", true);
      const sharedName = sharedNameFor(dir);
      assert.ok(fakeDocker.state.containers.has(sharedName));

      folders = [join(dir, "missing-folder")];
      const missingStatus = containerStatusSchema.parse(
        await control.status(fake.paseo, "ws-a"),
      );
      assert.equal(missingStatus.mode, "shared");
      assert.equal(missingStatus.containerTargetId, "shared");
      assert.equal(missingStatus.containerName, sharedName);
      assert.equal(missingStatus.containerExists, true);
      assert.equal(missingStatus.overrides.source, "shared");
      assert.match(missingStatus.errors.join("\n"), /does not exist/);

      folders = [];
      const emptyStatus = await control.status(fake.paseo, "ws-a");
      assert.equal(emptyStatus.mode, "shared");
      assert.equal(emptyStatus.containerTargetId, "shared");
      assert.equal(emptyStatus.containerName, sharedName);
      assert.match(
        emptyStatus.errors.join("\n"),
        /Shared folders must be chosen first/,
      );
    } finally {
      control.dispose();
    }
  });
});

test("turn on keeps the switch off while downloading, shows layer progress and can be cancelled", async () => {
  await withTempDir(async (dir) => {
    const fake = new FakePaseo();
    const cwd = await setupWorkspace(dir, "ws-a", {
      "container-workspaces.enabled": false,
      "container-workspaces.container": { mode: "own" },
    });
    fake.addWorkspace("ws-a", cwd, {
      "container-workspaces.enabled": false,
      "container-workspaces.container": { mode: "own" },
    });
    const fakeDocker = createFakeDocker();
    fakeDocker.state.images.delete(settings.image);
    fakeDocker.state.pullOutput = Array.from({ length: 12 }, (_, index) => {
      const id = index.toString(16).padStart(12, "c");
      return `${id}: ${index < 7 ? "Pull complete" : "Downloading"}`;
    }).join("\n");
    let releasePull!: () => void;
    fakeDocker.state.pullGate = new Promise<void>((resolvePromise) => {
      releasePull = resolvePromise;
    });
    let pullStarted!: () => void;
    const pullStartedPromise = new Promise<void>((resolvePromise) => {
      pullStarted = resolvePromise;
    });
    fakeDocker.state.onPull = () => pullStarted();
    const manager = new ContainerManager({
      downloads: allowAllDownloads,
      host: { uid: 501, gid: 20, username: "tester", homeDir: join(dir, "home") },
      paseoHome: join(dir, "paseo"),
      failureDir: join(dir, "failures"),
      log: () => {},
    });
    const control = createControl(dir, fake, {
      manager,
      docker: fakeDocker.docker,
    });
    try {
      const first = await control.requestTurnOn(fake.paseo, "ws-a");
      assert.equal(first.enabled, false);
      assert.equal(first.turningOn, true);
      await pullStartedPromise;
      await waitFor(
        () =>
          manager.preparation("ws-a")?.message ===
          "Downloading image: 7 of 12 layers",
      );
      const again = await control.requestTurnOn(fake.paseo, "ws-a");
      assert.equal(again.turningOn, true);
      assert.equal(
        fakeDocker.calls.filter((call) => call.args[0] === "pull").length,
        1,
      );
      const status = await control.status(fake.paseo, "ws-a");
      assert.equal(status.enabled, false);
      assert.equal(status.turningOn, true);
      assert.deepEqual(status.preparation, {
        message: "Downloading image: 7 of 12 layers",
        cancellable: true,
      });
      assert.equal(status.downloadingImage, true);
      assert.equal(
        fake.workspaces.get("ws-a")?.metadata["container-workspaces.enabled"],
        false,
      );
      const cancelled = await control.cancelPreparation(fake.paseo, "ws-a");
      assert.equal(cancelled.enabled, false);
      assert.equal(cancelled.turningOn, false);
      assert.equal(cancelled.preparation, null);
      assert.equal(
        fake.workspaces.get("ws-a")?.metadata["container-workspaces.enabled"],
        false,
      );
      releasePull();
      await waitFor(
        () =>
          manager.preparation("ws-a") === null &&
          !fakeDocker.state.containers.has(containerName("ws-a")) &&
          !fakeDocker.state.volumes.has(volumeName("ws-a")),
      );
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 50));
      assert.equal(fakeDocker.state.containers.has(containerName("ws-a")), false);
      assert.equal(fakeDocker.state.volumes.has(volumeName("ws-a")), false);
    } finally {
      releasePull();
      control.dispose();
    }
  });
});

test("a turn-on during a cancelled preparation waits for it and then creates the container", async () => {
  await withTempDir(async (dir) => {
    const fake = new FakePaseo();
    const cwd = await setupWorkspace(dir, "ws-a", {
      "container-workspaces.enabled": false,
      "container-workspaces.container": { mode: "own" },
    });
    fake.addWorkspace("ws-a", cwd, {
      "container-workspaces.enabled": false,
      "container-workspaces.container": { mode: "own" },
    });
    const fakeDocker = createFakeDocker();
    fakeDocker.state.images.delete(settings.image);
    let releasePull!: () => void;
    fakeDocker.state.pullGate = new Promise<void>((resolvePromise) => {
      releasePull = resolvePromise;
    });
    let pullStarted!: () => void;
    const pullStartedPromise = new Promise<void>((resolvePromise) => {
      pullStarted = resolvePromise;
    });
    fakeDocker.state.onPull = () => pullStarted();
    const manager = new ContainerManager({
      downloads: allowAllDownloads,
      host: { uid: 501, gid: 20, username: "tester", homeDir: join(dir, "home") },
      paseoHome: join(dir, "paseo"),
      failureDir: join(dir, "failures"),
      log: () => {},
    });
    const control = createControl(dir, fake, {
      manager,
      docker: fakeDocker.docker,
    });
    try {
      await control.requestTurnOn(fake.paseo, "ws-a");
      await pullStartedPromise;
      await control.cancelPreparation(fake.paseo, "ws-a");
      const second = await control.requestTurnOn(fake.paseo, "ws-a");
      assert.equal(second.turningOn, true);
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 30));
      assert.equal(fakeDocker.state.containers.has(containerName("ws-a")), false);
      releasePull();
      let enabled = false;
      let status = await control.status(fake.paseo, "ws-a");
      const deadline = Date.now() + 2000;
      while (Date.now() < deadline) {
        status = await control.status(fake.paseo, "ws-a");
        if (status.enabled && !status.turningOn) {
          enabled = true;
          break;
        }
        await new Promise((resolvePromise) => setTimeout(resolvePromise, 10));
      }
      assert.equal(enabled, true, JSON.stringify(status));
      assert.ok(fakeDocker.state.containers.has(containerName("ws-a")));
      assert.equal(status.containerExists, true);
    } finally {
      releasePull();
      control.dispose();
    }
  });
});

test("a new workspace with Container on shows preparation progress to launches", async () => {
  await withTempDir(async (dir) => {
    const fake = new FakePaseo();
    const cwd = await setupWorkspace(dir, "ws-a", {
      "container-workspaces.enabled": true,
      "container-workspaces.container": { mode: "own" },
    });
    fake.addWorkspace("ws-a", cwd, {
      "container-workspaces.enabled": true,
      "container-workspaces.container": { mode: "own" },
    });
    const fakeDocker = createFakeDocker();
    fakeDocker.state.images.delete(settings.image);
    let releasePull!: () => void;
    fakeDocker.state.pullGate = new Promise<void>((resolvePromise) => {
      releasePull = resolvePromise;
    });
    let pullStarted!: () => void;
    const pullStartedPromise = new Promise<void>((resolvePromise) => {
      pullStarted = resolvePromise;
    });
    fakeDocker.state.onPull = () => pullStarted();
    const failureDir = join(dir, "failures");
    const manager = new ContainerManager({
      downloads: allowAllDownloads,
      host: { uid: 501, gid: 20, username: "tester", homeDir: join(dir, "home") },
      paseoHome: join(dir, "paseo"),
      failureDir,
      log: () => {},
    });
    const control = createControl(dir, fake, {
      manager,
      docker: fakeDocker.docker,
      prepareWaitMs: 20,
    });
    try {
      control.startEnsure(
        { id: "ws-a", cwd, metadata: fake.workspaces.get("ws-a")!.metadata },
        { settings, docker: fakeDocker.docker },
        fake.paseo,
      );
      await pullStartedPromise;
      await waitFor(
        () => manager.preparation("ws-a")?.message === "Downloading image...",
      );
      const status = await control.status(fake.paseo, "ws-a");
      assert.equal(status.enabled, true);
      assert.equal(status.preparation?.message, "Downloading image...");
      assert.equal(status.downloadingImage, true);
      const progressFile = join(failureDir, `${containerName("ws-a")}.txt`);
      let content = "";
      const deadline = Date.now() + 1000;
      while (Date.now() < deadline) {
        content = await readFile(progressFile, "utf8").catch(() => "");
        if (content.includes("progress: Downloading image...")) break;
        await new Promise((resolvePromise) => setTimeout(resolvePromise, 5));
      }
      assert.match(content, /^progress: Downloading image\.\.\.$/m);
      releasePull();
      await waitFor(
        () => fakeDocker.state.containers.has(containerName("ws-a")),
        1000,
      );
      const after = await control.status(fake.paseo, "ws-a");
      assert.equal(after.preparation, null);
    } finally {
      releasePull();
      control.dispose();
    }
  });
});

test("cancelling right after the container started stops it again", async () => {
  await withTempDir(async (dir) => {
    const fake = new FakePaseo();
    const cwd = join(dir, "workspace");
    await mkdir(cwd, { recursive: true });
    fake.addWorkspace("ws-a", cwd, {
      "container-workspaces.enabled": false,
      "container-workspaces.container": { mode: "own" },
    });
    const fakeDocker = createFakeDocker();
    const manager = new ContainerManager({
      downloads: allowAllDownloads,
      host: { uid: 501, gid: 20, username: "tester", homeDir: join(dir, "home") },
      paseoHome: join(dir, "paseo"),
      failureDir: join(dir, "failures"),
      log: () => {},
    });
    const ensureTarget = manager.ensureTarget.bind(manager);
    let release!: () => void;
    const gate = new Promise<void>((resolvePromise) => {
      release = resolvePromise;
    });
    manager.ensureTarget = async (target, context) => {
      const result = await ensureTarget(target, context);
      await gate;
      return result;
    };
    const control = createControl(dir, fake, { manager, docker: fakeDocker.docker });
    const running = () =>
      fakeDocker.state.containers.get(containerName("ws-a"))?.running === true;
    try {
      await control.requestTurnOn(fake.paseo, "ws-a");
      await waitFor(running);
      await control.cancelPreparation(fake.paseo, "ws-a");
      release();
      await waitFor(() => !running());
      const status = await control.status(fake.paseo, "ws-a");
      assert.equal(status.enabled, false);
      assert.equal(status.turningOn, false);
    } finally {
      release();
      control.dispose();
    }
  });
});

test("cancelPreparation on a workspace that is on does nothing and keeps it on", async () => {
  await withTempDir(async (dir) => {
    const fake = new FakePaseo();
    const cwd = await setupWorkspace(dir, "ws-a", {
      "container-workspaces.enabled": true,
      "container-workspaces.container": { mode: "own" },
    });
    fake.addWorkspace("ws-a", cwd, {
      "container-workspaces.enabled": true,
      "container-workspaces.container": { mode: "own" },
    });
    const fakeDocker = createFakeDocker();
    fakeDocker.state.images.delete(settings.image);
    let releasePull!: () => void;
    fakeDocker.state.pullGate = new Promise<void>((resolvePromise) => {
      releasePull = resolvePromise;
    });
    let pullStarted!: () => void;
    const pullStartedPromise = new Promise<void>((resolvePromise) => {
      pullStarted = resolvePromise;
    });
    fakeDocker.state.onPull = () => pullStarted();
    const manager = new ContainerManager({
      downloads: allowAllDownloads,
      host: { uid: 501, gid: 20, username: "tester", homeDir: join(dir, "home") },
      paseoHome: join(dir, "paseo"),
      failureDir: join(dir, "failures"),
      log: () => {},
    });
    const control = createControl(dir, fake, {
      manager,
      docker: fakeDocker.docker,
    });
    try {
      control.startEnsure(
        { id: "ws-a", cwd, metadata: fake.workspaces.get("ws-a")!.metadata },
        { settings, docker: fakeDocker.docker },
        fake.paseo,
      );
      await pullStartedPromise;
      await waitFor(() => manager.preparation("ws-a") !== null);
      const unchanged = await control.cancelPreparation(fake.paseo, "ws-a");
      assert.equal(unchanged.enabled, true);
      assert.equal(
        fake.workspaces.get("ws-a")?.metadata["container-workspaces.enabled"],
        true,
      );
      assert.notEqual(manager.preparation("ws-a"), null);
      releasePull();
      await waitFor(
        () => fakeDocker.state.containers.has(containerName("ws-a")),
        1000,
      );
      const after = await control.status(fake.paseo, "ws-a");
      assert.equal(after.enabled, true);
      assert.equal(after.preparation, null);
    } finally {
      releasePull();
      control.dispose();
    }
  });
});

test("a server-owned turn-on finishes after the popover closes, joins a second press and moves agents", async () => {
  await withTempDir(async (dir) => {
    const fake = new FakePaseo();
    const cwd = await setupWorkspace(dir, "ws-a", {
      "container-workspaces.enabled": false,
      "container-workspaces.container": { mode: "own" },
    });
    fake.addWorkspace("ws-a", cwd, {
      "container-workspaces.enabled": false,
      "container-workspaces.container": { mode: "own" },
    });
    fake.addAgent({
      id: "a-idle",
      workspaceId: "ws-a",
      status: "idle",
      metadata: { "container-workspaces.agent-side": "host" },
    });
    const fakeDocker = createFakeDocker();
    fakeDocker.state.images.delete(settings.image);
    let releasePull!: () => void;
    fakeDocker.state.pullGate = new Promise<void>((resolvePromise) => {
      releasePull = resolvePromise;
    });
    let pullStarted!: () => void;
    const pullStartedPromise = new Promise<void>((resolvePromise) => {
      pullStarted = resolvePromise;
    });
    fakeDocker.state.onPull = () => pullStarted();
    const manager = new ContainerManager({
      downloads: allowAllDownloads,
      host: { uid: 501, gid: 20, username: "tester", homeDir: join(dir, "home") },
      paseoHome: join(dir, "paseo"),
      failureDir: join(dir, "failures"),
      log: () => {},
    });
    const control = createControl(dir, fake, {
      manager,
      docker: fakeDocker.docker,
    });
    try {
      const began = Date.now();
      const first = await control.requestTurnOn(fake.paseo, "ws-a");
      assert.ok(Date.now() - began < 500, "requestTurnOn must return quickly");
      assert.equal(first.enabled, false);
      assert.equal(first.turningOn, true);
      assert.equal(first.turnOnError, null);
      assert.equal(
        fake.workspaces.get("ws-a")?.metadata["container-workspaces.enabled"],
        false,
      );
      const second = await control.requestTurnOn(fake.paseo, "ws-a");
      assert.equal(second.turningOn, true);
      await pullStartedPromise;
      assert.equal(
        fakeDocker.calls.filter((call) => call.args[0] === "pull").length,
        1,
      );
      releasePull();
      await waitForAsync(async () => {
        const status = await control.status(fake.paseo, "ws-a");
        return status.enabled && !status.turningOn;
      });
      const status = await control.status(fake.paseo, "ws-a");
      assert.equal(status.containerExists, true);
      assert.equal(status.turnOnError, null);
      assert.equal(
        fake.workspaces.get("ws-a")?.metadata["container-workspaces.enabled"],
        true,
      );
      assert.ok(fake.reloads.includes("a-idle"));
      assert.equal(
        fake.agents.get("a-idle")?.metadata?.["container-workspaces.agent-side"],
        "container",
      );
    } finally {
      releasePull();
      control.dispose();
    }
  });
});

test("a failed turn-on stays off, shows the error until the next attempt and leaves nothing running", async () => {
  await withTempDir(async (dir) => {
    const fake = new FakePaseo();
    const cwd = await setupWorkspace(dir, "ws-a", {
      "container-workspaces.enabled": false,
      "container-workspaces.container": { mode: "own" },
    });
    fake.addWorkspace("ws-a", cwd, {
      "container-workspaces.enabled": false,
      "container-workspaces.container": { mode: "own" },
    });
    const fakeDocker = createFakeDocker();
    fakeDocker.state.images.delete(settings.image);
    const downloads = {
      isImageApproved: async () => false,
      isCodexEnabled: async () => false,
    };
    const manager = new ContainerManager({
      downloads,
      host: { uid: 501, gid: 20, username: "tester", homeDir: join(dir, "home") },
      paseoHome: join(dir, "paseo"),
      failureDir: join(dir, "failures"),
      log: () => {},
    });
    const control = createControl(dir, fake, {
      manager,
      docker: fakeDocker.docker,
      downloads,
    });
    try {
      await control.requestTurnOn(fake.paseo, "ws-a");
      await waitForAsync(async () => !(await control.status(fake.paseo, "ws-a")).turningOn);
      const failed = await control.status(fake.paseo, "ws-a");
      assert.equal(failed.enabled, false);
      assert.match(failed.turnOnError ?? "", /is not on this machine/);
      assert.equal(
        fake.workspaces.get("ws-a")?.metadata["container-workspaces.enabled"],
        false,
      );
      assert.equal(fakeDocker.state.containers.size, 0);
      assert.equal(fakeDocker.state.volumes.size, 0);
      const stillThere = await control.status(fake.paseo, "ws-a");
      assert.equal(stillThere.turnOnError, failed.turnOnError);

      fakeDocker.state.images.add(settings.image);
      await control.requestTurnOn(fake.paseo, "ws-a");
      await waitForAsync(async () => {
        const status = await control.status(fake.paseo, "ws-a");
        return status.enabled && !status.turningOn;
      });
      const fixed = await control.status(fake.paseo, "ws-a");
      assert.equal(fixed.turnOnError, null);
      assert.equal(fixed.containerExists, true);
    } finally {
      control.dispose();
    }
  });
});

test("approve-and-turn-on starts the same pending turn-on for an off workspace", async () => {
  await withTempDir(async (dir) => {
    const fake = new FakePaseo();
    const cwd = await setupWorkspace(dir, "ws-a", {
      "container-workspaces.enabled": false,
      "container-workspaces.container": { mode: "own" },
    });
    fake.addWorkspace("ws-a", cwd, {
      "container-workspaces.enabled": false,
      "container-workspaces.container": { mode: "own" },
    });
    const fakeDocker = createFakeDocker();
    fakeDocker.state.images.delete(settings.image);
    let releasePull!: () => void;
    fakeDocker.state.pullGate = new Promise<void>((resolvePromise) => {
      releasePull = resolvePromise;
    });
    const manager = new ContainerManager({
      downloads: allowAllDownloads,
      host: { uid: 501, gid: 20, username: "tester", homeDir: join(dir, "home") },
      paseoHome: join(dir, "paseo"),
      failureDir: join(dir, "failures"),
      log: () => {},
    });
    const control = createControl(dir, fake, {
      manager,
      docker: fakeDocker.docker,
    });
    try {
      await control.startApprovedDownload(fake.paseo, "ws-a");
      const status = await control.status(fake.paseo, "ws-a");
      assert.equal(status.enabled, false);
      assert.equal(status.turningOn, true);
      assert.equal(
        fake.workspaces.get("ws-a")?.metadata["container-workspaces.enabled"],
        false,
      );
      releasePull();
      await waitForAsync(async () => {
        const current = await control.status(fake.paseo, "ws-a");
        return current.enabled && !current.turningOn;
      });
      assert.ok(fakeDocker.state.containers.has(containerName("ws-a")));
    } finally {
      releasePull();
      control.dispose();
    }
  });
});

test("two workspaces turning on the shared container are independent when one cancels", async () => {
  await withTempDir(async (dir) => {
    const main = join(dir, "main");
    const cwdA = join(main, "a");
    const cwdB = join(main, "b");
    await mkdir(cwdA, { recursive: true });
    await mkdir(cwdB, { recursive: true });
    const fake = new FakePaseo();
    const metadataA = {
      "container-workspaces.enabled": false,
      "container-workspaces.container": { mode: "shared" },
    };
    const metadataB = {
      "container-workspaces.enabled": false,
      "container-workspaces.container": { mode: "shared" },
    };
    fake.addWorkspace("ws-a", cwdA, metadataA, { projectId: "p1", projectRootPath: main });
    fake.addWorkspace("ws-b", cwdB, metadataB, { projectId: "p2", projectRootPath: main });
    const fakeDocker = createFakeDocker();
    fakeDocker.state.images.delete(settings.image);
    let releasePull!: () => void;
    fakeDocker.state.pullGate = new Promise<void>((resolvePromise) => {
      releasePull = resolvePromise;
    });
    let pullStarted!: () => void;
    const pullStartedPromise = new Promise<void>((resolvePromise) => {
      pullStarted = resolvePromise;
    });
    fakeDocker.state.onPull = () => pullStarted();
    const manager = new ContainerManager({
      downloads: allowAllDownloads,
      host: { uid: 501, gid: 20, username: "tester", homeDir: join(dir, "home") },
      paseoHome: join(dir, "paseo"),
      failureDir: join(dir, "failures"),
      log: () => {},
    });
    const control = createControl(dir, fake, {
      manager,
      docker: fakeDocker.docker,
      getSettings: async () => ({
        ...settings,
        shared: { folders: [await realpath(main)] },
      }),
    });
    try {
      await control.requestTurnOn(fake.paseo, "ws-a");
      await control.requestTurnOn(fake.paseo, "ws-b");
      await pullStartedPromise;
      assert.equal(
        fakeDocker.calls.filter((call) => call.args[0] === "pull").length,
        1,
      );
      const cancelledA = await control.cancelPreparation(fake.paseo, "ws-a");
      assert.equal(cancelledA.enabled, false);
      assert.equal(cancelledA.turningOn, false);
      const statusB = await control.status(fake.paseo, "ws-b");
      assert.equal(statusB.turningOn, true);
      assert.equal(statusB.enabled, false);
      releasePull();
      await waitForAsync(async () => {
        const status = await control.status(fake.paseo, "ws-b");
        return status.enabled && !status.turningOn;
      });
      const sharedName = sharedNameFor(dir);
      assert.equal(fakeDocker.state.containers.get(sharedName)?.running, true);
      assert.equal(
        fake.workspaces.get("ws-a")?.metadata["container-workspaces.enabled"],
        false,
      );
      assert.equal(
        fake.workspaces.get("ws-b")?.metadata["container-workspaces.enabled"],
        true,
      );
    } finally {
      releasePull();
      control.dispose();
    }
  });
});

test("turning off an enabled workspace during a download aborts it and leaves nothing running", async () => {
  await withTempDir(async (dir) => {
    const fake = new FakePaseo();
    const cwd = await setupWorkspace(dir, "ws-a", {
      "container-workspaces.enabled": true,
      "container-workspaces.container": { mode: "own" },
    });
    fake.addWorkspace("ws-a", cwd, {
      "container-workspaces.enabled": true,
      "container-workspaces.container": { mode: "own" },
    });
    const fakeDocker = createFakeDocker();
    fakeDocker.state.images.delete(settings.image);
    let releasePull!: () => void;
    fakeDocker.state.pullGate = new Promise<void>((resolvePromise) => {
      releasePull = resolvePromise;
    });
    let pullStarted!: () => void;
    const pullStartedPromise = new Promise<void>((resolvePromise) => {
      pullStarted = resolvePromise;
    });
    fakeDocker.state.onPull = () => pullStarted();
    const manager = new ContainerManager({
      downloads: allowAllDownloads,
      host: { uid: 501, gid: 20, username: "tester", homeDir: join(dir, "home") },
      paseoHome: join(dir, "paseo"),
      failureDir: join(dir, "failures"),
      log: () => {},
    });
    const control = createControl(dir, fake, {
      manager,
      docker: fakeDocker.docker,
    });
    try {
      control.startEnsure(
        { id: "ws-a", cwd, metadata: fake.workspaces.get("ws-a")!.metadata },
        { settings, docker: fakeDocker.docker },
        fake.paseo,
      );
      await pullStartedPromise;
      await waitFor(() => manager.preparation("ws-a") !== null);
      const off = await control.setEnabled(fake.paseo, "ws-a", false);
      assert.equal(off.enabled, false);
      assert.equal(off.preparation, null);
      assert.equal(
        fake.workspaces.get("ws-a")?.metadata["container-workspaces.enabled"],
        false,
      );
      releasePull();
      await waitFor(
        () =>
          manager.preparation("ws-a") === null &&
          !fakeDocker.state.containers.has(containerName("ws-a")) &&
          !fakeDocker.state.volumes.has(volumeName("ws-a")),
      );
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 50));
      assert.equal(fakeDocker.state.containers.has(containerName("ws-a")), false);
    } finally {
      releasePull();
      control.dispose();
    }
  });
});

test("archive and dispose end a pending turn-on", async () => {
  await withTempDir(async (dir) => {
    const fake = new FakePaseo();
    const cwd = await setupWorkspace(dir, "ws-a", {
      "container-workspaces.enabled": false,
      "container-workspaces.container": { mode: "own" },
    });
    fake.addWorkspace("ws-a", cwd, {
      "container-workspaces.enabled": false,
      "container-workspaces.container": { mode: "own" },
    });
    const fakeDocker = createFakeDocker();
    fakeDocker.state.images.delete(settings.image);
    let releasePull!: () => void;
    fakeDocker.state.pullGate = new Promise<void>((resolvePromise) => {
      releasePull = resolvePromise;
    });
    let pullStarted!: () => void;
    const pullStartedPromise = new Promise<void>((resolvePromise) => {
      pullStarted = resolvePromise;
    });
    fakeDocker.state.onPull = () => pullStarted();
    const manager = new ContainerManager({
      downloads: allowAllDownloads,
      host: { uid: 501, gid: 20, username: "tester", homeDir: join(dir, "home") },
      paseoHome: join(dir, "paseo"),
      failureDir: join(dir, "failures"),
      log: () => {},
    });
    const first = createControl(dir, fake, {
      manager,
      docker: fakeDocker.docker,
    });
    try {
      await first.requestTurnOn(fake.paseo, "ws-a");
      await pullStartedPromise;
      await first.archiveWorkspace(fake.paseo, {
        id: "ws-a",
        cwd,
        untrusted: false,
        metadata: fake.workspaces.get("ws-a")!.metadata,
      });
      const archived = await first.status(fake.paseo, "ws-a");
      assert.equal(archived.turningOn, false);
      assert.equal(archived.preparation, null);
      await waitFor(
        () =>
          manager.preparation("ws-a") === null &&
          !fakeDocker.state.containers.has(containerName("ws-a")),
      );
      first.dispose();

      const second = createControl(dir, fake, {
        manager,
        docker: fakeDocker.docker,
      });
      await second.requestTurnOn(fake.paseo, "ws-a");
      await waitFor(() => manager.preparation("ws-a") !== null);
      second.dispose();
      releasePull();
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 100));
      assert.equal(fakeDocker.state.containers.has(containerName("ws-a")), false);
      assert.equal(fakeDocker.state.volumes.has(volumeName("ws-a")), false);
    } finally {
      releasePull();
      first.dispose();
    }
  });
});

test("startup recovery stops kept containers even after choosing delete later", async () => {
  await withTempDir(async (dir) => {
    const fake = new FakePaseo();
    const cwd = await setupWorkspace(dir, "ws-a", { "container-workspaces.enabled": false });
    fake.addWorkspace("ws-a", cwd, { "container-workspaces.enabled": false });
    const fakeDocker = createFakeDocker();
    const manager = new ContainerManager({
      downloads: allowAllDownloads,
      host: { uid: 501, gid: 20, username: "tester", homeDir: join(dir, "home") },
      paseoHome: join(dir, "paseo"),
      log: () => {},
    });
    await manager.ensure({ id: "ws-a", cwd }, { docker: fakeDocker.docker, settings });
    const control = createControl(dir, fake, {
      manager,
      docker: fakeDocker.docker,
      removalRetryMs: 10,
      getSettings: async () => ({ ...settings, turnOffBehavior: "delete" }),
    });
    try {
      await control.resumeDeferredRemovals(fake.paseo);
      const name = containerName("ws-a");
      await waitFor(() => fakeDocker.state.containers.get(name)?.running === false, 1000);
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 50));
      assert.ok(fakeDocker.state.containers.has(name));
      assert.ok(fakeDocker.state.volumes.has(volumeName("ws-a")));
    } finally {
      control.dispose();
    }
  });
});

test("a first image download reports Downloading image without waiting", async () => {
  await withTempDir(async (dir) => {
    const fake = new FakePaseo();
    const cwd = await setupWorkspace(dir, "ws-a");
    fake.addWorkspace("ws-a", cwd, { "container-workspaces.enabled": true });
    const fakeDocker = createFakeDocker();
    fakeDocker.state.images.delete(settings.image);
    let releasePull!: () => void;
    fakeDocker.state.pullGate = new Promise<void>((resolvePromise) => {
      releasePull = resolvePromise;
    });
    let pullStarted!: () => void;
    const started = new Promise<void>((resolvePromise) => {
      pullStarted = resolvePromise;
    });
    fakeDocker.state.onPull = () => pullStarted();
    const manager = new ContainerManager({ downloads: allowAllDownloads,
      host: { uid: 501, gid: 20, username: "tester", homeDir: join(dir, "home") },
      paseoHome: join(dir, "paseo"),
      failureDir: join(dir, "failures"),
      log: () => {},
    });
    const control = createControl(dir, fake, {
      manager,
      docker: fakeDocker.docker,
      prepareWaitMs: 5000,
    });
    try {
      const began = Date.now();
      const startedPrepare = control.prepareSwitch(fake.paseo, "ws-a");
      await started;
      const status = await control.status(fake.paseo, "ws-a");
      assert.equal(status.downloadingImage, true);
      const downloadStatus = await control.prepareTerminal(fake.paseo, "ws-a");
      assert.equal(downloadStatus.status, "preparing");
      assert.equal(downloadStatus.message, "Downloading image...");
      assert.equal(downloadStatus.marker, null);
      const prepared = await startedPrepare;
      assert.equal(prepared.status, "preparing");
      assert.equal(prepared.message, "Downloading image...");
      assert.ok(Date.now() - began < 2000);
      releasePull();
      await waitFor(
        () => fakeDocker.state.containers.has(containerName("ws-a")),
        1000,
      );
      const ready = await control.prepareSwitch(fake.paseo, "ws-a");
      assert.equal(ready.status, "ready");
      const after = await control.status(fake.paseo, "ws-a");
      assert.equal(after.downloadingImage, false);
    } finally {
      releasePull();
      control.dispose();
    }
  });
});

test("status shows a plain preparation error from the failure file", async () => {
  await withTempDir(async (dir) => {
    const fake = new FakePaseo();
    const cwd = await setupWorkspace(dir, "ws-a");
    fake.addWorkspace("ws-a", cwd, { "container-workspaces.enabled": true });
    const failureDir = join(dir, "failures");
    await mkdir(failureDir, { recursive: true });
    await writeFile(
      join(failureDir, `${containerName("ws-a")}.txt`),
      'workspace: ws-a\nDocker could not download image "bad": access was denied.\n',
    );
    const control = createControl(dir, fake, { docker: createFakeDocker().docker });
    try {
      const status = await control.status(fake.paseo, "ws-a");
      assert.ok(
        status.errors.includes('Docker could not download image "bad": access was denied.'),
        JSON.stringify(status.errors),
      );
      assert.equal(status.downloadingImage, false);
    } finally {
      control.dispose();
    }
  });
});

test("changing to an image that is not local returns while the download runs in background", async () => {
  await withTempDir(async (dir) => {
    const fake = new FakePaseo();
    const cwd = await setupWorkspace(dir, "ws-a", {
      "container-workspaces.enabled": true,
      "container-workspaces.container": { mode: "own", image: "image-a" },
    });
    fake.addWorkspace("ws-a", cwd, {
      "container-workspaces.enabled": true,
      "container-workspaces.container": { mode: "own", image: "image-a" },
    });
    const fakeDocker = createFakeDocker();
    fakeDocker.state.images.add("image-a");
    let releasePull!: () => void;
    fakeDocker.state.pullGate = new Promise<void>((resolvePromise) => {
      releasePull = resolvePromise;
    });
    let pullStarted!: () => void;
    const started = new Promise<void>((resolvePromise) => {
      pullStarted = resolvePromise;
    });
    fakeDocker.state.onPull = () => pullStarted();
    const manager = new ContainerManager({ downloads: allowAllDownloads,
      host: { uid: 501, gid: 20, username: "tester", homeDir: join(dir, "home") },
      paseoHome: join(dir, "paseo"),
      failureDir: join(dir, "failures"),
      log: () => {},
    });
    const control = createControl(dir, fake, { manager, docker: fakeDocker.docker });
    try {
      await control.setEnabled(fake.paseo, "ws-a", true);
      const update = control.updateWorkspaceConfig(fake.paseo, "ws-a", {
        overrides: { image: "image-b" },
      });
      const status = await update;
      assert.equal(status.effective.image, "image-b");
      await started;
      const during = await control.status(fake.paseo, "ws-a");
      assert.equal(during.downloadingImage, true);
      releasePull();
      await waitFor(
        () => fakeDocker.state.containers.get(containerName("ws-a"))?.image === "image-b",
        1500,
      );
    } finally {
      releasePull();
      control.dispose();
    }
  });
});

test("project image context reports detection, remembered and repository image", async () => {
  await withTempDir(async (dir) => {
    const repo = join(dir, "repo");
    await mkdir(join(repo, ".paseo"), { recursive: true });
    await writeFile(join(repo, "pom.xml"), "<project/>\n");
    const fake = new FakePaseo();
    const cwd = await setupWorkspace(dir, "ws-a");
    fake.addWorkspace("ws-a", cwd, {});
    Object.assign(fake.paseo, {
      projects: {
        list: async () => ({
          projects: [
            {
              projectId: "project-1",
              projectRootPath: repo,
              projectDisplayName: "Shop",
            },
          ],
        }),
      },
    });
    const projectImages = new ProjectImageStore({
      filePath: join(dir, "project-images.json"),
      log: () => {},
    });
    await projectImages.set("project-1", "gradle:9-jdk21");
    const control = createControl(dir, fake, { projectImages });
    try {
      const context = await control.projectImageContext(fake.paseo, {
        projectId: "project-1",
      });
      assert.equal(context.projectName, "Shop");
      assert.equal(context.projectRootPath, repo);
      assert.deepEqual(context.detected, {
        image: "maven:3-eclipse-temurin-21",
        label: "Java 21 + Maven",
        file: "pom.xml",
      });
      assert.equal(context.remembered, "gradle:9-jdk21");
      assert.equal(context.repository, null);

      await writeFile(
        join(repo, ".paseo", "container.json"),
        JSON.stringify({ image: "repo/image:1" }),
      );
      const withRepo = await control.projectImageContext(fake.paseo, {
        projectId: "project-1",
      });
      assert.deepEqual(withRepo.repository, { kind: "image", image: "repo/image:1" });

      const remembered = await control.rememberedProjectImages(fake.paseo);
      assert.deepEqual(remembered.items, [
        {
          projectId: "project-1",
          projectName: "Shop",
          image: "gradle:9-jdk21",
        },
      ]);
    } finally {
      control.dispose();
    }
  });
});

test("a non-local image change on a busy container is applied after use ends", async () => {
  await withTempDir(async (dir) => {
    const fake = new FakePaseo();
    const cwd = await setupWorkspace(dir, "ws-a", {
      "container-workspaces.enabled": true,
      "container-workspaces.container": { mode: "own", image: "image-a" },
    });
    fake.addWorkspace("ws-a", cwd, {
      "container-workspaces.enabled": true,
      "container-workspaces.container": { mode: "own", image: "image-a" },
    });
    const fakeDocker = createFakeDocker();
    fakeDocker.state.images.add("image-a");
    const manager = new ContainerManager({ downloads: allowAllDownloads,
      host: { uid: 501, gid: 20, username: "tester", homeDir: join(dir, "home") },
      paseoHome: join(dir, "paseo"),
      failureDir: join(dir, "failures"),
      log: () => {},
    });
    const control = createControl(dir, fake, {
      manager,
      docker: fakeDocker.docker,
      removalRetryMs: 10,
    });
    try {
      await control.setEnabled(fake.paseo, "ws-a", true);
      assert.equal(fakeDocker.state.containers.get(containerName("ws-a"))?.image, "image-a");
      fakeDocker.state.processes.push({ pid: 42, args: "npm run dev" });
      const status = await control.updateWorkspaceConfig(fake.paseo, "ws-a", {
        overrides: { image: "image-b" },
      });
      assert.ok(
        status.pendingChanges.some((change) => change.includes("image")),
        JSON.stringify(status.pendingChanges),
      );
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 40));
      assert.equal(fakeDocker.state.containers.get(containerName("ws-a"))?.image, "image-a");
      fakeDocker.state.processes = fakeDocker.state.processes.filter(
        (process) => process.args !== "npm run dev",
      );
      await waitFor(
        () => fakeDocker.state.containers.get(containerName("ws-a"))?.image === "image-b",
        1500,
      );
    } finally {
      control.dispose();
    }
  });
});

test("status ignores a stale failure file while the container is off", async () => {
  await withTempDir(async (dir) => {
    const fake = new FakePaseo();
    const cwd = await setupWorkspace(dir, "ws-a");
    fake.addWorkspace("ws-a", cwd, { "container-workspaces.enabled": false });
    const failureDir = join(dir, "failures");
    await mkdir(failureDir, { recursive: true });
    await writeFile(
      join(failureDir, `${containerName("ws-a")}.txt`),
      'workspace: ws-a\nDocker could not download image "bad": access was denied.\n',
    );
    const control = createControl(dir, fake, { docker: createFakeDocker().docker });
    try {
      const off = await control.status(fake.paseo, "ws-a");
      assert.equal(off.enabled, false);
      assert.ok(
        !off.errors.some((error) => error.includes("access was denied")),
        JSON.stringify(off.errors),
      );
      fake.workspaces.get("ws-a")!.metadata["container-workspaces.enabled"] = true;
      const on = await control.status(fake.paseo, "ws-a");
      assert.ok(
        on.errors.some((error) => error.includes("access was denied")),
        JSON.stringify(on.errors),
      );
    } finally {
      control.dispose();
    }
  });
});

test("metadata and default settings cannot approve a download", async () => {
  await withTempDir(async (dir) => {
    const fake = new FakePaseo();
    const cwd = await setupWorkspace(dir, "ws-no-approval", {
      "container-workspaces.enabled": false,
      "container-workspaces.downloads": {
        images: { [settings.image]: true },
        codex: true,
      },
      downloads: { images: { [settings.image]: true }, codex: true },
    });
    fake.addWorkspace("ws-no-approval", cwd, {
      "container-workspaces.enabled": false,
      "container-workspaces.downloads": {
        images: { [settings.image]: true },
        codex: true,
      },
      downloads: { images: { [settings.image]: true }, codex: true },
    });
    const fakeDocker = createFakeDocker();
    fakeDocker.state.images.delete(settings.image);
    const downloads = {
      isImageApproved: async () => false,
      isCodexEnabled: async () => false,
    };
    const manager = new ContainerManager({
      downloads,
      host: { uid: 501, gid: 20, username: "tester", homeDir: join(dir, "home") },
      paseoHome: join(dir, "paseo"),
      log: () => {},
    });
    const control = createControl(dir, fake, {
      manager,
      docker: fakeDocker.docker,
      downloads,
      getSettings: async () =>
        ({
          ...settings,
          downloads: { images: { [settings.image]: true }, codex: true },
        }) as unknown as ContainerSettingsValues,
    });
    try {
      await assert.rejects(
        control.setEnabled(fake.paseo, "ws-no-approval", true),
        DownloadNotApprovedError,
      );
      assert.equal(
        fakeDocker.calls.some((call) => call.args[0] === "pull" || call.args[0] === "build"),
        false,
      );
      assert.equal(fake.workspaces.get("ws-no-approval")?.metadata["container-workspaces.enabled"], false);
      assert.equal(fakeDocker.state.containers.size, 0);
    } finally {
      control.dispose();
    }
  });
});

test("pending image changes do not retry in a loop without approval", async () => {
  await withTempDir(async (dir) => {
    const fake = new FakePaseo();
    const cwd = await setupWorkspace(dir, "ws-pending-approval", {
      "container-workspaces.enabled": true,
      "container-workspaces.container": { mode: "own", image: "image-a" },
    });
    fake.addWorkspace("ws-pending-approval", cwd, {
      "container-workspaces.enabled": true,
      "container-workspaces.container": { mode: "own", image: "image-a" },
    });
    const fakeDocker = createFakeDocker();
    fakeDocker.state.images.add("image-a");
    const downloads = {
      isImageApproved: async (image: string) => image === "image-a",
      isCodexEnabled: async () => false,
    };
    const manager = new ContainerManager({
      downloads,
      host: { uid: 501, gid: 20, username: "tester", homeDir: join(dir, "home") },
      paseoHome: join(dir, "paseo"),
      failureDir: join(dir, "failures"),
      log: () => {},
    });
    const control = createControl(dir, fake, {
      manager,
      docker: fakeDocker.docker,
      downloads,
      removalRetryMs: 10,
    });
    try {
      await control.setEnabled(fake.paseo, "ws-pending-approval", true);
      const name = containerName("ws-pending-approval");
      const original = fakeDocker.state.containers.get(name)!;
      fakeDocker.state.processes.push({ pid: 42, args: "npm run dev" });
      await control.updateWorkspaceConfig(fake.paseo, "ws-pending-approval", {
        overrides: { image: "image-b" },
      });
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 80));
      await control.status(fake.paseo, "ws-pending-approval");
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 80));
      assert.equal(fakeDocker.state.containers.get(name), original);
      assert.equal(original.image, "image-a");
      assert.equal(fakeDocker.calls.some((call) => call.args[0] === "pull"), false);
      assert.equal(fakeDocker.calls.some((call) => call.args[0] === "rm"), false);
    } finally {
      control.dispose();
    }
  });
});

test("status reports missing unapproved images and Codex state for the popover", async () => {
  await withTempDir(async (dir) => {
    const fake = new FakePaseo();
    const cwd = await setupWorkspace(dir, "ws-download-info");
    fake.addWorkspace("ws-download-info", cwd, {
      "container-workspaces.enabled": true,
    });
    fake.addAgent({
      id: "a-codex",
      workspaceId: "ws-download-info",
      provider: "codex",
      status: "idle",
      metadata: { "container-workspaces.agent-side": "container" },
    });
    const fakeDocker = createFakeDocker();
    fakeDocker.state.images.delete(settings.image);
    const downloads = new DownloadStore({
      filePath: join(dir, "downloads.json"),
      log: () => {},
    });
    const manager = new ContainerManager({
      downloads,
      host: { uid: 501, gid: 20, username: "tester", homeDir: join(dir, "home") },
      paseoHome: join(dir, "paseo"),
      log: () => {},
    });
    const control = createControl(dir, fake, {
      manager,
      docker: fakeDocker.docker,
      downloads,
    });
    try {
      const status = await control.status(fake.paseo, "ws-download-info");
      assert.deepEqual(status.imageDownload, {
        kind: "image",
        image: settings.image,
        registry: "mcr.microsoft.com",
        dockerfile: null,
      });
      assert.equal(status.codexAgentOpen, true);
      assert.equal(status.codexEnabled, false);

      const info = await control.imageDownloadInfo(settings.image);
      assert.equal(info.present, false);
      assert.equal(info.approved, false);
      assert.equal(info.registry, "mcr.microsoft.com");
      assert.equal(info.needsApproval, true);

      await downloads.approveImage(settings.image);
      const approved = await control.status(fake.paseo, "ws-download-info");
      assert.equal(approved.imageDownload, null);
      assert.equal((await control.imageDownloadInfo(settings.image)).needsApproval, false);

      await downloads.setCodexEnabled(true);
      const codex = await control.status(fake.paseo, "ws-download-info");
      assert.equal(codex.codexEnabled, true);
    } finally {
      control.dispose();
    }
  });
});

test("prepareSwitch and prepareTerminal refuse an unapproved image without pulling", async () => {
  await withTempDir(async (dir) => {
    const fake = new FakePaseo();
    const cwd = await setupWorkspace(dir, "ws-prepare-refused");
    fake.addWorkspace("ws-prepare-refused", cwd, {
      "container-workspaces.enabled": true,
    });
    const fakeDocker = createFakeDocker();
    fakeDocker.state.images.delete(settings.image);
    const downloads = {
      isImageApproved: async () => false,
      isCodexEnabled: async () => false,
    };
    const manager = new ContainerManager({
      downloads,
      host: { uid: 501, gid: 20, username: "tester", homeDir: join(dir, "home") },
      paseoHome: join(dir, "paseo"),
      failureDir: join(dir, "failures"),
      log: () => {},
    });
    const control = createControl(dir, fake, {
      manager,
      docker: fakeDocker.docker,
      downloads,
    });
    try {
      await assert.rejects(
        control.prepareSwitch(fake.paseo, "ws-prepare-refused"),
        DownloadNotApprovedError,
      );
      await assert.rejects(
        control.prepareTerminal(fake.paseo, "ws-prepare-refused"),
        /Open the Container button in this workspace and press Download image\./,
      );
      assert.equal(fakeDocker.calls.some((call) => call.args[0] === "pull"), false);
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 40));
      assert.equal(fakeDocker.calls.some((call) => call.args[0] === "pull"), false);
    } finally {
      control.dispose();
    }
  });
});

test("an approved popover download starts the waiting image change", async () => {
  await withTempDir(async (dir) => {
    const fake = new FakePaseo();
    const cwd = await setupWorkspace(dir, "ws-approve-start", {
      "container-workspaces.enabled": true,
      "container-workspaces.container": { mode: "own", image: "image-a" },
    });
    fake.addWorkspace("ws-approve-start", cwd, {
      "container-workspaces.enabled": true,
      "container-workspaces.container": { mode: "own", image: "image-a" },
    });
    const fakeDocker = createFakeDocker();
    fakeDocker.state.images.add("image-a");
    const downloads = new DownloadStore({
      filePath: join(dir, "downloads.json"),
      log: () => {},
    });
    const manager = new ContainerManager({
      downloads,
      host: { uid: 501, gid: 20, username: "tester", homeDir: join(dir, "home") },
      paseoHome: join(dir, "paseo"),
      failureDir: join(dir, "failures"),
      log: () => {},
    });
    const control = createControl(dir, fake, {
      manager,
      docker: fakeDocker.docker,
      downloads,
      removalRetryMs: 10,
    });
    try {
      await control.setEnabled(fake.paseo, "ws-approve-start", true);
      const name = containerName("ws-approve-start");
      const old = fakeDocker.state.containers.get(name)!;
      await control.updateWorkspaceConfig(fake.paseo, "ws-approve-start", {
        overrides: { image: "image-b" },
      });
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 30));
      assert.equal(fakeDocker.state.containers.get(name), old);
      assert.equal(fakeDocker.calls.some((call) => call.args[0] === "pull"), false);

      await downloads.approveImage("image-b");
      await control.startApprovedDownload(fake.paseo, "ws-approve-start");
      await waitFor(
        () => fakeDocker.state.containers.get(name)?.image === "image-b",
        1500,
      );
      assert.ok(fakeDocker.calls.some((call) => call.args[0] === "pull"));
    } finally {
      control.dispose();
    }
  });
});

/** An RPC's `context.paseo`: every call fails once the handler has returned. */
function requestScoped(paseo: ControlPaseo): { paseo: ControlPaseo; end(): void } {
  let ended = false;
  const wrap = <T extends object>(value: T): T =>
    new Proxy(value, {
      get(target, key) {
        const member = Reflect.get(target, key) as unknown;
        if (typeof member === "function") {
          return (...args: unknown[]) => {
            if (ended) {
              return Promise.reject(new Error("Caller-scoped context.paseo cannot be used."));
            }
            const result = member.apply(target, args) as object;
            return key === "ref" ? wrap(result) : result;
          };
        }
        return typeof member === "object" && member !== null ? wrap(member) : member;
      },
    });
  return { paseo: wrap(paseo), end: () => (ended = true) };
}

test("a turn-on and a deferred stop outlive the request that started them", async () => {
  await withTempDir(async (dir) => {
    const fake = new FakePaseo();
    const cwd = await setupWorkspace(dir, "ws-a");
    fake.addWorkspace("ws-a", cwd, {});
    const fakeDocker = createFakeDocker();
    const control = createControl(dir, fake, {
      docker: fakeDocker.docker,
      serverPaseo: fake.paseo,
    });
    const turnOn = requestScoped(fake.paseo);
    await control.requestTurnOn(turnOn.paseo, "ws-a");
    turnOn.end();
    await waitFor(
      () => fake.workspaces.get("ws-a")!.metadata["container-workspaces.enabled"] === true,
      2000,
    );

    fakeDocker.state.processes.push({ pid: 9, args: "npm run dev" });
    const turnOff = requestScoped(fake.paseo);
    await control.setEnabled(turnOff.paseo, "ws-a", false);
    turnOff.end();
    fakeDocker.state.processes.pop();
    await waitFor(() => !fakeDocker.state.containers.get(containerName("ws-a"))!.running, 2000);
    control.dispose();
  });
});

test("orphan cleanup started by a request uses the plugin's own connection", async () => {
  await withTempDir(async (dir) => {
    const fake = new FakePaseo();
    fake.addWorkspace("ws-a", await setupWorkspace(dir, "ws-a"), {});
    let release!: () => void;
    const gate = new Promise<void>((resolvePromise) => (release = resolvePromise));
    let found: unknown;
    const control = createControl(dir, fake, {
      serverPaseo: fake.paseo,
      manager: {
        ensure: async () => assert.fail("not used"),
        remove: async () => {},
        hasManagedContainer: async () => false,
        async cleanupOrphans(lookup) {
          await gate;
          found = await lookup("ws-a");
        },
      },
    });
    const request = requestScoped(fake.paseo);
    await control.status(request.paseo, "ws-a");
    request.end();
    release();
    await waitFor(() => found !== undefined);
    assert.deepEqual(found, { status: "active" });
    control.dispose();
  });
});

/** Settings and Docker for a preparation that stays downloading until `release`. */
async function downloadingSetup(dir: string, shared = false) {
  const fake = new FakePaseo();
  const cwd = await realpath(await setupWorkspace(dir, "ws-a"));
  fake.addWorkspace("ws-a", cwd, {});
  fake.addAgent({ id: "a1", workspaceId: "ws-a", status: "idle" });
  const fakeDocker = createFakeDocker();
  let current: ContainerSettingsValues = shared
    ? { ...settings, shared: { folders: [cwd], image: "golang:1.99" } }
    : settings;
  const control = createControl(dir, fake, {
    docker: fakeDocker.docker,
    getSettings: async () => current,
  });
  await control.setEnabled(fake.paseo, "ws-a", true);
  let release!: () => void;
  let pulling = false;
  fakeDocker.state.pullGate = new Promise<void>((resolvePromise) => (release = resolvePromise));
  fakeDocker.state.onPull = () => (pulling = true);
  return {
    fake,
    control,
    state: fakeDocker.state,
    changeDefaultImage: () => (current = { ...current, image: "golang:1.99" }),
    pulling: () => waitFor(() => pulling, 2000),
    release,
    /** Turn off must not wait for the download, and nothing may come back after it. */
    async turnOff() {
      const off = control.setEnabled(fake.paseo, "ws-a", false);
      const blocked = new Promise((resolvePromise) => setTimeout(resolvePromise, 1000, "blocked"));
      assert.notEqual(await Promise.race([off, blocked]), "blocked");
      release();
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 100));
      assert.equal(fake.workspaces.get("ws-a")!.metadata["container-workspaces.enabled"], false);
      for (const container of fakeDocker.state.containers.values()) {
        assert.equal(container.running, false);
      }
      control.dispose();
    },
  };
}

test("turn off does not wait for the download of a new default image", async () => {
  await withTempDir(async (dir) => {
    const setup = await downloadingSetup(dir);
    setup.changeDefaultImage();
    await setup.control.status(setup.fake.paseo, "ws-a");
    await setup.pulling();
    await setup.turnOff();
  });
});

test("turn off does not wait for the download that a change to Shared started", async () => {
  await withTempDir(async (dir) => {
    const setup = await downloadingSetup(dir, true);
    const update = setup.control.updateWorkspaceConfig(setup.fake.paseo, "ws-a", {
      mode: "shared",
    });
    await setup.pulling();
    await setup.turnOff();
    await update;
  });
});

test("idle agents move to the shared container once its image has downloaded", async () => {
  await withTempDir(async (dir) => {
    const setup = await downloadingSetup(dir, true);
    await setup.control.updateWorkspaceConfig(setup.fake.paseo, "ws-a", { mode: "shared" });
    await setup.pulling();
    const target = () =>
      setup.fake.agents.get("a1")?.metadata?.["container-workspaces.agent-target"];
    assert.notEqual(target(), "shared");
    setup.release();
    await waitFor(() => target() === "shared", 2000);
    setup.control.dispose();
  });
});

test("an image without bash leaves the switch off with a clear reason", async () => {
  await withTempDir(async (dir) => {
    const fake = new FakePaseo();
    fake.addWorkspace("ws-a", await setupWorkspace(dir, "ws-a"), {});
    const fakeDocker = createFakeDocker();
    fakeDocker.state.missingTools = ["bash"];
    const control = createControl(dir, fake, { docker: fakeDocker.docker });
    await control.requestTurnOn(fake.paseo, "ws-a");
    await waitForAsync(async () =>
      /has no bash/.test((await control.status(fake.paseo, "ws-a")).turnOnError ?? ""),
    );
    assert.notEqual(fake.workspaces.get("ws-a")!.metadata["container-workspaces.enabled"], true);
    assert.equal(fakeDocker.state.containers.size, 0);
    control.dispose();
  });
});

test("changing to an image without bash keeps the working container", async () => {
  await withTempDir(async (dir) => {
    const fake = new FakePaseo();
    fake.addWorkspace("ws-a", await setupWorkspace(dir, "ws-a"), {});
    const fakeDocker = createFakeDocker();
    const control = createControl(dir, fake, { docker: fakeDocker.docker });
    await control.setEnabled(fake.paseo, "ws-a", true);
    const before = fakeDocker.state.containers.get(containerName("ws-a"));
    fakeDocker.state.images.add("alpine");
    fakeDocker.state.missingTools = ["bash"];
    const status = await control.updateWorkspaceConfig(fake.paseo, "ws-a", {
      overrides: { image: "alpine" },
    });
    assert.match(status.pendingReason ?? "", /has no bash/);
    assert.equal(fakeDocker.state.containers.get(containerName("ws-a")), before);
    assert.equal(before?.running, true);
    control.dispose();
  });
});

test("a container that is already without bash can be changed and turned off", async () => {
  await withTempDir(async (dir) => {
    const fake = new FakePaseo();
    fake.addWorkspace("ws-a", await setupWorkspace(dir, "ws-a"), {});
    const fakeDocker = createFakeDocker();
    const control = createControl(dir, fake, { docker: fakeDocker.docker });
    await control.setEnabled(fake.paseo, "ws-a", true);
    fakeDocker.state.failProcessList =
      'OCI runtime exec failed: exec: "bash": executable file not found in $PATH';
    const noBash = new DockerCli("/usr/local/bin/docker", async (args, options) => {
      const result = await fakeDocker.docker.run(args, options);
      return args[0] === "exec" && args.includes("bash") && result.exitCode !== 0
        ? { ...result, exitCode: 127 }
        : result;
    });
    const stuck = createControl(dir, fake, { docker: noBash });
    await stuck.setEnabled(fake.paseo, "ws-a", false);
    assert.equal(fakeDocker.state.containers.get(containerName("ws-a"))!.running, false);
    control.dispose();
    stuck.dispose();
  });
});

test("a broken repository file keeps the working container and shows why", async () => {
  await withTempDir(async (dir) => {
    const fake = new FakePaseo();
    const cwd = await setupWorkspace(dir, "ws-a");
    fake.addWorkspace("ws-a", cwd, {});
    const fakeDocker = createFakeDocker();
    const control = createControl(dir, fake, { docker: fakeDocker.docker });
    await control.setEnabled(fake.paseo, "ws-a", true);
    const container = fakeDocker.state.containers.get(containerName("ws-a"))!;
    await mkdir(join(cwd, ".paseo"));
    for (const [content, reason] of [
      ["{ broken", /Invalid .*container\.json/],
      ['{ "dockerfile": "Gone" }', /Gone does not exist/],
    ] as const) {
      await writeFile(join(cwd, ".paseo", "container.json"), content);
      container.running = false;
      await control.ensureWithLog({ id: "ws-a", cwd }, undefined, fake.paseo);
      assert.equal(fakeDocker.state.containers.get(containerName("ws-a")), container);
      assert.equal(container.running, true);
      assert.match((await control.status(fake.paseo, "ws-a")).pendingReason ?? "", reason);
    }
    fakeDocker.state.containers.clear();
    await assert.rejects(
      control.ensureWithLog({ id: "ws-a", cwd }, undefined, fake.paseo),
      /Gone does not exist/,
    );
    control.dispose();
  });
});

test("turning off moves an agent in error and stops the container, leaving a running one", async () => {
  await withTempDir(async (dir) => {
    const fake = new FakePaseo();
    fake.addWorkspace("ws-a", await setupWorkspace(dir, "ws-a"), {});
    const fakeDocker = createFakeDocker();
    const control = createControl(dir, fake, { docker: fakeDocker.docker });
    await control.setEnabled(fake.paseo, "ws-a", true);
    const metadata = { "container-workspaces.agent-side": "container" };
    fake.addAgent({ id: "failed", workspaceId: "ws-a", status: "error", metadata });
    fake.addAgent({ id: "busy", workspaceId: "ws-a", status: "running", metadata });
    await control.setEnabled(fake.paseo, "ws-a", false);
    assert.deepEqual(fake.reloads, ["failed"]);
    const container = fakeDocker.state.containers.get(containerName("ws-a"))!;
    assert.equal(container.running, true);
    fake.agents.delete("busy");
    await waitFor(() => !container.running, 2000);
    control.dispose();
  });
});

test("a terminal ticket used after the container was turned off is refused", async () => {
  await withTempDir(async (dir) => {
    const fake = new FakePaseo();
    const cwd = await setupWorkspace(dir, "ws-a");
    fake.addWorkspace("ws-a", cwd, {});
    const fakeDocker = createFakeDocker();
    const control = createControl(dir, fake, { docker: fakeDocker.docker });
    await control.setEnabled(fake.paseo, "ws-a", true);
    const { marker } = await control.prepareTerminal(fake.paseo, "ws-a");
    await control.setEnabled(fake.paseo, "ws-a", false);
    const container = fakeDocker.state.containers.get(containerName("ws-a"))!;
    await assert.rejects(
      control.handleContainerTerminalRequest(fake.paseo, {
        workspaceId: "ws-a",
        cwd,
        command: CONTAINER_TERMINAL_COMMAND,
        args: [marker!],
        env: {},
      }),
      { message: CONTAINER_OFF_TERMINAL_MESSAGE },
    );
    // The unused ticket was all that kept it running.
    await waitFor(() => !container.running, 2000);
    control.dispose();
  });
});

const CODEX_SERVER = { pid: 40, args: "/opt/codex/codex exec-server --listen ws://0.0.0.0:48765" };

function codexAgent(id: string, workspaceId: string, targetId: string): FakeAgent {
  return {
    id,
    workspaceId,
    provider: "codex",
    status: "idle",
    metadata: {
      "container-workspaces.agent-side": "container",
      "container-workspaces.agent-target": targetId,
    },
  };
}

test("an image change waits for the end of a Codex turn, also one that is only starting", async () => {
  await withTempDir(async (dir) => {
    const fake = new FakePaseo();
    const metadata = { "container-workspaces.enabled": true };
    const cwd = await setupWorkspace(dir, "ws-a", metadata);
    fake.addWorkspace("ws-a", cwd, metadata);
    // Paseo still lists it as idle when the turn hook runs.
    fake.addAgent(codexAgent("codex-1", "ws-a", "ws-a"));
    const fakeDocker = createFakeDocker();
    fakeDocker.state.images.add("image-a");
    fakeDocker.state.images.add("image-b");
    let image = "image-a";
    const getSettings = async () => ({ ...settings, image });
    const manager = new ContainerManager({
      downloads: allowAllDownloads,
      host: { uid: 501, gid: 20, username: "tester", homeDir: join(dir, "home") },
      paseoHome: join(dir, "paseo"),
      log: () => {},
    });
    const control = createControl(dir, fake, {
      manager,
      docker: fakeDocker.docker,
      getSettings,
      removalRetryMs: 10,
    });
    const { handlers } = registerTestHooks(dir, fake, manager, fakeDocker.docker, control);
    const agent = { id: "codex-1", workspaceId: "ws-a", cwd };
    const hook = (name: string) => handlers.get(name)!({ agent }, { paseo: fake.paseo });
    const current = () => fakeDocker.state.containers.get(containerName("ws-a"));
    await control.setEnabled(fake.paseo, "ws-a", true);
    fakeDocker.state.processes.push(CODEX_SERVER);
    image = "image-b";

    await hook("agent.turn.before");
    await waitFor(() => manager.pendingReason?.("ws-a") === CODEX_TURN_REASON);
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 60));
    assert.equal(current()?.image, "image-a");

    await hook("agent.turn.after");
    await waitFor(() => current()?.image === "image-b", 1500);
    await waitFor(() => fake.reloads.includes("codex-1"), 1500);
    control.dispose();
  });
});

test("the shared container waits for a Codex turn in another workspace and for an unreadable agent list", async () => {
  await withTempDir(async (dir) => {
    const fake = new FakePaseo();
    const metadata = {
      "container-workspaces.enabled": true,
      "container-workspaces.container": { mode: "shared" },
    };
    const main = await setupWorkspace(dir, "main", metadata);
    fake.addWorkspace("ws-a", main, metadata);
    fake.addWorkspace("ws-b", main, metadata);
    fake.addAgent({ ...codexAgent("codex-b", "ws-b", "shared"), status: "running" });
    const fakeDocker = createFakeDocker();
    fakeDocker.state.images.add("image-a");
    fakeDocker.state.images.add("image-b");
    let image = "image-a";
    const shared = { ...settings, defaultMode: "shared" as const, shared: { folders: [main] } };
    const control = createControl(dir, fake, {
      docker: fakeDocker.docker,
      getSettings: async () => ({ ...shared, shared: { folders: [main], image } }),
      removalRetryMs: 10_000,
    });
    const current = () => fakeDocker.state.containers.get(sharedNameFor(dir));
    const launch = () =>
      control.ensureWithLog(
        { id: "ws-a", cwd: main, metadata },
        undefined,
        fake.paseo,
      );
    await launch();
    fakeDocker.state.processes.push(CODEX_SERVER);
    image = "image-b";

    assert.equal((await launch()).pendingReason, CODEX_TURN_REASON);
    assert.equal(current()?.image, "image-a");

    fake.agents.get("codex-b")!.status = "idle";
    const list = fake.paseo.agents!.list;
    fake.paseo.agents!.list = async () => {
      throw new Error("agent list failed");
    };
    assert.equal((await launch()).pending, true);
    assert.equal(current()?.image, "image-a");

    fake.paseo.agents!.list = list;
    await launch();
    assert.equal(current()?.image, "image-b");
    control.dispose();
  });
});

test("a container without a Codex server is replaced without asking about Codex turns", async () => {
  await withTempDir(async (dir) => {
    const fakeDocker = createFakeDocker();
    fakeDocker.state.images.add("image-a");
    fakeDocker.state.images.add("image-b");
    const manager = new ContainerManager({
      downloads: allowAllDownloads,
      host: { uid: 501, gid: 20, username: "tester", homeDir: join(dir, "home") },
      paseoHome: join(dir, "paseo"),
      log: () => {},
    });
    const cwd = await setupWorkspace(dir, "ws-a");
    let asked = 0;
    const run = (image: string) =>
      manager.ensure(
        { id: "ws-a", cwd },
        {
          docker: fakeDocker.docker,
          settings: { ...settings, image },
          codexTurnRunning: async () => {
            asked += 1;
            return true;
          },
        },
      );
    await run("image-a");
    assert.equal((await run("image-b")).recreated, true);
    assert.equal(asked, 0);
  });
});

test("a restart of the shared container reopens the idle Codex agents of all its workspaces", async () => {
  await withTempDir(async (dir) => {
    const fake = new FakePaseo();
    const metadata = {
      "container-workspaces.enabled": true,
      "container-workspaces.container": { mode: "shared" },
    };
    const main = await setupWorkspace(dir, "main", metadata);
    for (const id of ["ws-a", "ws-b"]) {
      fake.addWorkspace(id, main, metadata);
      fake.addAgent(codexAgent(`codex-${id}`, id, "shared"));
    }
    const fakeDocker = createFakeDocker();
    const control = createControl(dir, fake, {
      docker: fakeDocker.docker,
      getSettings: async () => ({
        ...settings,
        defaultMode: "shared" as const,
        shared: { folders: [main] },
      }),
    });
    const launch = () =>
      control.ensureWithLog({ id: "ws-a", cwd: main, metadata }, undefined, fake.paseo);
    await launch();
    fake.reloads.length = 0;
    // Docker restarted.
    fakeDocker.state.containers.get(sharedNameFor(dir))!.running = false;
    await launch();
    await waitFor(() => fake.reloads.length === 2);
    assert.deepEqual([...fake.reloads].sort(), ["codex-ws-a", "codex-ws-b"]);
    control.dispose();
  });
});

test("teardown of a switched-off workspace stays on the host right after a restart with Docker down", async () => {
  for (const order of ["notice first", "teardown first"]) {
    await withTempDir(async (dir) => {
      const fake = new FakePaseo();
      const cwd = await setupWorkspace(dir, "ws-a");
      const down = new DockerCli("/usr/local/bin/docker", async () => ({
        stdout: "",
        stderr: "Cannot connect to the Docker daemon",
        exitCode: 1,
      }));
      // A restarted plugin remembers nothing, and Paseo no longer reports the workspace.
      const manager = new ContainerManager({
        downloads: allowAllDownloads,
        host: { uid: 501, gid: 20, username: "tester", homeDir: join(dir, "home") },
        paseoHome: join(dir, "paseo"),
        log: () => {},
      });
      const control = createControl(dir, fake, { manager, docker: down });
      const { handlers } = registerTestHooks(dir, fake, manager, down, control);
      const call = (name: string, payload: unknown) =>
        handlers.get(name)!(payload, { paseo: fake.paseo });
      const archive = () =>
        call("workspace.archive.after", {
          workspace: { id: "ws-a", cwd, untrusted: false, metadata: {}, archivedAt: "now" },
        });
      const teardown = () =>
        call("command.run.before", {
          request: { workspaceId: "ws-a", cwd, purpose: "teardown", env: {} },
        });
      const first = order === "notice first" ? archive() : null;
      const answer = teardown();
      const second = first ?? archive();
      assert.equal(await answer, undefined, order);
      await second;
      control.dispose();
    });
  }
});
