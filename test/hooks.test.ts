import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { containerName, type ContainerWorkspace } from "../server/container";
import { DockerCli } from "../server/docker";
import {
  collectEnvNames,
  CREATE_WORKSPACE_DEFAULT_NOTE,
  CREATE_WORKSPACE_NOTE,
  registerHooks,
  resolveHarness,
  SYSTEM_PROMPT_NOTE,
  type ContainerOperations,
  type HookPaseo,
  type HooksDeps,
} from "../server/hooks";
import type { ContainerSettingsValues } from "../shared/settings";
import { ProjectImageStore } from "../server/project-images";
import { CodexExecServer } from "../server/codex";
import { ContainerFolderStore } from "../server/container-folders";

const settings: ContainerSettingsValues = {
  image: "example/image:1",
  memory: "1g",
  cpus: 2,
  dockerPath: "/usr/local/bin/docker",
  enabledByDefault: false,
  defaultMode: "own",
  turnOffBehavior: "stop" as const,
  pidsLimit: 512,
  shared: { folders: [] },
};

const docker = new DockerCli("/usr/local/bin/docker", async () => ({
  stdout: "",
  stderr: "",
  exitCode: 0,
}));

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "paseo-cw-hooks-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function storeAt(dir: string, log?: (message: string) => void): ProjectImageStore {
  return new ProjectImageStore({ filePath: join(dir, "project-images.json"), log });
}

async function waitFor(check: () => boolean, timeoutMs = 500): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 5));
  }
  assert.fail("timed out waiting for condition");
}

class StubManager implements ContainerOperations {
  ensureCalls: ContainerWorkspace[] = [];
  removeCalls: string[] = [];
  cleanupCalls = 0;
  managed = new Set<string>();
  cleanupLookup: ((id: string) => Promise<{ status: "active" | "archived" | "missing" }>) | null = null;

  async ensure(workspace: ContainerWorkspace) {
    this.ensureCalls.push(workspace);
    return {
      containerName: containerName(workspace.id),
      volumeName: "v",
      created: true,
      recreated: false,
      started: false,
      missingTools: [],
    };
  }

  async remove(workspaceId: string) {
    this.removeCalls.push(workspaceId);
    return {};
  }

  async cleanupOrphans(lookup: (id: string) => Promise<{ status: "active" | "archived" | "missing" }>) {
    this.cleanupCalls += 1;
    this.cleanupLookup = lookup;
    return {};
  }

  async hasManagedContainer(workspaceId: string) {
    return this.managed.has(workspaceId);
  }
}

function createFakePaseo(options: { providers?: Record<string, unknown> } = {}) {
  const listOptions: Array<{
    includeBackground?: boolean;
    filter?: { query?: string; includeInternal?: boolean; includeBackground?: boolean };
  }> = [];
  const metadataWrites: Array<{ id: string; patch: Record<string, unknown> }> = [];
  const workspaces = new Map<
    string,
    {
      metadata?: Record<string, unknown>;
      workspaceDirectory?: string;
      archivedAt?: string | null;
      archivingAt?: string | null;
      internal?: boolean;
      background?: boolean;
    }
  >();
  const paseo: HookPaseo = {
    config: {
      async get() {
        return { requestId: "r", config: { providers: options.providers ?? {} } };
      },
    },
    workspaces: {
      async list(listOptionsInput) {
        listOptions.push(listOptionsInput ?? {});
        return {
          entries: [...workspaces.entries()].map(([id, workspace]) => ({
            id,
            workspaceDirectory: workspace.workspaceDirectory,
            metadata: workspace.metadata,
            archivedAt: workspace.archivedAt,
            archivingAt: workspace.archivingAt,
          })),
          pageInfo: { hasMore: false, nextCursor: null },
        };
      },
      ref(workspaceId: string) {
        return {
          async refresh() {
            const workspace = workspaces.get(workspaceId);
            if (!workspace) return null;
            return {
              metadata: workspace.metadata ?? {},
              workspaceDirectory: workspace.workspaceDirectory ?? null,
              archivedAt: workspace.archivedAt,
              archivingAt: workspace.archivingAt,
            };
          },
          async setMetadata(patch: Record<string, unknown>) {
            metadataWrites.push({ id: workspaceId, patch });
            const workspace = workspaces.get(workspaceId);
            if (workspace) workspace.metadata = { ...(workspace.metadata ?? {}), ...patch };
          },
        };
      },
    },
  };
  return { paseo, workspaces, listOptions, metadataWrites };
}

function setup(depsOptions: Partial<HooksDeps> = {}) {
  const handlers = new Map<string, (...args: unknown[]) => Promise<unknown>>();
  const server = {
    addHook(name: string, handler: (...args: unknown[]) => Promise<unknown>) {
      handlers.set(name, handler);
      return () => {
        handlers.delete(name);
      };
    },
  } as unknown as PluginServerContext;
  const manager = new StubManager();
  const messages: string[] = [];
  const deps: HooksDeps = {
    manager,
    scripts: { bash: "/data/bin/bash", terminal: "/data/bin/terminal", command: "/data/bin/command" },
    getSettings: async () => settings,
    getDocker: () => docker,
    failureDir: "/nonexistent/paseo-cw-failures",
    log: (message) => messages.push(message),
    worktreeArchivePollMs: 5,
    worktreeArchiveTimeoutMs: 200,
    ...depsOptions,
  };
  const unregister = registerHooks(server, deps);
  const call = (name: string, payload: unknown, paseo: unknown) => {
    const handler = handlers.get(name);
    assert.ok(handler, `missing hook ${name}`);
    return handler(payload, { paseo, signal: new AbortController().signal });
  };
  return { handlers, manager, messages, deps, call, unregister };
}

test("disabled workspaces are untouched by all hooks", async () => {
  await withTempDir(async (dir) => {
    const { call, manager } = setup();
    for (const name of [
      "workspace.create.after",
      "workspace.archive.after",
      "agent.open.before",
      "terminal.create.before",
      "command.run.before",
    ]) {
      manager.cleanupCalls = 0;
    }
    const { paseo, workspaces } = createFakePaseo();
    const cwd = join(dir, "workspace");
    await mkdir(cwd);
    workspaces.set("ws-off", { metadata: {}, workspaceDirectory: cwd });

    assert.equal(
      await call("workspace.create.after", {
        workspace: { id: "ws-off", cwd, untrusted: false, metadata: {}, archivedAt: null },
      }, paseo),
      undefined,
    );
    assert.equal(
      await call("workspace.archive.after", {
        workspace: { id: "ws-off", cwd, untrusted: false, metadata: {}, archivedAt: null },
      }, paseo),
      undefined,
    );
    // An agent is only told that it can create a workspace with a container.
    const request = {
      workspaceId: "ws-off",
      provider: "claude",
      cwd,
      purpose: "interactive",
      env: {},
      capabilities: { appendSystemPrompt: true },
    };
    assert.deepEqual(await call("agent.open.before", { request }, paseo), {
      ...request,
      appendSystemPrompt: [CREATE_WORKSPACE_NOTE],
    });
    assert.equal(
      await call("terminal.create.before", {
        request: { workspaceId: "ws-off", cwd, env: {} },
      }, paseo),
      undefined,
    );
    assert.equal(
      await call("command.run.before", {
        request: { workspaceId: "ws-off", cwd, purpose: "setup", env: { PASEO_BRANCH_NAME: "x" } },
      }, paseo),
      undefined,
    );
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 10));
    assert.equal(manager.ensureCalls.length, 0);
    assert.equal(manager.removeCalls.length, 0);
  });
});

