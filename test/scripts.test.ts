import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtemp, mkdir, open, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BASH_FINISHED_SNIPPET,
  LAUNCH_SCRIPTS,
  writeLaunchScriptsSync,
  ZSH_FINISHED_SNIPPET,
} from "../server/scripts";

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "paseo-cw-scripts-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("writeLaunchScriptsSync writes three executable scripts with mode 0755", async () => {
  await withTempDir(async (dir) => {
    const paths = writeLaunchScriptsSync(dir);
    for (const [name, file] of Object.entries(paths)) {
      const info = await stat(file);
      assert.equal(info.mode & 0o777, 0o755, `${name} mode`);
      const content = await readFile(file, "utf8");
      assert.ok(content.startsWith("#!/bin/bash\n"));
      assert.equal(content, LAUNCH_SCRIPTS[name as keyof typeof LAUNCH_SCRIPTS]);
      const syntax = spawnSync("/bin/bash", ["-n", file], { encoding: "utf8" });
      assert.equal(syntax.status, 0, syntax.stderr);
    }
  });
});

test("a script that is open keeps its content when the scripts are written again", async () => {
  await withTempDir(async (dir) => {
    const bin = join(dir, "bin");
    await mkdir(bin);
    await writeFile(join(bin, "command"), "#!/bin/bash\nexit 7");
    // What bash holds while it runs the previous version of a script.
    const handle = await open(join(bin, "command"), "r");
    try {
      const paths = writeLaunchScriptsSync(dir);
      assert.equal(await handle.readFile("utf8"), "#!/bin/bash\nexit 7");
      assert.equal(await readFile(paths.command, "utf8"), LAUNCH_SCRIPTS.command);
    } finally {
      await handle.close();
    }
  });
});

test("a failed script write leaves no temporary file", async () => {
  await withTempDir(async (dir) => {
    // A folder in the way makes the rename fail.
    await mkdir(join(dir, "bin", "bash", "in-the-way"), { recursive: true });
    assert.throws(() => writeLaunchScriptsSync(dir));
    assert.deepEqual(await readdir(join(dir, "bin")), ["bash"]);
  });
});

test("shell finished snippets parse with zsh and macOS bash 3.2", async () => {
  await withTempDir(async (dir) => {
    const zshFile = join(dir, "snippet.zsh");
    const bashFile = join(dir, "snippet.bash");
    await writeFile(zshFile, ZSH_FINISHED_SNIPPET);
    await writeFile(bashFile, BASH_FINISHED_SNIPPET);
    const zsh = spawnSync("/bin/zsh", ["-n", zshFile], { encoding: "utf8" });
    assert.equal(zsh.status, 0, zsh.stderr);
    const bash = spawnSync("/bin/bash", ["-n", bashFile], { encoding: "utf8" });
    assert.equal(bash.status, 0, bash.stderr);
  });
});

function cleanEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith("PASEO_CW_") || key === "PASEO_WORKSPACE_ID") delete env[key];
  }
  return { ...env, ...extra };
}

