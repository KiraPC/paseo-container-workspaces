import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, realpath, rm, stat, unlink, writeFile } from "node:fs/promises";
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
  listContainerProcesses,
  paseoHomeLabel,
  resolveContainerTarget,
  sharedContainerName,
  sharedVolumeName,
  volumeName,
} from "../../server/container";
import { WorkspaceControl, type ControlPaseo } from "../../server/control";
import { ContainerManagement } from "../../server/manage";
import { DockerCli, findDockerPath } from "../../server/docker";
import { writeLaunchScriptsSync } from "../../server/scripts";
import { ensureExecServerRunning } from "../../server/codex";
import { CONTAINER_TERMINAL_COMMAND } from "../../shared/control";
import { DEFAULT_IMAGE } from "../../shared/settings";

const allowAllDownloads = {
  isImageApproved: async () => true,
  isCodexEnabled: async () => true,
};

const NETWORK = "paseo-container-workspaces";
const settings = {
  image: DEFAULT_IMAGE,
  memory: "1g",
  cpus: 2,
  dockerPath: "",
  enabledByDefault: false,
  defaultMode: "own" as const,
  turnOffBehavior: "stop" as const,
  pidsLimit: 512,
  shared: { folders: [] },
};

function commandArgs(
  dockerPath: string,
  container: string,
  workspaceId: string,
  cwd: string,
  envNames: string[] = [],
): string[] {
  return [dockerPath, container, workspaceId, cwd, String(envNames.length), ...envNames];
}

function dockerBaseEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env = { ...process.env, ...extra };
  const dockerDir = "/Applications/Docker.app/Contents/Resources/bin";
  env.PATH = `${dockerDir}:${env.PATH ?? ""}`;
  return env;
}

function cleanEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith("PASEO_CW_") || key === "PASEO_WORKSPACE_ID") delete env[key];
  }
  return { ...env, ...extra };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

async function containerHasProcess(docker: DockerCli, container: string, needle: string): Promise<boolean> {
  const script = `needle="$1"
self="$$"
found=1
for file in /proc/[0-9]*/cmdline; do
  [ -r "$file" ] || continue
  pid="\${file#/proc/}"
  pid="\${pid%/cmdline}"
  [ "$pid" = "$self" ] && continue
  cmd=""
  while IFS= read -r -d "" arg 2>/dev/null; do
    cmd="$cmd $arg"
  done < "$file" 2>/dev/null
  case "$cmd" in
    *"$needle"*) found=0; break ;;
  esac
done
exit "$found"`;
  const result = await docker.run(["exec", container, "bash", "-c", script, "bash", needle]);
  return result.exitCode === 0;
}

async function killContainerProcesses(docker: DockerCli, container: string, needle: string): Promise<void> {
  const script = `needle="$1"
self="$$"
for file in /proc/[0-9]*/cmdline; do
  [ -r "$file" ] || continue
  pid="\${file#/proc/}"
  pid="\${pid%/cmdline}"
  [ "$pid" = "$self" ] && continue
  cmd=""
  while IFS= read -r -d "" arg 2>/dev/null; do
    cmd="$cmd $arg"
  done < "$file" 2>/dev/null
  case "$cmd" in
    *"$needle"*) kill -KILL "$pid" 2>/dev/null || true ;;
  esac
done
exit 0`;
  await docker.run(["exec", container, "bash", "-c", script, "bash", needle]);
}

function fakeControlPaseo(options: {
  workspaceId: string;
  cwd: string;
  metadata: Record<string, unknown>;
  metadataWrites: Array<Record<string, unknown>>;
}): ControlPaseo {
  return {
    config: { get: async () => ({ requestId: "r", config: { providers: {} } }) },
    workspaces: {
      list: async () => ({
        entries: [
          {
            id: options.workspaceId,
            workspaceDirectory: options.cwd,
            metadata: options.metadata,
          },
        ],
        pageInfo: { hasMore: false, nextCursor: null },
      }),
      ref: (workspaceId: string) => ({
        refresh: async () =>
          workspaceId === options.workspaceId
            ? {
                metadata: { ...options.metadata },
                workspaceDirectory: options.cwd,
                scripts: [],
              }
            : null,
        setMetadata: async (patch: Record<string, unknown>) => {
          options.metadataWrites.push(patch);
          for (const [key, value] of Object.entries(patch)) {
            if (value === null) delete options.metadata[key];
            else options.metadata[key] = value;
          }
        },
      }),
    },
  };
}

function fakeMultiControlPaseo(
  entries: Array<{
    workspaceId: string;
    cwd: string;
    metadata: Record<string, unknown>;
    projectId: string;
    projectRootPath: string;
    workspaceKind: "worktree" | "checkout";
    worktreeSlug?: string;
    metadataWrites?: Array<Record<string, unknown>>;
  }>,
): ControlPaseo {
  const byId = new Map(entries.map((entry) => [entry.workspaceId, entry]));
  return {
    config: { get: async () => ({ requestId: "r", config: { providers: {} } }) },
    workspaces: {
      list: async (options) => ({
        entries: [...byId.values()]
          .filter(
            (entry) =>
              !options?.filter?.projectId || entry.projectId === options.filter.projectId,
          )
          .map((entry) => ({
            id: entry.workspaceId,
            workspaceDirectory: entry.cwd,
            metadata: entry.metadata,
            projectId: entry.projectId,
            projectRootPath: entry.projectRootPath,
            workspaceKind: entry.workspaceKind,
            worktreeSlug: entry.worktreeSlug ?? null,
          })),
        pageInfo: { hasMore: false, nextCursor: null },
      }),
      ref: (workspaceId: string) => ({
        refresh: async () => {
          const entry = byId.get(workspaceId);
          return entry
            ? {
                metadata: { ...entry.metadata },
                workspaceDirectory: entry.cwd,
                scripts: [],
                projectId: entry.projectId,
                projectRootPath: entry.projectRootPath,
                workspaceKind: entry.workspaceKind,
                worktreeSlug: entry.worktreeSlug ?? null,
              }
            : null;
        },
        setMetadata: async (patch: Record<string, unknown>) => {
          const entry = byId.get(workspaceId);
          if (!entry) return;
          entry.metadataWrites?.push(patch);
          for (const [key, value] of Object.entries(patch)) {
            if (value === null) delete entry.metadata[key];
            else entry.metadata[key] = value;
          }
        },
      }),
    },
  };
}