test("agent.turn.before prepares the container in the background only for an enabled workspace", async () => {
  await withTempDir(async (dir) => {
    const { call, manager } = setup();
    const { paseo, workspaces } = createFakePaseo();
    const cwd = join(dir, "workspace");
    await mkdir(cwd);
    workspaces.set("ws-on", {
      metadata: { "container-workspaces.enabled": true },
      workspaceDirectory: cwd,
    });
    workspaces.set("ws-off", {
      metadata: { "container-workspaces.enabled": false },
      workspaceDirectory: cwd,
    });
    await call(
      "agent.turn.before",
      { agent: { id: "a-on", workspaceId: "ws-on", cwd } },
      paseo,
    );
    await waitFor(() => manager.ensureCalls.length === 1);
    assert.equal(manager.ensureCalls[0].id, "ws-on");
    await call(
      "agent.turn.before",
      { agent: { id: "a-off", workspaceId: "ws-off", cwd } },
      paseo,
    );
    await call(
      "agent.turn.before",
      { agent: { id: "a-none", workspaceId: null, cwd } },
      paseo,
    );
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 20));
    assert.equal(manager.ensureCalls.length, 1);
  });
});

test("workspace.create.after starts ensure and records untrusted metadata", async () => {
  await withTempDir(async (dir) => {
    const { call, manager } = setup();
    const { paseo, metadataWrites } = createFakePaseo();
    const cwd = join(dir, "workspace");
    await mkdir(cwd);
    await call("workspace.create.after", {
      workspace: {
        id: "ws-on",
        cwd,
        untrusted: true,
        metadata: { "container-workspaces.enabled": true },
        archivedAt: null,
      },
    }, paseo);
    await waitFor(() => manager.ensureCalls.length === 1);
    assert.deepEqual(manager.ensureCalls[0], { id: "ws-on", cwd, untrusted: true });
    assert.deepEqual(metadataWrites, [
      {
        id: "ws-on",
        patch: { "container-workspaces.container": { mode: "own" } },
      },
      { id: "ws-on", patch: { "container-workspaces.untrusted": true } },
    ]);
  });
});

test("workspace.create.after records the default mode explicitly for a new enabled workspace", async () => {
  await withTempDir(async (dir) => {
    const { call } = setup({
      getSettings: async () => ({ ...settings, defaultMode: "shared" }),
    });
    const { paseo, metadataWrites } = createFakePaseo();
    const cwd = join(dir, "workspace");
    await mkdir(cwd);
    await call("workspace.create.after", {
      workspace: {
        id: "ws-new",
        projectId: "p1",
        cwd,
        untrusted: false,
        metadata: { "container-workspaces.enabled": true },
        archivedAt: null,
      },
    }, paseo);
    assert.deepEqual(metadataWrites, [
      { id: "ws-new", patch: { "container-workspaces.container": { mode: "shared" } } },
    ]);
  });
});

test("agent.open.before sets the Claude shell and system prompt note", async () => {
  await withTempDir(async (dir) => {
    const { call, manager } = setup();
    const { paseo, workspaces } = createFakePaseo();
    const cwd = join(dir, "workspace");
    await mkdir(cwd);
    workspaces.set("ws-1", {
      metadata: { "container-workspaces.enabled": true },
      workspaceDirectory: cwd,
    });
    const request = {
      workspaceId: "ws-1",
      provider: "claude",
      cwd,
      purpose: "interactive",
      env: {
        ANTHROPIC_API_KEY: "secret",
        FOO: "bar",
        PASEO_AGENT_ID: "agent-1",
      },
      appendSystemPrompt: ["existing"],
      capabilities: { appendSystemPrompt: true },
    };
    const result = (await call("agent.open.before", { request }, paseo)) as {
      env: Record<string, string>;
      appendSystemPrompt?: string[];
    };
    assert.equal(result.env.FOO, "bar");
    assert.equal(result.env.ANTHROPIC_API_KEY, "secret");
    assert.equal(result.env.CLAUDE_CODE_SHELL, "/data/bin/bash");
    assert.equal(result.env.PASEO_CW_DOCKER, "/usr/local/bin/docker");
    assert.equal(result.env.PASEO_CW_CONTAINER, containerName("ws-1"));
    assert.equal(result.env.PASEO_CW_HARNESS, "claude");
    const names = result.env.PASEO_CW_ENV_NAMES.split("\n");
    assert.deepEqual(names, [
      "PASEO_AGENT_ID",
      "PASEO_AGENT_CWD",
      "PASEO_WORKSPACE_ID",
      "CLAUDECODE",
    ]);
    assert.deepEqual(result.appendSystemPrompt, ["existing", SYSTEM_PROMPT_NOTE, CREATE_WORKSPACE_NOTE]);
    await waitFor(() => manager.ensureCalls.length === 1);
  });
});

test("agent.open.before skips history opens and respects missing prompt capability", async () => {
  await withTempDir(async (dir) => {
    const { call, manager } = setup();
    const { paseo, workspaces } = createFakePaseo();
    const cwd = join(dir, "workspace");
    await mkdir(cwd);
    workspaces.set("ws-1", {
      metadata: { "container-workspaces.enabled": true },
      workspaceDirectory: cwd,
    });
    const history = await call("agent.open.before", {
      request: {
        workspaceId: "ws-1",
        provider: "claude",
        cwd,
        purpose: "history",
        env: {},
        capabilities: { appendSystemPrompt: false },
      },
    }, paseo);
    assert.equal(history, undefined);
    assert.equal(manager.ensureCalls.length, 0);

    const result = (await call("agent.open.before", {
      request: {
        workspaceId: "ws-1",
        provider: "claude",
        cwd,
        purpose: "interactive",
        env: {},
        capabilities: { appendSystemPrompt: false },
      },
    }, paseo)) as { appendSystemPrompt?: string[]; env: Record<string, string> };
    assert.equal(result.appendSystemPrompt, undefined);
    assert.equal(result.env.CLAUDE_CODE_SHELL, "/data/bin/bash");
  });
});