test("the agent shell runs only Claude setup commands on the host", async () => {
  await withTempDir(async (dir) => {
    const paths = writeLaunchScriptsSync(dir);
    const claudeEnv = cleanEnv({ PASEO_CW_HARNESS: "claude" });
    const envResult = spawnSync(paths.bash, ["-c", "env"], { encoding: "utf8", env: claudeEnv });
    assert.equal(envResult.status, 0, envResult.stderr);
    assert.match(envResult.stdout, /HOME=/);

    const snapshot = spawnSync(
      paths.bash,
      [
        "-c",
        "  \\builtin echo '--- claude-code-snapshot-started ---' && echo snapshot-ok",
      ],
      { encoding: "utf8", env: claudeEnv },
    );
    assert.equal(snapshot.status, 0, snapshot.stderr);
    assert.match(snapshot.stdout, /snapshot-ok/);

    const nonClaudeEnv = spawnSync(paths.bash, ["-c", "env"], {
      encoding: "utf8",
      env: cleanEnv({ PASEO_CW_HARNESS: "opencode" }),
    });
    assert.equal(nonClaudeEnv.status, 125);
    assert.match(nonClaudeEnv.stderr, /refusing to run on the host/);
    assert.doesNotMatch(nonClaudeEnv.stdout, /HOME=/);

    const markerElsewhere = spawnSync(
      paths.bash,
      ["-c", "echo claude-code-snapshot-started"],
      { encoding: "utf8", env: claudeEnv },
    );
    assert.equal(markerElsewhere.status, 125);
    assert.match(markerElsewhere.stderr, /refusing to run on the host/);

    const paddedEnv = spawnSync(paths.bash, ["-c", "env "], {
      encoding: "utf8",
      env: claudeEnv,
    });
    assert.equal(paddedEnv.status, 125);
    assert.match(paddedEnv.stderr, /refusing to run on the host/);
  });
});

test("the agent shell refuses commands without a container configuration", async () => {
  await withTempDir(async (dir) => {
    const paths = writeLaunchScriptsSync(dir);
    const marker = join(dir, "marker");
    const env = { ...process.env };
    for (const key of Object.keys(env)) {
      if (key.startsWith("PASEO_CW_")) delete env[key];
    }
    const result = spawnSync(paths.bash, ["-c", `touch ${marker}`], {
      encoding: "utf8",
      env,
    });
    assert.equal(result.status, 125);
    assert.match(result.stderr, /refusing to run on the host/);
    const exists = await stat(marker).then(
      () => true,
      () => false,
    );
    assert.equal(exists, false);
  });
});