function runTerminalOverPty(
  scriptPath: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  command: string,
): Promise<{ status: number | null; output: string }> {
  return new Promise((resolvePromise, reject) => {
    const ptyDriver = join(import.meta.dirname, "..", "pty-driver.py");
    const child = spawn("python3", [ptyDriver, scriptPath, ...args], {
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let output = "";
    let sent = false;
    let exitSent = false;
    let finished = false;
    const timer = setTimeout(() => {
      if (!finished) {
        finished = true;
        child.kill("SIGKILL");
        reject(new Error(`terminal pty timed out; output: ${JSON.stringify(output)}`));
      }
    }, 20000);

    const onData = (chunk: Buffer) => {
      output += chunk.toString("utf8");
      if (!sent && output.includes("\u001b]633;A\u0007")) {
        sent = true;
        child.stdin.write(`${command}\n`);
      }
      if (sent && !exitSent && output.includes("\u001b]633;D;")) {
        exitSent = true;
        child.stdin.write("exit 0\n");
      }
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (status) => {
      clearTimeout(timer);
      if (!finished) {
        finished = true;
        resolvePromise({ status, output });
      }
    });
  });
}

test("launch scripts against a real container", async (t) => {
  const dockerPath = findDockerPath(process.env.DOCKER_PATH);
  const docker = new DockerCli(dockerPath);
  const before = await docker.run(["network", "inspect", NETWORK]);
  const networkExisted = before.exitCode === 0;
  const workspaceId = `test-docker-${process.pid}-${Date.now()}`;
  const container = containerName(workspaceId);
  const volume = volumeName(workspaceId);
  const tempRoot = await mkdtemp(join(tmpdir(), "paseo-cw-docker-test-"));
  const paseoHome = join(tempRoot, "paseo");
  const manager = new ContainerManager({ downloads: allowAllDownloads, log: () => {}, paseoHome });
  const dataDir = join(tempRoot, "plugin-data");
  const repoDir = join(tempRoot, "repo");
  const worktreeDir = join(tempRoot, "worktree");
  const scripts = writeLaunchScriptsSync(dataDir);
  const hostCwdFile = `/tmp/claude-cwtest-${process.pid}-cwd`;
  const hostDecoyFile = `/tmp/claude-cwtest-${process.pid}-decoy-cwd`;
  await rm(hostCwdFile, { force: true });
  await rm(hostDecoyFile, { force: true });

  try {
    await mkdir(repoDir);
    execFileSync("git", ["init", "-q"], { cwd: repoDir });
    await writeFile(join(repoDir, "README.md"), "initial\n");
    execFileSync("git", ["add", "README.md"], { cwd: repoDir });
    execFileSync(
      "git",
      ["-c", "user.email=test@example.com", "-c", "user.name=Test", "commit", "-q", "-m", "init"],
      { cwd: repoDir },
    );
    execFileSync("git", ["worktree", "add", "-q", "-b", "container-test", worktreeDir], {
      cwd: repoDir,
    });
    const realWorktree = await realpath(worktreeDir);

    const result = await manager.ensure(
      { id: workspaceId, cwd: worktreeDir },
      { docker, settings: { ...settings, dockerPath } },
    );
    assert.equal(result.created, true);
    assert.deepEqual(result.missingTools, []);

    const runCommand = (
      command: string,
      options: {
        stdin?: string;
        env?: Record<string, string>;
        envNames?: string[];
        timeout?: number;
      } = {},
    ) =>
      spawnSync(
        scripts.command,
        [
          ...commandArgs(dockerPath, container, workspaceId, realWorktree, options.envNames ?? []),
          "bash",
          "-c",
          command,
        ],
        {
          encoding: "utf8",
          input: options.stdin,
          env: dockerBaseEnv(options.env),
          timeout: options.timeout,
        },
      );

    await t.test("command output, exit code and forwarded environment", () => {
      const result = runCommand(
        `if [ -n "$PASEO_SECRET" ]; then echo leaked; fi; printf '%s' "$FORWARDED"; echo out; echo err >&2; exit 42`,
        {
          env: { FORWARDED: "from-host", PRIVATE: "not-forwarded", PASEO_SECRET: "secret" },
          envNames: ["FORWARDED"],
        },
      );
      assert.equal(result.status, 42, result.stderr);
      assert.match(result.stdout, /^from-hostout\n$/);
      assert.match(result.stderr, /err/);
    });

    await t.test("stdin is forwarded", () => {
      const result = runCommand("cat", { stdin: "hello stdin\n" });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout, "hello stdin\n");
    });

    await t.test("Claude cwd file is copied back from the trailing pwd -P redirect", async () => {
      const script = `pwd -P >| ${hostDecoyFile}; cd /tmp && pwd -P >| ${hostCwdFile}`;
      const result = spawnSync(scripts.bash, ["-c", script], {
        cwd: worktreeDir,
        encoding: "utf8",
        env: dockerBaseEnv({
          PASEO_CW_DOCKER: dockerPath,
          PASEO_CW_CONTAINER: container,
          PASEO_CW_WORKSPACE: workspaceId,
          PASEO_CW_ENV_NAMES: "",
        }),
      });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(await readFile(hostCwdFile, "utf8"), "/tmp\n");
      assert.equal(
        await stat(hostDecoyFile).then(
          () => true,
          () => false,
        ),
        false,
      );
    });

    await t.test("killing the command leaves no process behind", async () => {
      const child = spawn(
        scripts.command,
        [
          ...commandArgs(dockerPath, container, workspaceId, realWorktree),
          "bash",
          "-c",
          "echo started; sleep 300 & sleep 300",
        ],
        { env: dockerBaseEnv(), stdio: ["ignore", "pipe", "pipe"] },
      );
      let stdout = "";
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        stdout += chunk;
      });
      const startedDeadline = Date.now() + 5000;
      while (!stdout.includes("started") && Date.now() < startedDeadline) {
        await sleep(20);
      }
      assert.match(stdout, /started/);
      child.kill("SIGTERM");
      await new Promise<void>((resolvePromise) => {
        child.once("close", () => resolvePromise());
      });
      const deadline = Date.now() + 3000;
      while (await containerHasProcess(docker, container, "sleep 300")) {
        if (Date.now() >= deadline) break;
        await sleep(50);
      }
      assert.equal(await containerHasProcess(docker, container, "sleep 300"), false);
    });

    await t.test("a background process outlives a normal command exit", async () => {
      const result = runCommand("sh -c 'sleep 31 >/dev/null 2>&1 & echo started'");
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /started/);
      await sleep(100);
      assert.equal(await containerHasProcess(docker, container, "sleep 31"), true);
    });

    await t.test("a missing container refuses without running on the host", async () => {
      const marker = join(tempRoot, "host-marker");
      const result = spawnSync(
        scripts.command,
        [
          ...commandArgs(dockerPath, `${container}-missing`, workspaceId, realWorktree),
          "bash",
          "-c",
          `touch ${marker}`,
        ],
        {
          encoding: "utf8",
          env: dockerBaseEnv({ PASEO_CW_WAIT_SECONDS: "0" }),
        },
      );
      assert.equal(result.status, 125);
      assert.match(result.stderr, /does not exist/);
      assert.match(result.stderr, /open a new terminal in the workspace/);
      const exists = await stat(marker).then(
        () => true,
        () => false,
      );
      assert.equal(exists, false);
    });

    await t.test("memory limit kills only the command process", async () => {
      const result = runCommand(
        "node -e 'const a=[]; while (true) a.push(Buffer.alloc(16*1024*1024, 1));'",
        { timeout: 30000 },
      );
      assert.notEqual(result.status, 0);
      const state = await docker.run(["container", "inspect", "--format", "{{.State.Running}}", container]);
      assert.equal(state.exitCode, 0);
      assert.equal(state.stdout.trim(), "true");
      const after = runCommand("echo still-running");
      assert.equal(after.status, 0);
      assert.equal(after.stdout, "still-running\n");
    });

    await t.test("files are visible on both sides with the host user as owner", async () => {
      const hostFile = join(worktreeDir, "host-file.txt");
      await writeFile(hostFile, "from host\n");
      const statInside = runCommand("stat -c '%u:%g' host-file.txt");
      assert.equal(statInside.status, 0, statInside.stderr);
      assert.equal(statInside.stdout.trim(), `${process.getuid?.()}:${process.getgid?.()}`);

      const createInside = runCommand("printf 'from container\\n' > container-file.txt");
      assert.equal(createInside.status, 0, createInside.stderr);
      const containerFile = join(worktreeDir, "container-file.txt");
      assert.equal(await readFile(containerFile, "utf8"), "from container\n");
      const hostStat = await stat(containerFile);
      const hostFileStat = await stat(hostFile);
      assert.equal(hostFileStat.uid, process.getuid?.());
      assert.equal(hostStat.uid, process.getuid?.());
    });

    await t.test("launch scripts start a stopped container after Docker restarts", async () => {
      const stopped = await docker.run(["stop", container]);
      assert.equal(stopped.exitCode, 0, stopped.stderr);
      const result = runCommand("echo restarted", { env: { PASEO_CW_WAIT_SECONDS: "5" } });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout, "restarted\n");
    });

    await t.test("git commit works in a worktree through the mounted common git dir", async () => {
      await writeFile(join(worktreeDir, "committed.txt"), "from worktree\n");
      const commit = runCommand(
        "git add committed.txt && git -c user.email=test@example.com -c user.name=Test commit -m 'from container'",
      );
      assert.equal(commit.status, 0, commit.stderr);
      const subject = execFileSync("git", ["log", "-1", "--format=%s"], {
        cwd: worktreeDir,
        encoding: "utf8",
      }).trim();
      assert.equal(subject, "from container");
    });

    for (const shell of ["zsh", "bash"] as const) {
      await t.test(`script-finished D marker over a pty for ${shell}`, async () => {
        const { status, output } = await runTerminalOverPty(
          scripts.terminal,
          [dockerPath, container, workspaceId, realWorktree, "0", "/bin/false"],
          dockerBaseEnv({ TERM: "xterm-256color", PASEO_CW_TERMINAL_SHELL: shell }),
          "sh -c 'exit 7'",
        );
        assert.equal(status, 0, `terminal status; output: ${JSON.stringify(output)}`);
        const matches = [...output.matchAll(/\u001b\]633;D;(\d+)\u0007/g)];
        assert.ok(matches.length > 0, `missing D marker; output: ${JSON.stringify(output)}`);
        assert.equal(matches[0][1], "7");
      });
    }
    await t.test("container terminal opens in the container without changing the workspace", async () => {
      const metadata: Record<string, unknown> = { "container-workspaces.enabled": true };
      const metadataWrites: Array<Record<string, unknown>> = [];
      const paseo = fakeControlPaseo({
        workspaceId,
        cwd: realWorktree,
        metadata,
        metadataWrites,
      });
      const control = new WorkspaceControl({
        manager,
        scripts,
        getSettings: async () => ({ ...settings, dockerPath }),
        getDocker: () => docker,
        failureDir: join(dataDir, "failures"),
        paseoHome,
        log: () => {},
      });
      try {
        const prepared = await control.prepareTerminal(paseo, workspaceId);
        assert.equal(prepared.status, "ready");
        assert.ok(prepared.marker);
        const wrapped = await control.handleContainerTerminalRequest(paseo, {
          workspaceId,
          cwd: realWorktree,
          command: CONTAINER_TERMINAL_COMMAND,
          args: [prepared.marker!],
          env: {},
        });
        assert.equal(wrapped.wrap[0], scripts.terminal);
        assert.equal(wrapped.wrap[2], container);
        assert.equal(wrapped.env.PASEO_CW_TERMINAL_TITLE, "Container terminal");
        assert.ok(!JSON.stringify(wrapped.env).includes(prepared.marker!));
        const proof = `/var/tmp/cw-terminal-${process.pid}`;
        const { status, output } = await runTerminalOverPty(
          wrapped.wrap[0],
          [...wrapped.wrap.slice(1), "/bin/false"],
          dockerBaseEnv({ TERM: "xterm-256color", ...wrapped.env }),
          `touch ${proof}`,
        );
        assert.equal(status, 0, `terminal status; output: ${JSON.stringify(output)}`);
        const titles = [...output.matchAll(/\u001b\]0;([^\u0007]*)\u0007/g)].map(
          (match) => match[1],
        );
        assert.ok(titles.includes("Container terminal"), `missing terminal title: ${JSON.stringify(output)}`);
        assert.ok(titles.every((title) => !title.includes(prepared.marker!)));
        assert.equal(
          await containerHasProcess(docker, container, proof),
          false,
          "proof path must not be a process",
        );
        const check = await docker.run(["exec", container, "test", "-f", proof]);
        assert.equal(check.exitCode, 0, check.stderr);
        await docker.run(["exec", container, "rm", "-f", proof]);
        assert.equal(metadata["container-workspaces.enabled"], true);
        assert.deepEqual(metadataWrites, []);
      } finally {
        control.dispose();
      }
    });

    await t.test("container is stopped only after its last use ends and its files are kept", async () => {
      const metadata: Record<string, unknown> = { "container-workspaces.enabled": true };
      const metadataWrites: Array<Record<string, unknown>> = [];
      const paseo = fakeControlPaseo({
        workspaceId,
        cwd: realWorktree,
        metadata,
        metadataWrites,
      });
      const control = new WorkspaceControl({
        manager,
        scripts,
        getSettings: async () => ({ ...settings, dockerPath }),
        getDocker: () => docker,
        failureDir: join(dataDir, "failures"),
        paseoHome,
        removalRetryMs: 100,
        log: () => {},
      });
      try {
        await manager.ensure(
          { id: workspaceId, cwd: worktreeDir },
          { docker, settings: { ...settings, dockerPath } },
        );
        await killContainerProcesses(docker, container, "sleep 31");
        await killContainerProcesses(docker, container, "sleep 300");
        const spawned = await docker.run([
          "exec",
          "-d",
          container,
          "sleep",
          "300",
        ]);
        assert.equal(spawned.exitCode, 0, spawned.stderr);
        const deadline = Date.now() + 3000;
        while (!(await containerHasProcess(docker, container, "sleep 300")) && Date.now() < deadline) {
          await sleep(50);
        }
        assert.equal(await containerHasProcess(docker, container, "sleep 300"), true);
        const off = await control.setEnabled(paseo, workspaceId, false);
        assert.equal(off.enabled, false);
        assert.equal(off.inUse, true);
        const stillThere = await docker.run(["container", "inspect", "--format", "{{.Name}}", container]);
        assert.equal(stillThere.exitCode, 0, stillThere.stderr);
        await killContainerProcesses(docker, container, "sleep 300");
        const removalDeadline = Date.now() + 5000;
        while (Date.now() < removalDeadline) {
          const running = await docker.run([
            "container",
            "inspect",
            "--format",
            "{{.State.Running}}",
            container,
          ]);
          if (running.exitCode === 0 && running.stdout.trim() === "false") break;
          await sleep(100);
        }
        const after = await docker.run([
          "container",
          "inspect",
          "--format",
          "{{.Name}}|{{.State.Running}}",
          container,
        ]);
        assert.equal(after.exitCode, 0, after.stderr);
        assert.match(after.stdout.trim(), /\|false$/);
        const volumeKept = await docker.run(["volume", "inspect", volume]);
        assert.equal(volumeKept.exitCode, 0, volumeKept.stderr);
      } finally {
        control.dispose();
      }
    });

    await t.test("archive removes a container even with a running process", async () => {
      await manager.ensure(
        { id: workspaceId, cwd: worktreeDir },
        { docker, settings: { ...settings, dockerPath } },
      );
      const spawned = await docker.run(["exec", "-d", container, "sleep", "600"]);
      assert.equal(spawned.exitCode, 0, spawned.stderr);
      const deadline = Date.now() + 3000;
      while (!(await containerHasProcess(docker, container, "sleep 600")) && Date.now() < deadline) {
        await sleep(50);
      }
      assert.equal(await containerHasProcess(docker, container, "sleep 600"), true);
      const metadata: Record<string, unknown> = { "container-workspaces.enabled": false };
      const metadataWrites: Array<Record<string, unknown>> = [];
      const paseo = fakeControlPaseo({
        workspaceId,
        cwd: realWorktree,
        metadata,
        metadataWrites,
      });
      const control = new WorkspaceControl({
        manager,
        scripts,
        getSettings: async () => ({ ...settings, dockerPath }),
        getDocker: () => docker,
        failureDir: join(dataDir, "failures"),
        paseoHome,
        log: () => {},
      });
      try {
        const prepared = await control.archiveWorkspace(paseo, {
          id: workspaceId,
          cwd: realWorktree,
          untrusted: false,
          metadata: { "container-workspaces.enabled": false },
        });
        assert.equal(prepared.needsRemoval, true);
        // Paseo stops reporting an archived workspace.
        const ref = paseo.workspaces.ref;
        paseo.workspaces.ref = (id) => ({ ...ref(id), refresh: async () => null });
        const removed = await control.removeArchivedWorkspace(paseo, prepared.workspace);
        assert.deepEqual(removed.errors, []);
        const gone = await docker.run([
          "container",
          "inspect",
          "--format",
          "{{.Name}}",
          container,
        ]);
        assert.notEqual(gone.exitCode, 0);
      } finally {
        control.dispose();
      }
    });
    await t.test("global shared container works across two repositories and archives safely", async () => {
      const sharedRoot = join(tempRoot, "shared-repos");
      const repoA = join(sharedRoot, "repo-a");
      const repoB = join(sharedRoot, "repo-b");
      const worktreesRoot = join(paseoHome, "worktrees");
      await mkdir(repoA, { recursive: true });
      await mkdir(repoB, { recursive: true });
      for (const [repo, label] of [
        [repoA, "a"],
        [repoB, "b"],
      ] as const) {
        execFileSync("git", ["init", "-q"], { cwd: repo });
        await writeFile(join(repo, "README.md"), `repo ${label}\n`);
        execFileSync("git", ["add", "README.md"], { cwd: repo });
        execFileSync(
          "git",
          ["-c", "user.email=test@example.com", "-c", "user.name=Test", "commit", "-q", "-m", `init ${label}`],
          { cwd: repo },
        );
      }
      const idA = `${workspaceId}-shared-a`;
      const idB = `${workspaceId}-shared-b`;
      const name = sharedContainerName(paseoHomeLabel(paseoHome));
      const sharedVolume = sharedVolumeName(paseoHomeLabel(paseoHome));
      const metadataA: Record<string, unknown> = {
        "container-workspaces.enabled": true,
        "container-workspaces.container": { mode: "shared" },
      };
      const metadataB: Record<string, unknown> = {
        "container-workspaces.enabled": true,
        "container-workspaces.container": { mode: "shared" },
      };
      const paseo = fakeMultiControlPaseo([
        {
          workspaceId: idA,
          cwd: repoA,
          metadata: metadataA,
          projectId: "project-a",
          projectRootPath: repoA,
          workspaceKind: "checkout",
        },
        {
          workspaceId: idB,
          cwd: repoB,
          metadata: metadataB,
          projectId: "project-b",
          projectRootPath: repoB,
          workspaceKind: "checkout",
        },
      ]);
      const sharedSettings = {
        ...settings,
        dockerPath,
        shared: { folders: [await realpath(sharedRoot)] },
      };
      const control = new WorkspaceControl({
        manager,
        scripts,
        getSettings: async () => sharedSettings,
        getDocker: () => docker,
        failureDir: join(dataDir, "failures"),
        paseoHome,
        removalRetryMs: 100,
        log: () => {},
      });
      let listCurrent = paseo.workspaces.list;
      const removeFromList = (id: string) => {
        const previous = listCurrent;
        listCurrent = async (options) => {
          const result = await previous(options);
          return {
            ...result,
            entries: result.entries.filter((entry) => entry.id !== id),
          };
        };
        paseo.workspaces.list = listCurrent;
        const previousRef = paseo.workspaces.ref;
        paseo.workspaces.ref = (workspaceRef) => {
          const ref = previousRef(workspaceRef);
          return workspaceRef === id ? { ...ref, refresh: async () => null } : ref;
        };
      };
      try {
        await control.setEnabled(paseo, idA, true);
        const created = await docker.run(["container", "inspect", "--format", "{{.Id}}", name]);
        assert.equal(created.exitCode, 0, created.stderr);
        const containerId = created.stdout.trim();
        for (const repo of [repoA, repoB]) {
          const readme = await docker.run(["exec", name, "test", "-f", `${await realpath(repo)}/README.md`]);
          assert.equal(readme.exitCode, 0, readme.stderr);
          const commit = await docker.run([
            "exec",
            "-w",
            await realpath(repo),
            name,
            "git",
            "-c",
            "user.email=test@example.com",
            "-c",
            "user.name=Test",
            "-c",
            "safe.directory=*",
            "commit",
            "--allow-empty",
            "-m",
            `container ${repo === repoA ? "a" : "b"}`,
          ]);
          assert.equal(commit.exitCode, 0, commit.stderr);
        }
        await mkdir(worktreesRoot, { recursive: true });
        const laterWorktree = join(worktreesRoot, "later-worktree");
        execFileSync("git", ["worktree", "add", "-q", "-b", "later", laterWorktree], {
          cwd: repoA,
        });
        const worktreeReadme = await docker.run([
          "exec",
          name,
          "test",
          "-f",
          `${await realpath(laterWorktree)}/README.md`,
        ]);
        assert.equal(worktreeReadme.exitCode, 0, worktreeReadme.stderr);
        const gitStatus = await docker.run([
          "exec",
          "-w",
          await realpath(laterWorktree),
          name,
          "git",
          "-c",
          "safe.directory=*",
          "status",
          "--short",
        ]);
        assert.equal(gitStatus.exitCode, 0, gitStatus.stderr);
        const stillSame = await docker.run(["container", "inspect", "--format", "{{.Id}}", name]);
        assert.equal(stillSame.stdout.trim(), containerId);

        for (const [workspace, sleepSeconds] of [
          [idA, "601"],
          [idB, "602"],
        ] as const) {
          const spawned = await docker.run([
            "exec",
            "-d",
            "-e",
            `PASEO_CW_TAG=paseo-cw-command-${workspace}-test`,
            name,
            "sleep",
            sleepSeconds,
          ]);
          assert.equal(spawned.exitCode, 0, spawned.stderr);
        }
        await sleep(150);
        assert.equal(await containerHasProcess(docker, name, "sleep 601"), true);
        assert.equal(await containerHasProcess(docker, name, "sleep 602"), true);

        const preparedA = await control.archiveWorkspace(paseo, {
          id: idA,
          cwd: repoA,
          untrusted: false,
          metadata: metadataA,
        });
        removeFromList(idA);
        const removedA = await control.removeArchivedWorkspace(paseo, preparedA.workspace);
        assert.equal(removedA.removed, false);
        const aDeadline = Date.now() + 3000;
        while ((await containerHasProcess(docker, name, "sleep 601")) && Date.now() < aDeadline) {
          await sleep(50);
        }
        assert.equal(await containerHasProcess(docker, name, "sleep 601"), false);
        assert.equal(await containerHasProcess(docker, name, "sleep 602"), true);
        assert.equal(
          (await docker.run(["container", "inspect", "--format", "{{.Name}}", name])).exitCode,
          0,
        );

        const preparedB = await control.archiveWorkspace(paseo, {
          id: idB,
          cwd: repoB,
          untrusted: false,
          metadata: metadataB,
        });
        removeFromList(idB);
        const removedB = await control.removeArchivedWorkspace(paseo, preparedB.workspace);
        assert.deepEqual(removedB.errors, []);
        assert.equal(removedB.removed, false);
        const bDeadline = Date.now() + 3000;
        while ((await containerHasProcess(docker, name, "sleep 602")) && Date.now() < bDeadline) {
          await sleep(50);
        }
        assert.equal(await containerHasProcess(docker, name, "sleep 602"), false);
        const sharedDeadline = Date.now() + 5000;
        while (Date.now() < sharedDeadline) {
          const running = await docker.run([
            "container",
            "inspect",
            "--format",
            "{{.State.Running}}",
            name,
          ]);
          if (running.exitCode === 0 && running.stdout.trim() === "false") break;
          await sleep(100);
        }
        const sharedKept = await docker.run([
          "container",
          "inspect",
          "--format",
          "{{.Name}}|{{.State.Running}}",
          name,
        ]);
        assert.equal(sharedKept.exitCode, 0, sharedKept.stderr);
        assert.match(sharedKept.stdout.trim(), /\|false$/);
        const sharedVolumeKept = await docker.run(["volume", "inspect", sharedVolume]);
        assert.equal(sharedVolumeKept.exitCode, 0, sharedVolumeKept.stderr);
      } finally {
        control.dispose();
        await docker.run(["container", "rm", "-f", name]).catch(() => {});
        await docker.run(["volume", "rm", sharedVolume]).catch(() => {});
      }
    });

    await t.test("shared members leave and archive after their shared folder is removed", async () => {
      const sharedRoot = join(tempRoot, "shared-removed");
      const repoA = join(sharedRoot, "repo-a");
      const repoB = join(sharedRoot, "repo-b");
      await mkdir(repoA, { recursive: true });
      await mkdir(repoB, { recursive: true });
      for (const repo of [repoA, repoB]) {
        execFileSync("git", ["init", "-q"], { cwd: repo });
      }
      const idA = `${workspaceId}-removed-a`;
      const idB = `${workspaceId}-removed-b`;
      const name = sharedContainerName(paseoHomeLabel(paseoHome));
      const sharedVolume = sharedVolumeName(paseoHomeLabel(paseoHome));
      const metadataA: Record<string, unknown> = {
        "container-workspaces.enabled": true,
        "container-workspaces.container": { mode: "shared" },
      };
      const metadataB: Record<string, unknown> = {
        "container-workspaces.enabled": true,
        "container-workspaces.container": { mode: "shared" },
      };
      const paseo = fakeMultiControlPaseo([
        {
          workspaceId: idA,
          cwd: repoA,
          metadata: metadataA,
          projectId: "project-a",
          projectRootPath: repoA,
          workspaceKind: "checkout",
        },
        {
          workspaceId: idB,
          cwd: repoB,
          metadata: metadataB,
          projectId: "project-b",
          projectRootPath: repoB,
          workspaceKind: "checkout",
        },
      ]);
      let currentSettings = {
        ...settings,
        dockerPath,
        shared: { folders: [await realpath(sharedRoot)] },
      };
      const control = new WorkspaceControl({
        manager,
        scripts,
        getSettings: async () => currentSettings,
        getDocker: () => docker,
        failureDir: join(dataDir, "failures"),
        paseoHome,
        removalRetryMs: 100,
        log: () => {},
      });
      let listCurrent = paseo.workspaces.list;
      const removeFromList = (id: string) => {
        const previous = listCurrent;
        listCurrent = async (options) => {
          const result = await previous(options);
          return {
            ...result,
            entries: result.entries.filter((entry) => entry.id !== id),
          };
        };
        paseo.workspaces.list = listCurrent;
        const previousRef = paseo.workspaces.ref;
        paseo.workspaces.ref = (workspaceRef) => {
          const ref = previousRef(workspaceRef);
          return workspaceRef === id ? { ...ref, refresh: async () => null } : ref;
        };
      };
      try {
        await control.setEnabled(paseo, idA, true);
        const created = await docker.run(["container", "inspect", "--format", "{{.Id}}", name]);
        assert.equal(created.exitCode, 0, created.stderr);

        for (const [workspace, sleepSeconds] of [
          [idA, "603"],
          [idB, "604"],
        ] as const) {
          const spawned = await docker.run([
            "exec",
            "-d",
            "-e",
            `PASEO_CW_TAG=paseo-cw-command-${workspace}-test`,
            name,
            "sleep",
            sleepSeconds,
          ]);
          assert.equal(spawned.exitCode, 0, spawned.stderr);
        }
        await sleep(150);
        assert.equal(await containerHasProcess(docker, name, "sleep 603"), true);
        assert.equal(await containerHasProcess(docker, name, "sleep 604"), true);

        currentSettings = { ...currentSettings, shared: { folders: [] } };
        const offA = await control.setEnabled(paseo, idA, false);
        assert.equal(offA.enabled, false);
        // Turning off never interrupts work still running in the container.
        await sleep(300);
        assert.equal(await containerHasProcess(docker, name, "sleep 603"), true);
        assert.equal(await containerHasProcess(docker, name, "sleep 604"), true);
        assert.equal(
          (await docker.run(["container", "inspect", "--format", "{{.Name}}", name])).exitCode,
          0,
        );

        const preparedB = await control.archiveWorkspace(paseo, {
          id: idB,
          cwd: repoB,
          untrusted: false,
          metadata: metadataB,
        });
        removeFromList(idB);
        const removedB = await control.removeArchivedWorkspace(paseo, preparedB.workspace);
        assert.deepEqual(removedB.errors, []);
        assert.equal(await containerHasProcess(docker, name, "sleep 604"), false);
        // The container waits for the work of the workspace that was turned off.
        assert.equal(removedB.removed, false);
        assert.equal(await containerHasProcess(docker, name, "sleep 603"), true);
        await docker.run(["exec", name, "pkill", "-f", "sleep 603"]);
        const stoppedDeadline = Date.now() + 10_000;
        while (Date.now() < stoppedDeadline) {
          const running = await docker.run([
            "container",
            "inspect",
            "--format",
            "{{.State.Running}}",
            name,
          ]);
          if (running.exitCode === 0 && running.stdout.trim() === "false") break;
          await sleep(100);
        }
        const kept = await docker.run([
          "container",
          "inspect",
          "--format",
          "{{.Name}}|{{.State.Running}}",
          name,
        ]);
        assert.equal(kept.exitCode, 0, kept.stderr);
        assert.match(kept.stdout.trim(), /\|false$/);
        const volumeKept = await docker.run(["volume", "inspect", sharedVolume]);
        assert.equal(volumeKept.exitCode, 0, volumeKept.stderr);
      } finally {
        control.dispose();
        await docker.run(["container", "rm", "-f", name]).catch(() => {});
        await docker.run(["volume", "rm", sharedVolume]).catch(() => {});
      }
    });

    await t.test("Stop keeps the container and home file, and a wrapped command starts it again", async () => {
      await manager.ensure(
        { id: workspaceId, cwd: worktreeDir },
        { docker, settings: { ...settings, dockerPath } },
      );
      const homeFile = `/var/tmp/paseo-cw-stopped-${process.pid}`;
      const wrote = runCommand(`printf kept > ${homeFile}`);
      assert.equal(wrote.status, 0, wrote.stderr);
      const metadata: Record<string, unknown> = { "container-workspaces.enabled": true };
      const metadataWrites: Array<Record<string, unknown>> = [];
      const paseo = fakeControlPaseo({
        workspaceId,
        cwd: realWorktree,
        metadata,
        metadataWrites,
      });
      const control = new WorkspaceControl({
        manager,
        scripts,
        getSettings: async () => ({ ...settings, dockerPath }),
        getDocker: () => docker,
        failureDir: join(dataDir, "failures"),
        paseoHome,
        log: () => {},
      });
      const management = new ContainerManagement({
        manager,
        control,
        getSettings: async () => ({ ...settings, dockerPath }),
        getDocker: () => docker,
        paseoHome,
        log: () => {},
      });
      try {
        const before = await docker.run(["container", "inspect", "--format", "{{.Id}}", container]);
        assert.equal(before.exitCode, 0, before.stderr);
        const containerId = before.stdout.trim();
        const prepared = await management.prepareAction(paseo, workspaceId, "stop");
        const result = await management.confirmAction(
          paseo,
          workspaceId,
          "stop",
          prepared.token,
        );
        assert.equal(result.status, "done");
        const stopped = await docker.run([
          "container",
          "inspect",
          "--format",
          "{{.State.Running}}",
          container,
        ]);
        assert.equal(stopped.stdout.trim(), "false");
        const started = runCommand(`cat ${homeFile}`, {
          env: { PASEO_CW_WAIT_SECONDS: "10" },
        });
        assert.equal(started.status, 0, started.stderr);
        assert.equal(started.stdout, "kept");
        const after = await docker.run(["container", "inspect", "--format", "{{.Id}}", container]);
        assert.equal(after.stdout.trim(), containerId);
        const running = await docker.run([
          "container",
          "inspect",
          "--format",
          "{{.State.Running}}",
          container,
        ]);
        assert.equal(running.stdout.trim(), "true");
      } finally {
        control.dispose();
      }
    });

    await t.test("Restart stops and starts the same container", async () => {
      const metadata: Record<string, unknown> = { "container-workspaces.enabled": true };
      const paseo = fakeControlPaseo({
        workspaceId,
        cwd: realWorktree,
        metadata,
        metadataWrites: [],
      });
      const control = new WorkspaceControl({
        manager,
        scripts,
        getSettings: async () => ({ ...settings, dockerPath }),
        getDocker: () => docker,
        failureDir: join(dataDir, "failures"),
        paseoHome,
        log: () => {},
      });
      const management = new ContainerManagement({
        manager,
        control,
        getSettings: async () => ({ ...settings, dockerPath }),
        getDocker: () => docker,
        paseoHome,
        log: () => {},
      });
      try {
        const overview = await management.overview(paseo);
        const listed = overview.containers.find((entry) => entry.targetId === workspaceId);
        assert.ok(listed);
        assert.equal(listed.running, true);
        assert.notEqual(listed.memoryLimitBytes, null);
        assert.notEqual(listed.memoryUsedBytes, null);
        assert.notEqual(listed.cpuPercent, null);
        const before = await docker.run(["container", "inspect", "--format", "{{.Id}}", container]);
        assert.equal(before.exitCode, 0, before.stderr);
        const prepared = await management.prepareAction(paseo, workspaceId, "restart");
        const result = await management.confirmAction(
          paseo,
          workspaceId,
          "restart",
          prepared.token,
        );
        assert.equal(result.status, "done");
        const after = await docker.run([
          "container",
          "inspect",
          "--format",
          "{{.Id}}|{{.State.Running}}",
          container,
        ]);
        assert.equal(after.exitCode, 0, after.stderr);
        assert.equal(after.stdout.trim(), `${before.stdout.trim()}|true`);
      } finally {
        control.dispose();
      }
    });

    await t.test("Delete of the shared container turns off both repositories", async () => {
      const sharedRoot = join(tempRoot, "manage-shared");
      const repoA = join(sharedRoot, "repo-a");
      const repoB = join(sharedRoot, "repo-b");
      await mkdir(repoA, { recursive: true });
      await mkdir(repoB, { recursive: true });
      for (const repo of [repoA, repoB]) {
        execFileSync("git", ["init", "-q"], { cwd: repo });
      }
      await writeFile(join(repoA, "keep.txt"), "keep\n");
      await writeFile(join(repoB, "keep.txt"), "keep\n");
      const idA = `${workspaceId}-manage-a`;
      const idB = `${workspaceId}-manage-b`;
      const name = sharedContainerName(paseoHomeLabel(paseoHome));
      const sharedVolume = sharedVolumeName(paseoHomeLabel(paseoHome));
      const metadataA: Record<string, unknown> = {
        "container-workspaces.enabled": true,
        "container-workspaces.container": { mode: "shared" },
      };
      const metadataB: Record<string, unknown> = {
        "container-workspaces.enabled": true,
        "container-workspaces.container": { mode: "shared" },
      };
      const paseo = fakeMultiControlPaseo([
        {
          workspaceId: idA,
          cwd: repoA,
          metadata: metadataA,
          projectId: "project-a",
          projectRootPath: repoA,
          workspaceKind: "checkout",
        },
        {
          workspaceId: idB,
          cwd: repoB,
          metadata: metadataB,
          projectId: "project-b",
          projectRootPath: repoB,
          workspaceKind: "checkout",
        },
      ]);
      const sharedSettings = {
        ...settings,
        dockerPath,
        shared: { folders: [await realpath(sharedRoot)] },
      };
      const control = new WorkspaceControl({
        manager,
        scripts,
        getSettings: async () => sharedSettings,
        getDocker: () => docker,
        failureDir: join(dataDir, "failures"),
        paseoHome,
        log: () => {},
      });
      const management = new ContainerManagement({
        manager,
        control,
        getSettings: async () => sharedSettings,
        getDocker: () => docker,
        paseoHome,
        log: () => {},
      });
      try {
        await control.setEnabled(paseo, idA, true);
        const created = await docker.run(["container", "inspect", "--format", "{{.Id}}", name]);
        assert.equal(created.exitCode, 0, created.stderr);
        const prepared = await management.prepareAction(paseo, "shared", "delete");
        assert.equal(prepared.impact.workspaces.length, 2);
        assert.equal(prepared.impact.needsConfirmation, true);
        const result = await management.confirmAction(
          paseo,
          "shared",
          "delete",
          prepared.token,
        );
        assert.equal(result.status, "done");
        assert.equal(metadataA["container-workspaces.enabled"], false);
        assert.equal(metadataB["container-workspaces.enabled"], false);
        assert.notEqual(
          (await docker.run(["container", "inspect", "--format", "{{.Name}}", name])).exitCode,
          0,
        );
        assert.notEqual(
          (await docker.run(["volume", "inspect", sharedVolume])).exitCode,
          0,
        );
        assert.equal(await readFile(join(repoA, "keep.txt"), "utf8"), "keep\n");
        assert.equal(await readFile(join(repoB, "keep.txt"), "utf8"), "keep\n");
      } finally {
        control.dispose();
        await docker.run(["container", "rm", "-f", name]).catch(() => {});
        await docker.run(["volume", "rm", sharedVolume]).catch(() => {});
      }
    });

    await t.test("Clean up removes leftover containers and home folders and leaves unrelated names", async () => {
      const leftoverId = `${workspaceId}-manage-leftover`;
      const leftoverContainer = containerName(leftoverId);
      const leftoverVolume = volumeName(leftoverId);
      const volumeOnlyId = `${workspaceId}-manage-leftover-home`;
      const volumeOnlyName = volumeName(volumeOnlyId);
      const unrelatedId = `${workspaceId}-manage-unrelated`;
      const unrelatedContainer = containerName(unrelatedId);
      const unrelatedVolume = volumeName(unrelatedId);
      const emptyPaseo = fakeMultiControlPaseo([]);
      const control = new WorkspaceControl({
        manager,
        scripts,
        getSettings: async () => ({ ...settings, dockerPath }),
        getDocker: () => docker,
        failureDir: join(dataDir, "failures"),
        paseoHome,
        log: () => {},
      });
      const management = new ContainerManagement({
        manager,
        control,
        getSettings: async () => ({ ...settings, dockerPath }),
        getDocker: () => docker,
        paseoHome,
        log: () => {},
      });
      try {
        await manager.ensure(
          { id: leftoverId, cwd: worktreeDir },
          { docker, settings: { ...settings, dockerPath } },
        );
        await docker.runOrThrow([
          "volume",
          "create",
          "--label",
          `${CONTAINER_LABEL}=1`,
          "--label",
          `${HOME_LABEL}=${paseoHomeLabel(paseoHome)}`,
          "--label",
          `${WORKSPACE_LABEL}=${volumeOnlyId}`,
          "--label",
          `${TARGET_LABEL}=${volumeOnlyId}`,
          "--label",
          `${MODE_LABEL}=own`,
          volumeOnlyName,
        ]);
        await docker.runOrThrow(["create", "--name", unrelatedContainer, DEFAULT_IMAGE, "sleep", "infinity"]);
        await docker.runOrThrow(["volume", "create", unrelatedVolume]);

        const overview = await management.overview(emptyPaseo);
        const leftoverTargets = overview.leftovers.map((entry) => entry.targetId);
        assert.ok(leftoverTargets.includes(leftoverId), JSON.stringify(leftoverTargets));
        assert.ok(leftoverTargets.includes(volumeOnlyId), JSON.stringify(leftoverTargets));
        assert.ok(!leftoverTargets.includes(unrelatedId));

        const disk = await management.diskUsage();
        assert.equal(disk.dockerAvailable, true);
        const leftoverDisk = disk.entries.find((entry) => entry.targetId === leftoverId);
        assert.ok(leftoverDisk);
        assert.notEqual(leftoverDisk?.writableBytes, null);
        assert.notEqual(leftoverDisk?.homeBytes, null);

        await assert.rejects(
          management.prepareAction(emptyPaseo, unrelatedId, "cleanup"),
          /not managed by Container Workspaces|no longer there/,
        );
        assert.equal(
          (await docker.run(["container", "inspect", "--format", "{{.Name}}", unrelatedContainer]))
            .exitCode,
          0,
        );
        assert.equal(
          (await docker.run(["volume", "inspect", unrelatedVolume])).exitCode,
          0,
        );

        const containerPrepared = await management.prepareAction(
          emptyPaseo,
          leftoverId,
          "cleanup",
        );
        assert.equal(containerPrepared.impact.needsConfirmation, true);
        const containerResult = await management.confirmAction(
          emptyPaseo,
          leftoverId,
          "cleanup",
          containerPrepared.token,
        );
        assert.equal(containerResult.status, "done");
        assert.notEqual(
          (await docker.run(["container", "inspect", "--format", "{{.Name}}", leftoverContainer]))
            .exitCode,
          0,
        );
        assert.notEqual(
          (await docker.run(["volume", "inspect", leftoverVolume])).exitCode,
          0,
        );

        const homePrepared = await management.prepareAction(
          emptyPaseo,
          volumeOnlyId,
          "cleanup",
        );
        const homeResult = await management.confirmAction(
          emptyPaseo,
          volumeOnlyId,
          "cleanup",
          homePrepared.token,
        );
        assert.equal(homeResult.status, "done");
        assert.notEqual(
          (await docker.run(["volume", "inspect", volumeOnlyName])).exitCode,
          0,
        );
        assert.equal(
          (await docker.run(["container", "inspect", "--format", "{{.Name}}", unrelatedContainer]))
            .exitCode,
          0,
        );
        assert.equal(
          (await docker.run(["volume", "inspect", unrelatedVolume])).exitCode,
          0,
        );
      } finally {
        control.dispose();
        await docker.run(["container", "rm", "-f", leftoverContainer]).catch(() => {});
        await docker.run(["volume", "rm", leftoverVolume]).catch(() => {});
        await docker.run(["volume", "rm", volumeOnlyName]).catch(() => {});
        await docker.run(["container", "rm", "-f", unrelatedContainer]).catch(() => {});
        await docker.run(["volume", "rm", unrelatedVolume]).catch(() => {});
      }
    });

    await t.test("live limit change keeps the container id and start time", async () => {
      await manager.ensure(
        { id: workspaceId, cwd: worktreeDir },
        { docker, settings: { ...settings, dockerPath } },
      );
      const before = await docker.run([
        "container",
        "inspect",
        "--format",
        "{{.Id}}|{{.State.StartedAt}}",
        container,
      ]);
      assert.equal(before.exitCode, 0, before.stderr);
      const metadata: Record<string, unknown> = { "container-workspaces.enabled": true };
      const metadataWrites: Array<Record<string, unknown>> = [];
      const paseo = fakeControlPaseo({
        workspaceId,
        cwd: realWorktree,
        metadata,
        metadataWrites,
      });
      const control = new WorkspaceControl({
        manager,
        scripts,
        getSettings: async () => ({ ...settings, dockerPath }),
        getDocker: () => docker,
        failureDir: join(dataDir, "failures"),
        paseoHome,
        log: () => {},
      });
      try {
        const status = await control.updateWorkspaceConfig(paseo, workspaceId, {
          overrides: { memory: "512m", cpus: 1, pidsLimit: 64 },
        });
        assert.equal(status.effective.memory, "512m");
        const after = await docker.run([
          "container",
          "inspect",
          "--format",
          "{{.Id}}|{{.State.StartedAt}}",
          container,
        ]);
        assert.equal(after.exitCode, 0, after.stderr);
        assert.equal(after.stdout.trim(), before.stdout.trim());
        const limits = await docker.run([
          "container",
          "inspect",
          "--format",
          "{{.HostConfig.Memory}}|{{.HostConfig.MemorySwap}}|{{.HostConfig.NanoCpus}}|{{.HostConfig.PidsLimit}}",
          container,
        ]);
        assert.equal(limits.exitCode, 0, limits.stderr);
        assert.equal(limits.stdout.trim(), `${512 * 1024 * 1024}|${512 * 1024 * 1024}|1000000000|64`);
      } finally {
        control.dispose();
      }
    });
    await t.test("lowering memory below current use keeps the limit and applies CPUs at once", async () => {
      await manager.ensure(
        { id: workspaceId, cwd: worktreeDir },
        { docker, settings: { ...settings, dockerPath } },
      );
      const before = await docker.run([
        "container",
        "inspect",
        "--format",
        "{{.Id}}|{{.State.Running}}",
        container,
      ]);
      assert.equal(before.exitCode, 0, before.stderr);
      const marker = `paseo-cw-memory-hold-${process.pid}`;
      const started = await docker.run([
        "exec",
        "-d",
        container,
        "node",
        "-e",
        `const marker = ${JSON.stringify(marker)}; const held = Buffer.alloc(300 * 1024 * 1024, 1); setInterval(() => { if (held.length === 0) console.log(marker); }, 1000);`,
      ]);
      assert.equal(started.exitCode, 0, started.stderr);
      const lowerSettings = {
        ...settings,
        dockerPath,
        memory: "256m",
        cpus: 2,
        pidsLimit: 128,
      };
      const target = resolveContainerTarget(
        {
          id: workspaceId,
          cwd: worktreeDir,
          metadata: { "container-workspaces.enabled": true },
        },
        { settings: lowerSettings },
      );
      const readUsed = async () => {
        const stats = await manager.containerStats(docker, [container]);
        return stats.get(container)?.memoryBytes ?? 0;
      };
      const usedDeadline = Date.now() + 10000;
      while ((await readUsed()) < 250 * 1024 * 1024 && Date.now() < usedDeadline) {
        await sleep(100);
      }
      assert.ok((await readUsed()) > 230 * 1024 * 1024, "the test process must use over 230 MB");
      const deferred = await manager.applyTargetLimits(target, lowerSettings, docker);
      assert.match(
        deferred.pendingReason ?? "",
        /uses .*the new limit is 256 MB: stop some work or restart the container/,
      );
      const limits = await docker.run([
        "container",
        "inspect",
        "--format",
        "{{.HostConfig.Memory}}|{{.HostConfig.NanoCpus}}|{{.HostConfig.PidsLimit}}|{{.State.Running}}",
        container,
      ]);
      assert.equal(limits.exitCode, 0, limits.stderr);
      assert.equal(limits.stdout.trim(), `${1024 ** 3}|2000000000|128|true`);
      const afterDeferred = await docker.run([
        "container",
        "inspect",
        "--format",
        "{{.Id}}|{{.State.Running}}",
        container,
      ]);
      assert.equal(afterDeferred.stdout.trim(), before.stdout.trim());

      await docker.run(["exec", container, "pkill", "-f", marker]);
      const freeDeadline = Date.now() + 10000;
      while ((await readUsed()) > 200 * 1024 * 1024 && Date.now() < freeDeadline) {
        await sleep(100);
      }
      const applied = await manager.applyTargetLimits(target, lowerSettings, docker);
      assert.equal(applied.pendingReason, undefined);
      const appliedLimits = await docker.run([
        "container",
        "inspect",
        "--format",
        "{{.HostConfig.Memory}}|{{.State.Running}}",
        container,
      ]);
      assert.equal(appliedLimits.stdout.trim(), `${256 * 1024 * 1024}|true`);
    });

    await t.test("cleanupOrphans removes orphan own containers but keeps the shared one", async () => {
      await manager.remove(workspaceId, docker).catch(() => {});
      const ownId = `cleanup-own-${process.pid}-${Date.now()}`;
      const ownContainer = containerName(ownId);
      const ownVolume = volumeName(ownId);
      try {
        await manager.ensure(
          { id: ownId, cwd: worktreeDir },
          { docker, settings: { ...settings, dockerPath } },
        );
        const ownExists = await docker.run(["container", "inspect", "--format", "{{.Name}}", ownContainer]);
        assert.equal(ownExists.exitCode, 0, ownExists.stderr);
        const ownCleanup = await manager.cleanupOrphans(
          async (id) => (id === ownId ? { status: "missing" } : { status: "active" }),
          docker,
          async () => ({ status: "active" }),
        );
        assert.ok(ownCleanup.removedContainers.includes(ownContainer));
        assert.ok(ownCleanup.removedVolumes.includes(ownVolume));
        assert.notEqual(
          (await docker.run(["container", "inspect", "--format", "{{.Name}}", ownContainer])).exitCode,
          0,
        );
        assert.notEqual(
          (await docker.run(["volume", "inspect", ownVolume])).exitCode,
          0,
        );
      } finally {
        await docker.run(["container", "rm", "-f", ownContainer]).catch(() => {});
        await docker.run(["volume", "rm", ownVolume]).catch(() => {});
      }

      const sharedContainer = sharedContainerName(paseoHomeLabel(paseoHome));
      const sharedVolume = sharedVolumeName(paseoHomeLabel(paseoHome));
      const sharedSettings = {
        ...settings,
        dockerPath,
        shared: { folders: [await realpath(repoDir)] },
      };
      const target = resolveContainerTarget(
        {
          id: `cleanup-member-${process.pid}-${Date.now()}`,
          cwd: repoDir,
          metadata: { "container-workspaces.container": { mode: "shared" } },
        },
        {
          settings: sharedSettings,
          mode: "shared",
          worktreesRoot: join(paseoHome, "worktrees"),
          sharedFolders: sharedSettings.shared.folders,
          paseoHome,
          paseoHomeHash: paseoHomeLabel(paseoHome),
        },
      );
      try {
        await manager.ensureTarget(target, { docker, settings: sharedSettings });
        const sharedExists = await docker.run([
          "container",
          "inspect",
          "--format",
          "{{.Name}}",
          sharedContainer,
        ]);
        assert.equal(sharedExists.exitCode, 0, sharedExists.stderr);
        const sharedCleanup = await manager.cleanupOrphans(
          async () => ({ status: "active" }),
          docker,
          async () => ({ status: "missing" }),
        );
        assert.ok(!sharedCleanup.removedContainers.includes(sharedContainer));
        assert.ok(!sharedCleanup.removedVolumes.includes(sharedVolume));
        assert.equal(
          (await docker.run(["container", "inspect", "--format", "{{.Name}}", sharedContainer]))
            .exitCode,
          0,
        );
        assert.equal(
          (await docker.run(["volume", "inspect", sharedVolume])).exitCode,
          0,
        );
      } finally {
        await docker.run(["container", "rm", "-f", sharedContainer]).catch(() => {});
        await docker.run(["volume", "rm", sharedVolume]).catch(() => {});
      }
    });
  } finally {
    await manager.remove(workspaceId, docker).catch(() => {});
    await docker.run(["container", "rm", "-f", container]).catch(() => {});
    await docker.run(["volume", "rm", volume]).catch(() => {});
    if (!networkExisted) {
      const listed = await docker.run(["network", "inspect", NETWORK]).catch(() => null);
      if (listed?.exitCode === 0) {
        const labels = await docker.run([
          "network",
          "inspect",
          "--format",
          "{{index .Labels \"dev.paseo.container-workspaces\"}}",
          NETWORK,
        ]);
        if (labels.exitCode === 0 && labels.stdout.trim() === "1") {
          await docker.run(["network", "rm", NETWORK]).catch(() => {});
        }
      }
    }
    await unlink(hostCwdFile).catch(() => {});
    await unlink(hostDecoyFile).catch(() => {});
    await rm(tempRoot, { recursive: true, force: true }).catch(() => {});
  }
});