test("resolveHarness follows extends chains and rejects unsupported providers", () => {
  assert.equal(resolveHarness("claude", {}), "claude");
  assert.equal(resolveHarness("opencode", {}), "opencode");
  assert.equal(resolveHarness("codex", {}), "codex");
  assert.equal(
    resolveHarness("my-claude", {
      "my-claude": { extends: "claude" },
    }),
    "claude",
  );
  assert.equal(
    resolveHarness("profile-2", {
      "profile-2": { extends: "profile-1" },
      "profile-1": { extends: "opencode" },
    }),
    "opencode",
  );
  assert.throws(() => resolveHarness("copilot", {}), /does not support provider "copilot"/);
  assert.throws(
    () =>
      resolveHarness("loop-a", {
        "loop-a": { extends: "loop-b" },
        "loop-b": { extends: "loop-a" },
      }),
    /circular/,
  );
});

test("agent.open.before resolves custom providers through provider configuration", async () => {
  await withTempDir(async (dir) => {
    const { call } = setup();
    const { paseo, workspaces } = createFakePaseo({
      providers: { "my-claude": { extends: "claude" }, copilot: {} },
    });
    const cwd = join(dir, "workspace");
    await mkdir(cwd);
    workspaces.set("ws-1", {
      metadata: { "container-workspaces.enabled": true },
      workspaceDirectory: cwd,
    });
    const custom = (await call("agent.open.before", {
      request: {
        workspaceId: "ws-1",
        provider: "my-claude",
        cwd,
        purpose: "interactive",
        env: {},
        capabilities: { appendSystemPrompt: true },
      },
    }, paseo)) as { env: Record<string, string> };
    assert.equal(custom.env.CLAUDE_CODE_SHELL, "/data/bin/bash");

    await assert.rejects(
      call("agent.open.before", {
        request: {
          workspaceId: "ws-1",
          provider: "copilot",
          cwd,
          purpose: "interactive",
          env: {},
          capabilities: { appendSystemPrompt: true },
        },
      }, paseo),
      /does not support provider "copilot"/,
    );
  });
});

test("agent.open.before starts Codex through the exec-server URL", async () => {
  await withTempDir(async (dir) => {
    const prepared: unknown[] = [];
    const { call, manager, deps } = setup({
      codex: {
        async prepare(input) {
          prepared.push(input);
          await input.ensureContainer();
          return { url: "ws://127.0.0.1:55001" };
        },
      },
    });
    const { paseo, workspaces } = createFakePaseo();
    const cwd = join(dir, "workspace");
    await mkdir(cwd);
    workspaces.set("ws-1", {
      metadata: { "container-workspaces.enabled": true },
      workspaceDirectory: cwd,
    });
    const result = (await call("agent.open.before", {
      request: {
        workspaceId: "ws-1",
        provider: "codex",
        cwd,
        purpose: "interactive",
        env: { FOO: "bar" },
        capabilities: { appendSystemPrompt: true },
      },
    }, paseo)) as { env: Record<string, string>; appendSystemPrompt?: string[] };
    assert.equal(result.env.FOO, "bar");
    assert.equal(result.env.CODEX_EXEC_SERVER_URL, "ws://127.0.0.1:55001");
    assert.deepEqual(result.appendSystemPrompt, [SYSTEM_PROMPT_NOTE, CREATE_WORKSPACE_NOTE]);
    assert.equal(prepared.length, 1);
    await waitFor(() => manager.ensureCalls.length === 1);
    assert.ok(deps.codex);
  });
});

test("agent.open.before merges OpenCode configuration", async () => {
  await withTempDir(async (dir) => {
    const { call } = setup();
    const { paseo, workspaces } = createFakePaseo();
    const cwd = join(dir, "workspace");
    await mkdir(cwd);
    workspaces.set("ws-1", {
      metadata: { "container-workspaces.enabled": true },
      workspaceDirectory: cwd,
    });
    const result = (await call("agent.open.before", {
      request: {
        workspaceId: "ws-1",
        provider: "opencode",
        cwd,
        purpose: "interactive",
        env: { OPENCODE_CONFIG_CONTENT: JSON.stringify({ model: "x", shell: "/old" }) },
        capabilities: { appendSystemPrompt: true },
      },
    }, paseo)) as { env: Record<string, string> };
    assert.deepEqual(JSON.parse(result.env.OPENCODE_CONFIG_CONTENT), {
      model: "x",
      shell: "/data/bin/bash",
    });

    await assert.rejects(
      call("agent.open.before", {
        request: {
          workspaceId: "ws-1",
          provider: "opencode",
          cwd,
          purpose: "interactive",
          env: { OPENCODE_CONFIG_CONTENT: "{" },
          capabilities: { appendSystemPrompt: true },
        },
      }, paseo),
      /not valid JSON/,
    );
  });
});

test("terminal.create.before wraps with real cwd and requested environment names", async () => {
  await withTempDir(async (dir) => {
    const { call, manager } = setup();
    const { paseo, workspaces } = createFakePaseo();
    const cwd = join(dir, "workspace");
    const link = join(dir, "link");
    await mkdir(cwd);
    await symlink(cwd, link);
    workspaces.set("ws-1", {
      metadata: { "container-workspaces.enabled": true },
      workspaceDirectory: cwd,
    });
    const result = (await call("terminal.create.before", {
      request: {
        workspaceId: "ws-1",
        cwd: link,
        env: { CUSTOM: "1", PASEO_AGENT_ID: "agent", PASEO_CW_INTERNAL: "hidden" },
      },
    }, paseo)) as { wrap: string[]; env: Record<string, string> };
    assert.deepEqual(result.wrap, [
      "/data/bin/terminal",
      "/usr/local/bin/docker",
      containerName("ws-1"),
      "ws-1",
      await realpath(cwd),
      "2",
      "CUSTOM",
      "PASEO_AGENT_ID",
    ]);
    assert.equal(result.env.PASEO_CW_TERMINAL_TITLE, "workspace");
    await waitFor(() => manager.ensureCalls.length === 1);
    assert.deepEqual(manager.ensureCalls[0], { id: "ws-1", cwd, untrusted: false });
  });
});