test("the command script refuses a missing container without running the command on the host", async () => {
  await withTempDir(async (dir) => {
    const paths = writeLaunchScriptsSync(dir);
    const marker = join(dir, "marker");
    const fakeDocker = join(dir, "fake-docker");
    await writeFile(
      fakeDocker,
      `#!/bin/bash
if [ "$1" = "container" ] && [ "$2" = "inspect" ]; then
  printf 'Error response from daemon: No such container: %s\\n' "$5" >&2
  exit 1
fi
exit 99
`,
      { mode: 0o755 },
    );
    const result = spawnSync(
      paths.command,
      [fakeDocker, "missing-container", "ws-1", dir, "0", "bash", "-c", `touch ${marker}`],
      {
        encoding: "utf8",
        env: { ...process.env, PASEO_CW_WAIT_SECONDS: "0" },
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
});

test("the command script rejects unknown invocations", async () => {
  await withTempDir(async (dir) => {
    const paths = writeLaunchScriptsSync(dir);
    const result = spawnSync(
      paths.command,
      ["/bin/false", "container", "ws-1", dir, "0", "sh", "-c", "true"],
      { encoding: "utf8" },
    );
    assert.equal(result.status, 125);
    assert.match(result.stderr, /expected bash -c/);
  });
});

test("the terminal script rejects invalid arguments", async () => {
  await withTempDir(async (dir) => {
    const paths = writeLaunchScriptsSync(dir);
    await mkdir(join(dir, "unused"));
    const result = spawnSync(paths.terminal, ["only-one-arg"], { encoding: "utf8" });
    assert.equal(result.status, 125);
    assert.match(result.stderr, /invalid terminal wrapper arguments/);
  });
});

test("launch scripts do not wildcard-forward PASEO_* variables", async () => {
  for (const content of Object.values(LAUNCH_SCRIPTS)) {
    assert.doesNotMatch(content, /add_paseo_env/);
    assert.doesNotMatch(content, /compgen -e/);
  }
});

test("the agent shell forwards only the named allowed variables", async () => {
  await withTempDir(async (dir) => {
    const paths = writeLaunchScriptsSync(dir);
    const log = join(dir, "docker-args");
    const fakeDocker = join(dir, "fake-docker");
    await writeFile(
      fakeDocker,
      `#!/bin/bash
if [ "$1" = "container" ] && [ "$2" = "inspect" ]; then
  printf 'true\n'
  exit 0
fi
if [ "$1" = "exec" ]; then
  printf '%s\n' "$@" > "${log}"
  exit 0
fi
exit 99
`,
      { mode: 0o755 },
    );
    const env = cleanEnv({
      PASEO_CW_DOCKER: fakeDocker,
      PASEO_CW_CONTAINER: "container",
      PASEO_CW_WORKSPACE: "ws-1",
      PASEO_CW_HARNESS: "claude",
      PASEO_CW_ENV_NAMES:
        "PASEO_AGENT_ID\nPASEO_AGENT_CWD\nPASEO_WORKSPACE_ID\nCLAUDECODE",
      PASEO_AGENT_ID: "agent-1",
      PASEO_AGENT_CWD: dir,
      CLAUDECODE: "1",
      PASEO_SECRET: "must-not-leak",
      OTHER_SECRET: "must-not-leak",
    });
    const result = spawnSync(paths.bash, ["-c", "true"], {
      cwd: dir,
      encoding: "utf8",
      env,
    });
    assert.equal(result.status, 0, result.stderr);
    const args = (await readFile(log, "utf8")).split("\n");
    assert.ok(args.includes("PASEO_AGENT_ID"));
    assert.ok(args.includes("PASEO_AGENT_CWD"));
    assert.ok(args.includes("CLAUDECODE"));
    assert.ok(!args.includes("PASEO_WORKSPACE_ID"));
    assert.ok(!args.includes("PASEO_SECRET"));
    assert.ok(!args.includes("OTHER_SECRET"));
    assert.ok(!args.includes("PASEO_CW_DOCKER"));
  });
});

test("launch scripts start a stopped container once and wait for it", async () => {
  await withTempDir(async (dir) => {
    const paths = writeLaunchScriptsSync(dir);
    const state = join(dir, "state");
    const log = join(dir, "log");
    await writeFile(state, "false\n");
    const fakeDocker = join(dir, "fake-docker");
    await writeFile(
      fakeDocker,
      `#!/bin/bash
if [ "$1" = "container" ] && [ "$2" = "inspect" ]; then
  if [ -f "${state}" ]; then cat "${state}"; exit 0; fi
  printf 'Error response from daemon: No such container: %s\n' "$5" >&2
  exit 1
fi
if [ "$1" = "start" ]; then
  printf 'start\n' >> "${log}"
  printf 'true\n' > "${state}"
  exit 0
fi
if [ "$1" = "exec" ]; then
  printf 'exec\n' >> "${log}"
  exit 0
fi
exit 99
`,
      { mode: 0o755 },
    );
    const result = spawnSync(
      paths.command,
      [fakeDocker, "stopped-container", "ws-1", dir, "0", "bash", "-c", "true"],
      { encoding: "utf8", env: { ...process.env, PASEO_CW_WAIT_SECONDS: "3" } },
    );
    assert.equal(result.status, 0, result.stderr);
    const calls = (await readFile(log, "utf8")).trim().split("\n");
    assert.deepEqual(calls, ["start", "exec"]);
  });
});

test("launch scripts print a recorded preparation failure and fail immediately", async () => {
  await withTempDir(async (dir) => {
    const paths = writeLaunchScriptsSync(dir);
    const failure = join(dir, "failure");
    const log = join(dir, "docker-called");
    await writeFile(failure, "pull access denied for bad-image\n");
    const fakeDocker = join(dir, "fake-docker");
    await writeFile(
      fakeDocker,
      `#!/bin/bash
printf '%s\n' "$@" >> "${log}"
if [ "$1" = "container" ] && [ "$2" = "inspect" ]; then
  printf 'Error response from daemon: No such container: %s\n' "$5" >&2
  exit 1
fi
exit 0
`,
      { mode: 0o755 },
    );
    const result = spawnSync(
      paths.command,
      [fakeDocker, "container", "ws-1", dir, "0", "bash", "-c", "true"],
      {
        encoding: "utf8",
        timeout: 2000,
        env: {
          ...process.env,
          PASEO_CW_WAIT_SECONDS: "10",
          PASEO_CW_FAILURE_FILE: failure,
        },
      },
    );
    assert.equal(result.status, 125);
    assert.match(result.stderr, /preparation failed/);
    assert.match(result.stderr, /pull access denied for bad-image/);
    // Only a look at the container: nothing is started or run.
    assert.deepEqual((await readFile(log, "utf8")).split("\n").slice(0, 2), ["container", "inspect"]);
    assert.equal((await readFile(log, "utf8")).match(/^(start|exec)$/gm), null);
  });
});

test("launch scripts notice a preparation failure that appears while waiting", async () => {
  await withTempDir(async (dir) => {
    const paths = writeLaunchScriptsSync(dir);
    const failure = join(dir, "failure");
    const fakeDocker = join(dir, "fake-docker");
    await writeFile(
      fakeDocker,
      `#!/bin/bash
if [ "$1" = "container" ] && [ "$2" = "inspect" ]; then
  printf 'Error response from daemon: No such container: %s\n' "$5" >&2
  exit 1
fi
exit 0
`,
      { mode: 0o755 },
    );
    const child = spawn(
      paths.command,
      [fakeDocker, "container", "ws-1", dir, "0", "bash", "-c", "true"],
      {
        env: {
          ...process.env,
          PASEO_CW_WAIT_SECONDS: "10",
          PASEO_CW_FAILURE_FILE: failure,
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    setTimeout(() => {
      void writeFile(failure, "invalid image name\n");
    }, 200);
    const exitCode = await Promise.race([
      new Promise<number | null>((resolvePromise) => child.on("close", (code) => resolvePromise(code))),
      new Promise<null>((resolvePromise) =>
        setTimeout(() => {
          child.kill("SIGKILL");
          resolvePromise(null);
        }, 3000),
      ),
    ]);
    assert.equal(exitCode, 125);
    assert.match(stderr, /invalid image name/);
  });
});

test("the agent shell copies back the cwd file from the trailing pwd -P redirect", async () => {
  await withTempDir(async (dir) => {
    const paths = writeLaunchScriptsSync(dir);
    const log = join(dir, "cat-log");
    const decoy = `/tmp/claude-cw-fake-${process.pid}-decoy-cwd`;
    const real = `/tmp/claude-cw-fake-${process.pid}-real-cwd`;
    await rm(decoy, { force: true });
    await rm(real, { force: true });
    const fakeDocker = join(dir, "fake-docker");
    await writeFile(
      fakeDocker,
      `#!/bin/bash
if [ "$1" = "container" ] && [ "$2" = "inspect" ]; then
  printf 'true\n'
  exit 0
fi
if [ "$1" = "exec" ]; then
  previous=""
  for arg in "$@"; do
    if [ "$previous" = "cat" ]; then
      printf '%s\n' "$arg" > "${log}"
      printf 'FROM_CONTAINER\n'
      exit 0
    fi
    previous="$arg"
  done
  exit 0
fi
exit 99
`,
      { mode: 0o755 },
    );
    try {
      const script = `cd ${dir} && pwd -P >| ${decoy}; cd /tmp && pwd -P >| ${real}`;
      const result = spawnSync(paths.bash, ["-c", script], {
        cwd: dir,
        encoding: "utf8",
        env: cleanEnv({
          PASEO_CW_DOCKER: fakeDocker,
          PASEO_CW_CONTAINER: "container",
          PASEO_CW_WORKSPACE: "ws-1",
          PASEO_CW_HARNESS: "claude",
          PASEO_CW_ENV_NAMES: "",
        }),
      });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(await readFile(log, "utf8").then((text) => text.trim()), real);
      assert.equal(await readFile(real, "utf8"), "FROM_CONTAINER\n");
      assert.equal(
        await stat(decoy).then(
          () => true,
          () => false,
        ),
        false,
      );
    } finally {
      await rm(decoy, { force: true });
      await rm(real, { force: true });
    }
  });
});

test("launch scripts wait through an image download instead of failing", async () => {
  await withTempDir(async (dir) => {
    const paths = writeLaunchScriptsSync(dir);
    const failure = join(dir, "failure");
    const ready = join(dir, "ready");
    const log = join(dir, "log");
    await writeFile(failure, "workspace: ws-1\ndownloading: maven:3-eclipse-temurin-21\n");
    const fakeDocker = join(dir, "fake-docker");
    await writeFile(
      fakeDocker,
      `#!/bin/bash
if [ "$1" = "container" ] && [ "$2" = "inspect" ]; then
  if [ -f "${ready}" ]; then printf 'true\\n'; exit 0; fi
  printf 'Error response from daemon: No such container: %s\\n' "$5" >&2
  exit 1
fi
if [ "$1" = "exec" ]; then
  printf 'exec\\n' >> "${log}"
  exit 0
fi
exit 99
`,
      { mode: 0o755 },
    );
    const child = spawn(
      paths.command,
      [fakeDocker, "container", "ws-1", dir, "0", "bash", "-c", "true"],
      {
        env: {
          ...process.env,
          PASEO_CW_WAIT_SECONDS: "5",
          PASEO_CW_FAILURE_FILE: failure,
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let stderr = "";
    let released = false;
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
      if (!released && stderr.includes("Downloading image...")) {
        released = true;
        void writeFile(ready, "1\n").then(() => writeFile(failure, ""));
      }
    });
    await new Promise<void>((resolvePromise) => {
      const check = () => {
        if (released) resolvePromise();
        else setTimeout(check, 10);
      };
      check();
    });
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 50));
    const exitCode = await new Promise<number | null>((resolvePromise) => {
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        resolvePromise(null);
      }, 5000);
      child.on("close", (code) => {
        clearTimeout(timer);
        resolvePromise(code);
      });
    });
    assert.equal(exitCode, 0, stderr);
    assert.match(stderr, /Downloading image\.\.\./);
    assert.doesNotMatch(stderr, /preparation failed/);
  });
});

test("launch scripts wait through a Dockerfile build with progress", async () => {
  await withTempDir(async (dir) => {
    const paths = writeLaunchScriptsSync(dir);
    const failure = join(dir, "failure");
    const ready = join(dir, "ready");
    const log = join(dir, "log");
    await writeFile(failure, "workspace: ws-1\nprogress: Building image...\n");
    const fakeDocker = join(dir, "fake-docker");
    await writeFile(
      fakeDocker,
      `#!/bin/bash
if [ "$1" = "container" ] && [ "$2" = "inspect" ]; then
  if [ -f "${ready}" ]; then printf 'true\\n'; exit 0; fi
  printf 'Error response from daemon: No such container: %s\\n' "$5" >&2
  exit 1
fi
if [ "$1" = "exec" ]; then
  printf 'exec\\n' >> "${log}"
  exit 0
fi
exit 99
`,
      { mode: 0o755 },
    );
    const child = spawn(
      paths.command,
      [fakeDocker, "container", "ws-1", dir, "0", "bash", "-c", "true"],
      {
        env: {
          ...process.env,
          PASEO_CW_WAIT_SECONDS: "5",
          PASEO_CW_FAILURE_FILE: failure,
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let stderr = "";
    let released = false;
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
      if (!released && stderr.includes("Building image...")) {
        released = true;
        void writeFile(ready, "1\n").then(() => writeFile(failure, ""));
      }
    });
    await new Promise<void>((resolvePromise) => {
      const check = () => {
        if (released) resolvePromise();
        else setTimeout(check, 10);
      };
      check();
    });
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 50));
    const exitCode = await new Promise<number | null>((resolvePromise) => {
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        resolvePromise(null);
      }, 5000);
      child.on("close", (code) => {
        clearTimeout(timer);
        resolvePromise(code);
      });
    });
    assert.equal(exitCode, 0, stderr);
    assert.match(stderr, /Building image\.\.\./);
    assert.doesNotMatch(stderr, /preparation failed/);
  });
});

test("the terminal script waits through an image download too", async () => {
  await withTempDir(async (dir) => {
    const paths = writeLaunchScriptsSync(dir);
    const failure = join(dir, "failure");
    const ready = join(dir, "ready");
    const log = join(dir, "log");
    await writeFile(failure, "workspace: ws-1\ndownloading: maven:3-eclipse-temurin-21\n");
    const fakeDocker = join(dir, "fake-docker");
    await writeFile(
      fakeDocker,
      `#!/bin/bash
if [ "$1" = "container" ] && [ "$2" = "inspect" ]; then
  if [ -f "${ready}" ]; then printf 'true\\n'; exit 0; fi
  printf 'Error response from daemon: No such container: %s\\n' "$5" >&2
  exit 1
fi
if [ "$1" = "exec" ]; then
  printf 'exec\\n' >> "${log}"
  exit 0
fi
exit 99
`,
      { mode: 0o755 },
    );
    const child = spawn(
      paths.terminal,
      [fakeDocker, "container", "ws-1", dir, "0"],
      {
        env: {
          ...process.env,
          PASEO_CW_WAIT_SECONDS: "5",
          PASEO_CW_FAILURE_FILE: failure,
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let stderr = "";
    let released = false;
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
      if (!released && stderr.includes("Downloading image...")) {
        released = true;
        void writeFile(ready, "1\n").then(() => writeFile(failure, ""));
      }
    });
    await new Promise<void>((resolvePromise) => {
      const check = () => {
        if (released) resolvePromise();
        else setTimeout(check, 10);
      };
      check();
    });
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 50));
    const exitCode = await new Promise<number | null>((resolvePromise) => {
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        resolvePromise(null);
      }, 5000);
      child.on("close", (code) => {
        clearTimeout(timer);
        resolvePromise(code);
      });
    });
    assert.equal(exitCode, 0, stderr);
    assert.match(stderr, /Downloading image\.\.\./);
  });
});