test("maven image PATH works from terminals, scripts and agent commands", async () => {
  const dockerPath = findDockerPath(process.env.DOCKER_PATH);
  const docker = new DockerCli(dockerPath);
  const image = "maven:3-eclipse-temurin-21";
  const inspected = await docker.run(["image", "inspect", image]);
  assert.equal(inspected.exitCode, 0, `image ${image} must already be present locally`);
  const before = await docker.run(["network", "inspect", NETWORK]);
  const networkExisted = before.exitCode === 0;
  const workspaceId = `test-maven-${process.pid}-${Date.now()}`;
  const container = containerName(workspaceId);
  const volume = volumeName(workspaceId);
  const tempRoot = await mkdtemp(join(tmpdir(), "paseo-cw-maven-test-"));
  const paseoHome = join(tempRoot, "paseo");
  const manager = new ContainerManager({ downloads: allowAllDownloads, log: () => {}, paseoHome });
  const dataDir = join(tempRoot, "plugin-data");
  const workspaceDir = join(tempRoot, "workspace");
  const scripts = writeLaunchScriptsSync(dataDir);
  const mavenSettings = { ...settings, image, dockerPath };
  try {
    await mkdir(workspaceDir, { recursive: true });
    const realWorkspaceDir = await realpath(workspaceDir);
    const result = await manager.ensure(
      { id: workspaceId, cwd: realWorkspaceDir },
      { docker, settings: mavenSettings },
    );
    assert.equal(result.created, true);
    assert.deepEqual(result.missingTools, []);

    const envPath = await docker.run([
      "container",
      "inspect",
      "--format",
      "{{range .Config.Env}}{{println .}}{{end}}",
      container,
    ]);
    assert.equal(envPath.exitCode, 0, envPath.stderr);
    assert.match(envPath.stdout, /^PATH=.*\/opt\/java\/openjdk\/bin/m);

    const named = await docker.run([
      "exec",
      container,
      "bash",
      "-c",
      'test "$(whoami)" = "$USER" && getent passwd "$(id -u)"',
    ]);
    assert.equal(named.exitCode, 0, named.stderr);
    assert.match(named.stdout, /:\/var\/tmp:/);

    const check = `java -version 2>&1 && mvn -version 2>&1 && bash -lc 'java -version 2>&1 && mvn -version 2>&1'`;
    const assertTools = (output: string) => {
      assert.match(output, /(?:openjdk|java) version/i);
      assert.match(output, /Apache Maven/i);
      assert.equal((output.match(/Apache Maven/g) ?? []).length, 2, output);
    };

    const command = spawnSync(
      scripts.command,
      [
        ...commandArgs(dockerPath, container, workspaceId, realWorkspaceDir),
        "bash",
        "-c",
        check,
      ],
      { encoding: "utf8", env: dockerBaseEnv(), timeout: 60000 },
    );
    assert.equal(command.status, 0, command.stderr);
    assertTools(`${command.stdout}\n${command.stderr}`);

    const agent = spawnSync(
      scripts.bash,
      ["-c", check],
      {
        cwd: realWorkspaceDir,
        encoding: "utf8",
        env: cleanEnv({
          PASEO_CW_DOCKER: dockerPath,
          PASEO_CW_CONTAINER: container,
          PASEO_CW_WORKSPACE: workspaceId,
          PASEO_CW_HARNESS: "claude",
          PASEO_CW_ENV_NAMES: "",
        }),
        timeout: 60000,
      },
    );
    assert.equal(agent.status, 0, agent.stderr);
    assertTools(`${agent.stdout}\n${agent.stderr}`);

    const terminal = await runTerminalOverPty(
      scripts.terminal,
      [dockerPath, container, workspaceId, realWorkspaceDir, "0", "/bin/false"],
      dockerBaseEnv({ TERM: "xterm-256color", PASEO_CW_TERMINAL_SHELL: "bash" }),
      `java -version 2>&1 && mvn -version 2>&1 && bash -lc 'java -version 2>&1 && mvn -version 2>&1'`,
    );
    assert.equal(terminal.status, 0, `terminal status; output: ${JSON.stringify(terminal.output)}`);
    assertTools(terminal.output);

    await docker.runOrThrow([
      "exec",
      container,
      "sh",
      "-c",
      `printf 'export PATH="$HOME/custom-bin:$PATH"\\n' >> "$HOME/.bashrc"`,
    ]);
    const customPathTerminal = await runTerminalOverPty(
      scripts.terminal,
      [dockerPath, container, workspaceId, realWorkspaceDir, "0", "/bin/false"],
      dockerBaseEnv({ TERM: "xterm-256color", PASEO_CW_TERMINAL_SHELL: "bash" }),
      `case ":$PATH:" in *:/var/tmp/custom-bin:*) echo CUSTOM_PATH_OK;; *) echo CUSTOM_PATH_MISSING;; esac`,
    );
    assert.equal(
      customPathTerminal.status,
      0,
      `terminal status; output: ${JSON.stringify(customPathTerminal.output)}`,
    );
    assert.match(customPathTerminal.output, /CUSTOM_PATH_OK/);

    await docker.runOrThrow([
      "exec",
      container,
      "sh",
      "-c",
      `printf '\\nexport PASEO_CW_PROFILE_SURVIVED=yes\\n' >> "$HOME/.bash_profile"`,
    ]);
    await docker.runOrThrow(["rm", "-f", container]);
    const recreated = await manager.ensure(
      { id: workspaceId, cwd: realWorkspaceDir },
      { docker, settings: mavenSettings },
    );
    assert.equal(recreated.created, true);
    const profile = await docker.run([
      "exec",
      container,
      "bash",
      "-lc",
      `printf 'PROFILE_SURVIVED=%s\\n' "\${PASEO_CW_PROFILE_SURVIVED-}"`,
    ]);
    assert.equal(profile.exitCode, 0, profile.stderr);
    assert.match(profile.stdout, /PROFILE_SURVIVED=yes/);
    const loginJava = await docker.run(["exec", container, "bash", "-lc", "command -v java"]);
    assert.equal(loginJava.exitCode, 0, loginJava.stderr);
    assert.match(loginJava.stdout, /\/opt\/java\/openjdk\/bin\/java/);
  } finally {
    await manager.remove(workspaceId, docker).catch(() => {});
    await docker.run(["container", "rm", "-f", container]).catch(() => {});
    await docker.run(["volume", "rm", volume]).catch(() => {});
    if (!networkExisted) {
      const listed = await docker.run(["network", "inspect", NETWORK]).catch(() => null);
      if (listed?.exitCode === 0) {
        const labels = await docker.run([
          "network",
          "inspect",
          "--format",
          "{{index .Labels \"dev.paseo.container-workspaces\"}}",
          NETWORK,
        ]);
        if (labels.exitCode === 0 && labels.stdout.trim() === "1") {
          await docker.run(["network", "rm", NETWORK]).catch(() => {});
        }
      }
    }
    await rm(tempRoot, { recursive: true, force: true }).catch(() => {});
  }
});