test("a terminal the user opens stays on the host, agent and script terminals do not", async () => {
  await withTempDir(async (dir) => {
    const { call, manager } = setup();
    const { paseo, workspaces } = createFakePaseo();
    const cwd = join(dir, "workspace");
    await mkdir(cwd);
    workspaces.set("ws-1", {
      metadata: { "container-workspaces.enabled": true },
      workspaceDirectory: cwd,
    });
    const open = (source: string) =>
      call("terminal.create.before", {
        request: { workspaceId: "ws-1", cwd, source, env: {} },
      }, paseo) as Promise<{ wrap: string[] } | undefined>;
    assert.equal(await open("client"), undefined);
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 10));
    assert.equal(manager.ensureCalls.length, 0);
    for (const source of ["agent", "script", "worktree"]) {
      assert.equal((await open(source))?.wrap[0], "/data/bin/terminal", source);
    }
  });
});

test("command.run.before wraps setup commands and rejects unknown purposes", async () => {
  await withTempDir(async (dir) => {
    const { call } = setup();
    const { paseo, workspaces } = createFakePaseo();
    const cwd = join(dir, "workspace");
    await mkdir(cwd);
    workspaces.set("ws-1", {
      metadata: { "container-workspaces.enabled": true },
      workspaceDirectory: cwd,
    });
    const result = (await call("command.run.before", {
      request: {
        workspaceId: "ws-1",
        cwd,
        purpose: "setup",
        env: { PASEO_BRANCH_NAME: "main", OTHER: "x" },
      },
    }, paseo)) as { wrap: string[] };
    assert.deepEqual(result.wrap, [
      "/data/bin/command",
      "/usr/local/bin/docker",
      containerName("ws-1"),
      "ws-1",
      await realpath(cwd),
      "2",
      "OTHER",
      "PASEO_BRANCH_NAME",
    ]);

    await assert.rejects(
      call("command.run.before", {
        request: { workspaceId: "ws-1", cwd, purpose: "something-new", env: {} },
      }, paseo),
      /does not support command purpose "something-new"/,
    );
  });
});

test("a port script runs on the host, also when its folder cannot be placed", async () => {
  await withTempDir(async (dir) => {
    const { call } = setup();
    const { paseo, workspaces } = createFakePaseo();
    workspaces.set("ws-1", { metadata: enabledMetadata, workspaceDirectory: dir });
    const port = (workspaceId: string | null) =>
      call("command.run.before", {
        request: { workspaceId, cwd: dir, purpose: "port", command: "./port.sh", env: {} },
      }, paseo);
    assert.equal(await port("ws-1"), undefined);
    paseo.workspaces.list = async () => {
      throw new Error("list failed");
    };
    assert.equal(await port(null), undefined);
  });
});

test("teardown still works after archive.after and does not remove the container under it", async () => {
  await withTempDir(async (dir) => {
    const { call, manager } = setup();
    const { paseo, workspaces } = createFakePaseo();
    const cwd = join(dir, "worktree");
    await mkdir(cwd);
    await writeFile(join(cwd, ".git"), "gitdir: /repo/.git/worktrees/x\n");
    workspaces.set("ws-1", {
      metadata: { "container-workspaces.enabled": true },
      workspaceDirectory: cwd,
    });
    const meta = { "container-workspaces.enabled": true };
    await call("workspace.archive.after", {
      workspace: { id: "ws-1", cwd, untrusted: false, metadata: meta, archivedAt: "now" },
    }, paseo);
    workspaces.delete("ws-1");

    await new Promise((resolvePromise) => setTimeout(resolvePromise, 30));
    assert.deepEqual(manager.removeCalls, []);

    const teardown = (await call("command.run.before", {
      request: {
        workspaceId: "ws-1",
        cwd,
        purpose: "teardown",
        env: {},
      },
    }, paseo)) as { wrap: string[] } | undefined;
    assert.ok(teardown);
    assert.equal(teardown.wrap[0], "/data/bin/command");
    assert.deepEqual(manager.removeCalls, []);

    await rm(cwd, { recursive: true, force: true });
    await waitFor(() => manager.removeCalls.includes("ws-1"));
  });
});

test("teardown wraps when the archived workspace record is not readable but our container exists", async () => {
  await withTempDir(async (dir) => {
    const { call, manager } = setup();
    const { paseo } = createFakePaseo();
    const cwd = join(dir, "workspace");
    await mkdir(cwd);
    manager.managed.add("ws-archived");
    const result = (await call("command.run.before", {
      request: {
        workspaceId: "ws-archived",
        cwd,
        purpose: "teardown",
        env: {},
      },
    }, paseo)) as { wrap: string[] } | undefined;
    assert.ok(result);
    assert.equal(result.wrap[2], containerName("ws-archived"));
  });
});

test("archive.after removes non-worktree containers immediately", async () => {
  await withTempDir(async (dir) => {
    const { call, manager } = setup();
    const { paseo } = createFakePaseo();
    const cwd = join(dir, "workspace");
    await mkdir(cwd);
    await call("workspace.archive.after", {
      workspace: {
        id: "ws-1",
        cwd,
        untrusted: false,
        metadata: { "container-workspaces.enabled": true },
        archivedAt: "now",
      },
    }, paseo);
    assert.deepEqual(manager.removeCalls, ["ws-1"]);
  });
});

test("orphan cleanup runs once on the first safe hook and looks up workspaces with visibility filters", async () => {
  await withTempDir(async (dir) => {
    const { call, manager } = setup();
    const { paseo, workspaces, listOptions } = createFakePaseo();
    const cwd = join(dir, "workspace");
    await mkdir(cwd);
    workspaces.set("ws-1", { metadata: {}, workspaceDirectory: cwd, internal: true, background: true });
    workspaces.set("ws-arch", {
      metadata: {},
      workspaceDirectory: cwd,
      archivingAt: "2026-01-01T00:00:00.000Z",
    });
    await call("terminal.create.before", {
      request: { workspaceId: "ws-1", cwd, env: {} },
    }, paseo);
    await call("agent.open.before", {
      request: {
        workspaceId: "ws-1",
        provider: "claude",
        cwd,
        purpose: "interactive",
        env: {},
        capabilities: { appendSystemPrompt: true },
      },
    }, paseo);
    await waitFor(() => manager.cleanupCalls === 1);
    assert.equal(manager.cleanupCalls, 1);
    assert.deepEqual(await manager.cleanupLookup!("ws-1"), { status: "active" });
    assert.equal(listOptions[0].includeBackground, true);
    assert.equal(listOptions[0].filter?.includeInternal, true);
    assert.equal(listOptions[0].filter?.includeBackground, true);
    // Read once, in full: no search by id.
    assert.equal(listOptions[0].filter?.query, undefined);
    assert.deepEqual(await manager.cleanupLookup!("ws-arch"), { status: "archived" });
    assert.deepEqual(await manager.cleanupLookup!("ws-missing"), { status: "missing" });
  });
});