test("a refused download message fails the launch without running on the host", async () => {
  await withTempDir(async (dir) => {
    const paths = writeLaunchScriptsSync(dir);
    const failure = join(dir, "failure");
    const marker = join(dir, "host-marker");
    await writeFile(
      failure,
      'workspace: ws-1\nImage "maven:3-eclipse-temurin-21" is not on this machine. Open the Container button in this workspace and press Download image.\n',
    );
    const fakeDocker = join(dir, "fake-docker");
    await writeFile(
      fakeDocker,
      `#!/bin/bash
if [ "$1" = "container" ] && [ "$2" = "inspect" ]; then
  printf 'Error response from daemon: No such container: %s\\n' "$5" >&2
  exit 1
fi
exit 99
`,
      { mode: 0o755 },
    );
    const command = spawnSync(
      paths.command,
      [fakeDocker, "container", "ws-1", dir, "0", "bash", "-c", `touch ${marker}`],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          PASEO_CW_WAIT_SECONDS: "2",
          PASEO_CW_FAILURE_FILE: failure,
        },
      },
    );
    assert.equal(command.status, 125);
    assert.match(
      command.stderr,
      /Image "maven:3-eclipse-temurin-21" is not on this machine\. Open the Container button in this workspace and press Download image\./,
    );
    assert.equal(
      await stat(marker).then(
        () => true,
        () => false,
      ),
      false,
    );

    const agent = spawnSync(paths.bash, ["-c", `touch ${marker}`], {
      cwd: dir,
      encoding: "utf8",
      env: cleanEnv({
        PASEO_CW_DOCKER: fakeDocker,
        PASEO_CW_CONTAINER: "container",
        PASEO_CW_WORKSPACE: "ws-1",
        PASEO_CW_HARNESS: "claude",
        PASEO_CW_ENV_NAMES: "",
        PASEO_CW_FAILURE_FILE: failure,
      }),
    });
    assert.equal(agent.status, 125);
    assert.match(
      agent.stderr,
      /Image "maven:3-eclipse-temurin-21" is not on this machine\. Open the Container button in this workspace and press Download image\./,
    );
    assert.equal(
      await stat(marker).then(
        () => true,
        () => false,
      ),
      false,
    );
  });
});