test("real Docker: an image without bash or sh is recognised", async () => {
  const docker = new DockerCli(findDockerPath(""));
  const dir = await realpath(await mkdtemp(join(tmpdir(), "paseo-cw-docker-")));
  const id = `cw-test-tools-${process.pid}`;
  const source = `paseo-cw-test-source-${process.pid}`;
  const images = ["bash", "sh"].map((tool) => ({ tool, image: `paseo-cw-test-no-${tool}:${process.pid}` }));
  const manager = new ContainerManager({
    downloads: allowAllDownloads,
    paseoHome: join(dir, "paseo"),
    failureDir: join(dir, "failures"),
    log: () => {},
  });
  try {
    for (const { tool, image } of images) {
      // Made from the local default image, so nothing is downloaded or built.
      await docker.runOrThrow(["run", "--name", source, "--user", "0", "--network", "none",
        "--memory", "256m", DEFAULT_IMAGE, "rm", "-f", `/bin/${tool}`, `/usr/bin/${tool}`]);
      await docker.runOrThrow(["commit", source, image]);
      await docker.runOrThrow(["rm", source]);
      await assert.rejects(
        manager.ensure({ id, cwd: dir }, { docker, settings: { ...settings, image } }),
        new RegExp(`has no ${tool}\\.`),
      );
    }
    assert.equal((await docker.run(["container", "inspect", containerName(id)])).exitCode, 1);

    // A container that got stuck before this check counts as having nothing running.
    await docker.runOrThrow(["run", "-d", "--name", source, "--memory", "256m", "--network", "none",
      images[0]!.image, "sleep", "infinity"]);
    assert.deepEqual(await listContainerProcesses(docker, source), []);
  } finally {
    await docker.run(["rm", "-f", source, containerName(id)]);
    for (const { image } of images) await docker.run(["rmi", image]);
    await docker.run(["volume", "rm", volumeName(id)]);
    await rm(dir, { recursive: true, force: true });
  }
});