function cleanupWorld(dir: string, extra: Partial<HooksDeps> = {}) {
  const world = setup({ removalRetryMs: 40, removalRetryMaxMs: 40, ...extra });
  const fake = createFakePaseo();
  const lookups: Record<string, string> = {};
  world.manager.cleanupOrphans = async (lookup) => {
    world.manager.cleanupCalls += 1;
    for (const id of ["ws-live", "ws-gone"]) lookups[id] = (await lookup(id)).status;
    return {};
  };
  const open = () =>
    world.call("agent.open.before", {
      request: { workspaceId: null, cwd: dir, purpose: "history", env: {} },
    }, fake.paseo);
  return { ...world, ...fake, lookups, open };
}

test("an empty workspace list deletes nothing and is read again later", async () => {
  await withTempDir(async (dir) => {
    const world = cleanupWorld(dir);
    await world.open();
    await waitFor(() => world.manager.cleanupCalls === 1);
    await waitFor(() => world.lookups["ws-gone"] !== undefined);
    assert.deepEqual(world.lookups, { "ws-live": "active", "ws-gone": "active" });

    world.workspaces.set("ws-live", { metadata: {}, workspaceDirectory: dir });
    await pause(60);
    await world.open();
    await waitFor(() => world.lookups["ws-gone"] === "missing");
    assert.equal(world.lookups["ws-live"], "active");
    world.unregister();
  });
});

test("a failed orphan cleanup runs again on a later hook, not on every one", async () => {
  await withTempDir(async (dir) => {
    const world = cleanupWorld(dir);
    world.workspaces.set("ws-live", { metadata: {}, workspaceDirectory: dir });
    let attempts = 0;
    world.manager.cleanupOrphans = async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("Docker is not running");
      return {};
    };
    await world.open();
    await waitFor(() => attempts === 1);
    await pause(5);
    await world.open();
    assert.equal(attempts, 1);
    await pause(60);
    await world.open();
    await waitFor(() => attempts === 2);
    await pause(60);
    await world.open();
    await pause(10);
    assert.equal(attempts, 2);
    world.unregister();
  });
});

test("startup cleanup leaves a teardown in progress its container", async () => {
  await withTempDir(async (dir) => {
    const folders = new ContainerFolderStore({ filePath: join(dir, "folders.json") });
    const cwd = join(dir, "worktree");
    await mkdir(cwd);
    await writeFile(join(cwd, ".git"), "gitdir: /repo/.git/worktrees/x\n");
    // Saved by the instance that saw the archive, before the plugin was reloaded.
    await folders.set("ws-gone", { cwd, archivedAt: Date.now() });
    const world = cleanupWorld(dir, { folders, worktreeArchiveTimeoutMs: 5000 });
    world.workspaces.set("ws-live", { metadata: {}, workspaceDirectory: dir });
    await world.open();
    await waitFor(() => world.manager.cleanupCalls === 1);
    await waitFor(() => world.lookups["ws-gone"] !== undefined);
    await pause(30); // Time for a wrong removal to show up.
    assert.equal(world.lookups["ws-gone"], "active");
    assert.deepEqual(world.manager.removeCalls, []);

    await rm(cwd, { recursive: true, force: true });
    await waitFor(() => world.manager.removeCalls.includes("ws-gone"));
    // The folder is forgotten last; the temporary directory must outlive that write.
    const deadline = Date.now() + 500;
    while ((await folders.list())["ws-gone"]) {
      assert.ok(Date.now() < deadline, "ws-gone was not forgotten");
      await pause(5);
    }
    await pause(5);
    world.unregister();
  });
});

test("collectEnvNames filters internal and invalid names", () => {
  assert.deepEqual(
    collectEnvNames({ B: "1", A: "2", PASEO_CW_X: "no", "bad-name": "no", _OK: "yes" }),
    ["A", "B", "_OK"],
  );
});

test("terminal wraps when the workspace lookup misses but our container exists", async () => {
  await withTempDir(async (dir) => {
    const { call, manager } = setup();
    const { paseo } = createFakePaseo();
    const cwd = join(dir, "workspace");
    await mkdir(cwd);
    manager.managed.add("ws-container-only");
    const result = (await call("terminal.create.before", {
      request: { workspaceId: "ws-container-only", cwd, env: {} },
    }, paseo)) as { wrap: string[] } | undefined;
    assert.ok(result);
    assert.equal(result.wrap[2], containerName("ws-container-only"));
  });
});

test("untrusted is read back from workspace metadata after a reload", async () => {
  await withTempDir(async (dir) => {
    const { call, manager } = setup();
    const { paseo, workspaces } = createFakePaseo();
    const cwd = join(dir, "workspace");
    await mkdir(cwd);
    workspaces.set("ws-untrusted", {
      metadata: {
        "container-workspaces.enabled": true,
        "container-workspaces.untrusted": true,
      },
      workspaceDirectory: cwd,
    });
    await call("terminal.create.before", {
      request: { workspaceId: "ws-untrusted", cwd, env: {} },
    }, paseo);
    await waitFor(() => manager.ensureCalls.length === 1);
    assert.equal(manager.ensureCalls[0].untrusted, true);
  });
});

test("hooks pass the per-container failure file to launch scripts", async () => {
  await withTempDir(async (dir) => {
    const failureDir = join(dir, "failures");
    const { call } = setup({ failureDir });
    const { paseo, workspaces } = createFakePaseo();
    const cwd = join(dir, "workspace");
    await mkdir(cwd);
    workspaces.set("ws-1", {
      metadata: { "container-workspaces.enabled": true },
      workspaceDirectory: cwd,
    });
    const expected = join(failureDir, `${containerName("ws-1")}.txt`);
    const terminal = (await call("terminal.create.before", {
      request: { workspaceId: "ws-1", cwd, env: {} },
    }, paseo)) as { env: Record<string, string> };
    assert.equal(terminal.env.PASEO_CW_FAILURE_FILE, expected);
    const command = (await call("command.run.before", {
      request: { workspaceId: "ws-1", cwd, purpose: "setup", env: {} },
    }, paseo)) as { env: Record<string, string> };
    assert.equal(command.env.PASEO_CW_FAILURE_FILE, expected);
    const agent = (await call("agent.open.before", {
      request: {
        workspaceId: "ws-1",
        provider: "claude",
        cwd,
        purpose: "interactive",
        env: {},
        capabilities: { appendSystemPrompt: true },
      },
    }, paseo)) as { env: Record<string, string> };
    assert.equal(agent.env.PASEO_CW_FAILURE_FILE, expected);
  });
});