test("a terminal that cannot start stays open until Enter is pressed", async () => {
  await withTempDir(async (dir) => {
    const paths = writeLaunchScriptsSync(dir);
    const failure = join(dir, "failure");
    await writeFile(failure, 'workspace: ws-1\nImage "x" is not on this machine.\n');
    const child = spawn(
      "python3",
      [join(import.meta.dirname, "pty-driver.py"), paths.terminal, "/bin/echo", "container", "ws-1", dir, "0"],
      { env: { ...process.env, PASEO_CW_FAILURE_FILE: failure }, stdio: ["pipe", "pipe", "pipe"] },
    );
    let output = "";
    let exited = false;
    const closed = new Promise<void>((resolvePromise) => {
      child.on("close", () => {
        exited = true;
        resolvePromise();
      });
    });
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      output += chunk;
    });
    const deadline = Date.now() + 5000;
    while (!output.includes("Press Enter") && Date.now() < deadline) {
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 20));
    }
    assert.match(output, /is not on this machine/);
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 200));
    assert.equal(exited, false);
    child.stdin.write("\n");
    await closed;
  });
});

test("a failure file counts only when the container cannot be used", async () => {
  await withTempDir(async (dir) => {
    const paths = writeLaunchScriptsSync(dir);
    const failure = join(dir, "container.txt");
    const log = join(dir, "calls");
    const fakeDocker = join(dir, "fake-docker");
    await writeFile(
      fakeDocker,
      `#!/bin/bash
echo "$1" >> ${log}
if [ "$1" = "container" ]; then echo true; else echo RAN; fi
`,
      { mode: 0o755 },
    );
    const run = () =>
      spawnSync(paths.command, [fakeDocker, "container", "ws-1", dir, "0", "bash", "-c", "true"], {
        encoding: "utf8",
        timeout: 20000,
        env: { ...process.env, PASEO_CW_WAIT_SECONDS: "1", PASEO_CW_FAILURE_FILE: failure },
      });

    await writeFile(failure, "workspace: ws-1\nDocker inspect timed out\n");
    const running = run();
    assert.equal(running.status, 0, running.stderr);
    assert.equal(running.stdout, "RAN\n");
    assert.equal(await readFile(log, "utf8"), "container\nexec\n");

    await writeFile(failure, "workspace: ws-1\nunsafe: yes\nexists but is not managed\n");
    const unsafe = run();
    assert.equal(unsafe.status, 125);
    assert.equal(unsafe.stdout, "");
    assert.match(unsafe.stderr, /exists but is not managed/);
    assert.doesNotMatch(unsafe.stderr, /unsafe:/);

    // Half-made: `docker run` happened, the setup after it did not end.
    await rm(failure);
    await writeFile(join(dir, "container.setup"), "");
    const half = run();
    assert.equal(half.status, 125);
    assert.equal(half.stdout, "");
    assert.match(half.stderr, /still being prepared/);
  });
});