test("real Docker: a change that docker run refuses keeps the previous container", async (t) => {
  const docker = new DockerCli(findDockerPath(undefined));
  const other = "mcr.microsoft.com/devcontainers/base:trixie";
  const present = async (image: string) =>
    (await docker.run(["image", "inspect", image])).exitCode === 0;
  if (!(await present(DEFAULT_IMAGE)) || !(await present(other))) {
    t.skip("the images are not on this machine");
    return;
  }
  const root = await realpath(await mkdtemp(join(tmpdir(), "paseo-cw-refused-")));
  const id = `refused-${process.pid}-${Date.now()}`;
  const workspace = { id, cwd: join(root, "ws") };
  await mkdir(workspace.cwd);
  const manager = new ContainerManager({
    downloads: allowAllDownloads,
    paseoHome: join(root, "paseo"),
    failureDir: join(root, "failures"),
    log: () => {},
  });
  const inspectId = async () =>
    (await docker.run(["container", "inspect", "--format", "{{.Id}} {{.State.Running}}", containerName(id)]))
      .stdout.trim();
  try {
    const first = { ...settings, memory: "512m" };
    await manager.ensure(workspace, { docker, settings: first });
    const before = await inspectId();
    // More CPUs than any machine has, together with a new image.
    const result = await manager.ensure(workspace, {
      docker,
      settings: { ...first, cpus: 4096, image: other },
    });
    assert.equal(result.pending, true);
    assert.match(result.pendingReason ?? "", /CPU/i);
    assert.equal(await inspectId(), before);
    const all = await docker.run(["ps", "-a", "--filter", `label=${WORKSPACE_LABEL}=${id}`, "--format", "{{.Names}}"]);
    assert.equal(all.stdout.trim(), containerName(id));
  } finally {
    await docker.run(["rm", "-f", containerName(id), `${containerName(id)}-previous`]);
    await docker.run(["volume", "rm", volumeName(id)]);
    await rm(root, { recursive: true, force: true });
  }
});