test("shared hooks fail closed when shared folders are not configured", async () => {
  await withTempDir(async (dir) => {
    const { call } = setup();
    const { paseo, workspaces } = createFakePaseo();
    const cwd = join(dir, "workspace");
    await mkdir(cwd);
    workspaces.set("ws-1", {
      metadata: {
        "container-workspaces.enabled": true,
        "container-workspaces.container": { mode: "shared" },
      },
      workspaceDirectory: cwd,
    });
    await assert.rejects(
      call("terminal.create.before", {
        request: { workspaceId: "ws-1", cwd, env: {} },
      }, paseo),
      /Shared folders must be chosen first/,
    );
    await assert.rejects(
      call("command.run.before", {
        request: { workspaceId: "ws-1", cwd, purpose: "setup", env: {} },
      }, paseo),
      /Shared folders must be chosen first/,
    );
    await assert.rejects(
      call("agent.open.before", {
        request: {
          workspaceId: "ws-1",
          provider: "claude",
          cwd,
          purpose: "interactive",
          env: {},
          capabilities: { appendSystemPrompt: true },
        },
      }, paseo),
      /Shared folders must be chosen first/,
    );
  });
});

test("workspace.create.before applies a remembered project image to a new own workspace", async () => {
  await withTempDir(async (dir) => {
    const projectImages = storeAt(dir);
    await projectImages.set("project-1", "maven:3-eclipse-temurin-21");
    const { call } = setup({ projectImages });
    const { paseo } = createFakePaseo();
    const cwd = join(dir, "workspace");
    await mkdir(cwd);
    const request = {
      source: { kind: "directory", path: cwd, projectId: "project-1" },
      metadata: {
        "container-workspaces.enabled": true,
        "container-workspaces.container": { mode: "own", memory: "2g" },
      },
    };
    const result = (await call("workspace.create.before", { request }, paseo)) as {
      metadata?: Record<string, unknown>;
    };
    assert.deepEqual(result.metadata?.["container-workspaces.container"], {
      mode: "own",
      memory: "2g",
      image: "maven:3-eclipse-temurin-21",
    });
  });
});

test("workspace.create.before finds the project when the request has only a folder", async () => {
  await withTempDir(async (dir) => {
    const projectImages = storeAt(dir);
    await projectImages.set("project-1", "maven:3-eclipse-temurin-21");
    const { call } = setup({ projectImages });
    const { paseo } = createFakePaseo();
    const project = join(dir, "project");
    const other = join(dir, "other");
    await mkdir(project);
    await mkdir(other);
    Object.assign(paseo, {
      projects: {
        list: async () => ({
          projects: [{ projectId: "project-1", projectRootPath: await realpath(project) }],
        }),
      },
    });
    const create = (path: string) =>
      call(
        "workspace.create.before",
        {
          request: {
            source: { kind: "directory", path },
            metadata: { "container-workspaces.enabled": true },
          },
        },
        paseo,
      ) as Promise<{ metadata?: Record<string, unknown> } | undefined>;
    assert.deepEqual((await create(project))?.metadata?.["container-workspaces.container"], {
      image: "maven:3-eclipse-temurin-21",
    });
    assert.equal(await create(other), undefined);
  });
});

test("workspace.create.before skips the remembered image when another source of image wins", async () => {
  await withTempDir(async (dir) => {
    const projectImages = storeAt(dir);
    await projectImages.set("project-1", "maven:3-eclipse-temurin-21");
    const { call } = setup({ projectImages });
    const { paseo } = createFakePaseo();
    const repo = join(dir, "repo");
    const plain = join(dir, "plain");
    await mkdir(join(repo, ".paseo"), { recursive: true });
    await writeFile(join(repo, ".paseo", "container.json"), JSON.stringify({ image: "repo/img:1" }));
    await mkdir(plain);

    const disabled = (await call(
      "workspace.create.before",
      {
        request: {
          source: { kind: "directory", path: plain, projectId: "project-1" },
          metadata: {},
        },
      },
      paseo,
    )) as unknown;
    assert.equal(disabled, undefined);

    const chosen = (await call(
      "workspace.create.before",
      {
        request: {
          source: { kind: "directory", path: plain, projectId: "project-1" },
          metadata: {
            "container-workspaces.enabled": true,
            "container-workspaces.container": { image: "gradle:9-jdk21" },
          },
        },
      },
      paseo,
    )) as unknown;
    assert.equal(chosen, undefined);

    const repository = (await call(
      "workspace.create.before",
      {
        request: {
          source: { kind: "directory", path: repo, projectId: "project-1" },
          metadata: { "container-workspaces.enabled": true },
        },
      },
      paseo,
    )) as unknown;
    assert.equal(repository, undefined);

    const shared = (await call(
      "workspace.create.before",
      {
        request: {
          source: { kind: "directory", path: plain, projectId: "project-1" },
          metadata: {
            "container-workspaces.enabled": true,
            "container-workspaces.container": { mode: "shared" },
          },
        },
      },
      paseo,
    )) as unknown;
    assert.equal(shared, undefined);

    const otherProject = (await call(
      "workspace.create.before",
      {
        request: {
          source: { kind: "directory", path: plain, projectId: "project-2" },
          metadata: { "container-workspaces.enabled": true },
        },
      },
      paseo,
    )) as unknown;
    assert.equal(otherProject, undefined);
  });
});

test("opening a Codex agent while its image downloads fails with a clear retry message", async () => {
  await withTempDir(async (dir) => {
    const { call, manager } = setup({
      codex: {
        async prepare(input) {
          await input.ensureContainer();
          return { url: "ws://127.0.0.1:55001" };
        },
      },
    });
    Object.assign(manager, {
      ensureTarget: () => new Promise(() => {}),
      isDownloadingContainer: () => true,
    });
    const { paseo, workspaces } = createFakePaseo();
    const cwd = join(dir, "workspace");
    await mkdir(cwd);
    workspaces.set("ws-1", {
      metadata: { "container-workspaces.enabled": true },
      workspaceDirectory: cwd,
    });
    await assert.rejects(
      call(
        "agent.open.before",
        {
          request: {
            workspaceId: "ws-1",
            provider: "codex",
            cwd,
            purpose: "interactive",
            env: {},
            capabilities: { appendSystemPrompt: true },
          },
        },
        paseo,
      ),
      /still downloading\. Open the Codex agent again when the download ends\./,
    );
  });
});

test("workspace.create.before skips the remembered image for an explicit Default choice", async () => {
  await withTempDir(async (dir) => {
    const projectImages = storeAt(dir);
    await projectImages.set("project-1", "maven:3-eclipse-temurin-21");
    const { call } = setup({ projectImages });
    const { paseo } = createFakePaseo();
    const cwd = join(dir, "workspace");
    await mkdir(cwd);
    const result = await call(
      "workspace.create.before",
      {
        request: {
          source: { kind: "directory", path: cwd, projectId: "project-1" },
          metadata: {
            "container-workspaces.enabled": true,
            "container-workspaces.image-default": true,
          },
        },
      },
      paseo,
    );
    assert.equal(result, undefined);
  });
});