test("real Docker: a new Codex version replaces the exec-server once nothing is connected", async (t) => {
  const docker = new DockerCli(findDockerPath(undefined));
  if ((await docker.run(["image", "inspect", DEFAULT_IMAGE])).exitCode !== 0) {
    t.skip("the image is not on this machine");
    return;
  }
  const name = `paseo-cw-test-codex-${process.pid}`;
  const port = 7777;
  const run = async (script: string) =>
    (await docker.runOrThrow(["exec", name, "bash", "-c", script])).trim();
  try {
    await docker.runOrThrow(["run", "-d", "--init", "--name", name, "--memory", "256m",
      "--network", "none", DEFAULT_IMAGE, "sleep", "infinity"]);
    // Stand-ins for two Codex versions: each listens and records that it started.
    for (const version of ["1", "2"]) {
      await run(`mkdir -p /tmp/v${version} && printf '%s\\n' '#!/usr/bin/env node' 'require("fs").appendFileSync("/tmp/started", "${version}");' 'require("net").createServer(() => {}).listen(${port});' > /tmp/v${version}/codex && chmod +x /tmp/v${version}/codex`);
    }
    const use = (version: string) =>
      ensureExecServerRunning(docker, name, `/tmp/v${version}/codex`, port);
    await use("1");
    await use("1");
    // An agent in the middle of a turn: the old server stays.
    await docker.runOrThrow(["exec", "-d", name, "bash", "-c", `exec 3<>/dev/tcp/127.0.0.1/${port}; sleep 30 # agent`]);
    await sleep(500);
    await use("2");
    assert.equal(await run("cat /tmp/started"), "1");
    await run("pkill -f 'sleep 30'");
    await sleep(500);
    await use("2");
    assert.equal(await run("cat /tmp/started"), "12");
  } finally {
    await docker.run(["rm", "-f", name]);
  }
});