test("workspace.create.after remembers or forgets a project image for own containers", async () => {
  await withTempDir(async (dir) => {
    const projectImages = storeAt(dir);
    const { call } = setup({ projectImages });
    const { paseo } = createFakePaseo();
    const cwd = join(dir, "workspace");
    await mkdir(cwd);
    await call(
      "workspace.create.after",
      {
        workspace: {
          id: "ws-one",
          projectId: "project-1",
          cwd,
          untrusted: false,
          metadata: {
            "container-workspaces.enabled": true,
            "container-workspaces.container": {
              mode: "own",
              image: "maven:3-eclipse-temurin-21",
            },
          },
          archivedAt: null,
        },
      },
      paseo,
    );
    assert.deepEqual(await projectImages.list(), {
      "project-1": "maven:3-eclipse-temurin-21",
    });
    await call(
      "workspace.create.after",
      {
        workspace: {
          id: "ws-two",
          projectId: "project-1",
          cwd,
          untrusted: false,
          metadata: {
            "container-workspaces.enabled": true,
            "container-workspaces.container": { mode: "own" },
            "container-workspaces.image-default": true,
          },
          archivedAt: null,
        },
      },
      paseo,
    );
    await call(
      "workspace.create.after",
      {
        workspace: {
          id: "ws-shared",
          projectId: "project-1",
          cwd,
          untrusted: false,
          metadata: {
            "container-workspaces.enabled": true,
            "container-workspaces.container": {
              mode: "shared",
              image: "maven:3-eclipse-temurin-21",
            },
          },
          archivedAt: null,
        },
      },
      paseo,
    );
    assert.deepEqual(await projectImages.list(), {});
  });
});

test("opening a Codex agent fails closed with the enable message without a download", async () => {
  await withTempDir(async (dir) => {
    let requests = 0;
    const fetchImpl = (async () => {
      requests += 1;
      return new Response("unexpected", { status: 500 });
    }) as typeof fetch;
    const { call } = setup({
      codex: new CodexExecServer({
        codexDir: join(dir, "codex"),
        downloads: { isCodexEnabled: async () => false },
        fetchImpl,
        arch: "arm64",
        detectVersion: async () => "0.174.0",
      }),
    });
    const { paseo, workspaces } = createFakePaseo();
    const cwd = join(dir, "workspace");
    await mkdir(cwd);
    workspaces.set("ws-codex-off", {
      metadata: { "container-workspaces.enabled": true },
      workspaceDirectory: cwd,
    });
    await assert.rejects(
      call(
        "agent.open.before",
        {
          request: {
            workspaceId: "ws-codex-off",
            provider: "codex",
            cwd,
            purpose: "interactive",
            env: {},
            capabilities: { appendSystemPrompt: true },
          },
        },
        paseo,
      ),
      /Codex in containers is not enabled\. Open Settings > Plugins > Container Workspaces and press Enable Codex\./,
    );
    assert.equal(requests, 0);
  });
});

const enabledMetadata = { "container-workspaces.enabled": true };

test("teardown of a project in a subfolder of a worktree runs in the container", async () => {
  await withTempDir(async (dir) => {
    const { call, manager } = setup();
    const { paseo, workspaces } = createFakePaseo();
    const worktree = join(dir, "worktree");
    const cwd = join(worktree, "packages", "app");
    await mkdir(cwd, { recursive: true });
    await writeFile(join(worktree, ".git"), "gitdir: /repo/.git/worktrees/x\n");
    workspaces.set("ws-1", { metadata: enabledMetadata, workspaceDirectory: cwd });
    await call("workspace.archive.after", {
      workspace: { id: "ws-1", cwd, untrusted: false, metadata: enabledMetadata },
    }, paseo);
    workspaces.delete("ws-1");
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 30));
    assert.deepEqual(manager.removeCalls, []);
    const teardown = (await call("command.run.before", {
      request: { workspaceId: "ws-1", cwd, purpose: "teardown", env: {} },
    }, paseo)) as { wrap: string[] } | undefined;
    assert.equal(teardown?.wrap[2], containerName("ws-1"));
    await rm(worktree, { recursive: true, force: true });
    await waitFor(() => manager.removeCalls.includes("ws-1"));
  });
});

test("after a restart, commands without a workspace id still find their container workspace", async () => {
  await withTempDir(async (dir) => {
    const folders = new ContainerFolderStore({ filePath: join(dir, "folders.json") });
    const { paseo, workspaces } = createFakePaseo();
    const cwd = join(dir, "repo");
    const sub = join(cwd, "packages", "app");
    const plain = join(dir, "plain");
    await mkdir(sub, { recursive: true });
    await mkdir(plain);
    workspaces.set("ws-1", { metadata: enabledMetadata, workspaceDirectory: cwd });
    workspaces.set("ws-plain", { metadata: {}, workspaceDirectory: plain });
    const teardown = (call: ReturnType<typeof setup>["call"], workspaceId: string | null, at: string) =>
      call("command.run.before", {
        request: { workspaceId, cwd: at, purpose: "teardown", env: {} },
      }, paseo) as Promise<{ wrap: string[] } | undefined>;

    // A restarted plugin knows nothing: an active workspace is found in Paseo's list.
    const restarted = setup({ folders });
    assert.equal((await teardown(restarted.call, null, sub))?.wrap[2], containerName("ws-1"));
    assert.equal(await teardown(restarted.call, null, plain), undefined);
    await waitForSaved(folders, "ws-1");

    // Archived and restarted again: Paseo no longer reports it, the saved folder does.
    workspaces.delete("ws-1");
    const again = setup({ folders });
    assert.equal((await teardown(again.call, null, sub))?.wrap[2], containerName("ws-1"));
    assert.equal((await teardown(setup({ folders }).call, "ws-1", cwd))?.wrap[2], containerName("ws-1"));
    assert.equal(await teardown(again.call, null, plain), undefined);
    restarted.unregister();
    again.unregister();
  });
});

test("an archived workspace stops claiming commands in its folder", async () => {
  await withTempDir(async (dir) => {
    const folders = new ContainerFolderStore({ filePath: join(dir, "folders.json") });
    const { call, manager } = setup({ folders });
    const { paseo, workspaces } = createFakePaseo();
    const local = join(dir, "local");
    const worktree = join(dir, "worktree");
    await mkdir(local);
    await mkdir(worktree);
    await writeFile(join(worktree, ".git"), "gitdir: /repo/.git/worktrees/x\n");
    await folders.set("ws-local", { cwd: local });
    await folders.set("ws-tree", { cwd: worktree });
    for (const [id, cwd] of [["ws-local", local], ["ws-tree", worktree]] as const) {
      await call("workspace.archive.after", {
        workspace: { id, cwd, untrusted: false, metadata: enabledMetadata },
      }, paseo);
    }
    assert.deepEqual(Object.keys(await folders.list()), ["ws-tree"]);
    const inLocal = await call("command.run.before", {
      request: { workspaceId: null, cwd: local, purpose: "command", env: {} },
    }, paseo);
    assert.equal(inLocal, undefined);
    await rm(worktree, { recursive: true, force: true });
    await waitFor(() => manager.removeCalls.includes("ws-tree"));
    const deadline = Date.now() + 500;
    while (Object.keys(await folders.list()).length > 0) {
      assert.ok(Date.now() < deadline, "the worktree folder was not forgotten");
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 5));
    }
  });
});

test("an unreadable workspace list refuses a command it cannot place", async () => {
  await withTempDir(async (dir) => {
    const { call } = setup();
    const { paseo } = createFakePaseo();
    paseo.workspaces.list = async () => {
      throw new Error("list failed");
    };
    await assert.rejects(
      call("command.run.before", {
        request: { workspaceId: null, cwd: dir, purpose: "teardown", env: {} },
      }, paseo),
      /Could not tell which workspace/,
    );
  });
});

async function archivedWorktree(dir: string) {
  const folders = new ContainerFolderStore({ filePath: join(dir, "folders.json") });
  const world = setup({ folders, removalRetryMs: 10, removalRetryMaxMs: 10 });
  const fake = createFakePaseo();
  const cwd = join(dir, "worktree");
  await mkdir(cwd);
  await writeFile(join(cwd, ".git"), "gitdir: /repo/.git/worktrees/x\n");
  const record = { metadata: enabledMetadata, workspaceDirectory: cwd };
  const archive = () => {
    fake.workspaces.delete("ws-1");
    return world.call("workspace.archive.after", {
      workspace: { id: "ws-1", cwd, untrusted: false, metadata: enabledMetadata, archivedAt: "now" },
    }, fake.paseo);
  };
  const restore = () => fake.workspaces.set("ws-1", record);
  return { ...world, ...fake, folders, cwd, archive, restore };
}

const pause = (ms: number) => new Promise((resolvePromise) => setTimeout(resolvePromise, ms));

test("an undone archive keeps the container, the home and the saved folder", async () => {
  await withTempDir(async (dir) => {
    const world = await archivedWorktree(dir);
    await world.archive();
    world.restore();
    await pause(350);
    assert.deepEqual(world.manager.removeCalls, []);
    assert.equal((await world.folders.list())["ws-1"]?.cwd, world.cwd);
    world.unregister();
  });
});

test("a failed delete is not retried once the workspace is active again", async () => {
  await withTempDir(async (dir) => {
    const world = await archivedWorktree(dir);
    let attempts = 0;
    world.manager.remove = async () => {
      attempts += 1;
      throw new Error("Docker is not running");
    };
    await world.archive();
    await waitFor(() => attempts > 0);
    world.restore();
    await pause(30);
    const before = attempts;
    await pause(60);
    assert.equal(attempts, before);
    world.unregister();
  });
});

test("nothing is deleted while Paseo cannot say whether the workspace is active", async () => {
  await withTempDir(async (dir) => {
    const world = await archivedWorktree(dir);
    const ref = world.paseo.workspaces.ref;
    let readable = false;
    world.paseo.workspaces.ref = (id) => ({
      ...ref(id),
      refresh: async () => {
        if (!readable) throw new Error("lookup failed");
        return ref(id).refresh();
      },
    });
    await world.archive();
    await rm(world.cwd, { recursive: true, force: true });
    await pause(60);
    assert.deepEqual(world.manager.removeCalls, []);
    readable = true;
    await waitFor(() => world.manager.removeCalls.includes("ws-1"));
    world.unregister();
  });
});

test("an archive whose folder stays removes the container and later forgets the folder", async () => {
  await withTempDir(async (dir) => {
    const world = await archivedWorktree(dir);
    await world.archive();
    await waitFor(() => world.manager.removeCalls.includes("ws-1"), 1000);
    // Kept for a while, so that a teardown that is still running stays off the host.
    assert.ok((await world.folders.list())["ws-1"]);
    const deadline = Date.now() + 4000;
    while ((await world.folders.list())["ws-1"]) {
      assert.ok(Date.now() < deadline, "the folder was never forgotten");
      await pause(20);
    }
    world.unregister();
  });
});

async function waitForSaved(folders: ContainerFolderStore, id: string): Promise<void> {
  const deadline = Date.now() + 500;
  while (!(await folders.list())[id]) {
    assert.ok(Date.now() < deadline, `${id} was not saved`);
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 5));
  }
}

test("agents are told they can create a workspace with a container, without any Docker call", async () => {
  await withTempDir(async (dir) => {
    let enabledByDefault = false;
    let failSettings = false;
    const { call, manager } = setup({
      getSettings: async () => {
        if (failSettings) throw new Error("settings are invalid");
        return { ...settings, enabledByDefault };
      },
      getDocker: () => assert.fail("no Docker for a workspace without a container"),
    });
    const { paseo, workspaces } = createFakePaseo();
    workspaces.set("ws-host", { metadata: {}, workspaceDirectory: dir });
    const open = (extra: Record<string, unknown> = {}) =>
      call("agent.open.before", {
        request: {
          agentId: "agent-1",
          workspaceId: "ws-host",
          provider: "claude",
          cwd: dir,
          purpose: "interactive",
          env: {},
          capabilities: { appendSystemPrompt: true },
          ...extra,
        },
      }, paseo) as Promise<{ appendSystemPrompt: string[]; env: Record<string, string> } | undefined>;

    const optional = await open({ appendSystemPrompt: ["existing"] });
    assert.deepEqual(optional?.appendSystemPrompt, ["existing", CREATE_WORKSPACE_NOTE]);
    assert.deepEqual(optional?.env, {});
    enabledByDefault = true;
    assert.deepEqual((await open())?.appendSystemPrompt, [CREATE_WORKSPACE_DEFAULT_NOTE]);
    for (const note of [CREATE_WORKSPACE_NOTE, CREATE_WORKSPACE_DEFAULT_NOTE]) {
      assert.match(note, /\{"container-workspaces\.enabled": true\}/);
    }

    assert.equal(await open({ background: true }), undefined);
    assert.equal(await open({ purpose: "history" }), undefined);
    assert.equal(await open({ capabilities: { appendSystemPrompt: false } }), undefined);
    failSettings = true;
    assert.equal(await open(), undefined);
    assert.equal(manager.ensureCalls.length, 0);
  });
});
