import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CodexExecServer,
  codexPackageVersion,
  ensureCodexBinary,
  ensureExecServerRunning,
  parseCodexVersion,
  parseDockerPort,
  resolveCodexPackage,
  verifyIntegrity,
} from "../server/codex";
import { CODEX_EXEC_SERVER_PORT } from "../server/container";
import { DockerCli } from "../server/docker";
import { CODEX_NOT_ENABLED_MESSAGE, DownloadNotApprovedError } from "../server/downloads";

const allowCodex = { isCodexEnabled: async () => true };

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "paseo-cw-codex-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function sri(data: Uint8Array): string {
  return `sha512-${createHash("sha512").update(data).digest("base64")}`;
}

async function makeFakeCodexTarball(dir: string): Promise<Uint8Array> {
  const staging = join(dir, "staging");
  const packageDir = join(staging, "package");
  const binDir = join(packageDir, "vendor", "aarch64-unknown-linux-musl", "bin");
  await mkdir(binDir, { recursive: true });
  await writeFile(join(packageDir, "package.json"), JSON.stringify({ name: "@openai/codex" }));
  await writeFile(join(binDir, "codex"), "#!/bin/sh\necho codex\n", { mode: 0o755 });
  const tarball = join(dir, "codex.tgz");
  execFileSync("tar", ["-czf", tarball, "-C", staging, "package"]);
  return new Uint8Array(await readFile(tarball));
}

test("Codex version and package names", () => {
  assert.equal(parseCodexVersion("codex-cli 0.174.0\n"), "0.174.0");
  assert.equal(parseCodexVersion("codex-cli 0.175.0-alpha.1"), "0.175.0-alpha.1");
  assert.throws(() => parseCodexVersion("no version"), /Could not read/);
  assert.equal(codexPackageVersion("0.174.0", "arm64"), "0.174.0-linux-arm64");
  assert.equal(codexPackageVersion("0.174.0", "x64"), "0.174.0-linux-x64");
  assert.throws(() => codexPackageVersion("0.174.0", "ia32"), /architecture/);
});

test("Codex integrity verification uses the registry sha512 value", () => {
  const data = new TextEncoder().encode("codex-package-bytes");
  assert.equal(verifyIntegrity(data, sri(data)), true);
  assert.equal(verifyIntegrity(data, sri(new TextEncoder().encode("other"))), false);
  assert.throws(() => verifyIntegrity(data, "sha1-abc"), /Unsupported/);
});

test("resolveCodexPackage reads registry metadata", async () => {
  const integrity = sri(new TextEncoder().encode("x"));
  const requests: string[] = [];
  const fetchImpl = (async (url: string | URL | Request) => {
    requests.push(String(url));
    return new Response(
      JSON.stringify({
        dist: { tarball: "https://example.test/codex.tgz", integrity },
      }),
    );
  }) as typeof fetch;
  const pkg = await resolveCodexPackage("0.174.0", "arm64", fetchImpl);
  assert.equal(pkg.version, "0.174.0-linux-arm64");
  assert.equal(pkg.tarballUrl, "https://example.test/codex.tgz");
  assert.equal(pkg.integrity, integrity);
  assert.match(requests[0], /registry\.npmjs\.org\/@openai%2fcodex\/0\.174\.0-linux-arm64$/);
});

test("ensureCodexBinary downloads once, verifies integrity and extracts the binary", async () => {
  await withTempDir(async (dir) => {
    const tarball = await makeFakeCodexTarball(dir);
    const integrity = sri(tarball);
    let metadataCalls = 0;
    let tarballCalls = 0;
    const fetchImpl = (async (url: string | URL | Request) => {
      if (String(url).includes("registry.npmjs.org")) {
        metadataCalls += 1;
        return new Response(
          JSON.stringify({
            dist: { tarball: "https://example.test/codex.tgz", integrity },
          }),
        );
      }
      tarballCalls += 1;
      return new Response(tarball);
    }) as typeof fetch;
    const codexDir = join(dir, "codex");
    const first = await ensureCodexBinary({
      codexDir,
      version: "0.174.0",
      arch: "arm64",
      fetchImpl,
      downloads: allowCodex,
    });
    assert.equal(first.downloaded, true);
    assert.equal(first.packageVersion, "0.174.0-linux-arm64");
    assert.match(first.binaryPath, /vendor\/aarch64-unknown-linux-musl\/bin\/codex$/);
    const content = await readFile(first.binaryPath, "utf8");
    assert.match(content, /echo codex/);
    const info = await stat(first.binaryPath);
    assert.ok((info.mode & 0o111) !== 0);
    assert.equal(metadataCalls, 1);
    assert.equal(tarballCalls, 1);

    const second = await ensureCodexBinary({
      codexDir,
      version: "0.174.0",
      arch: "arm64",
      fetchImpl,
    });
    assert.equal(second.downloaded, false);
    assert.equal(second.binaryPath, first.binaryPath);
    assert.equal(metadataCalls, 1);
    assert.equal(tarballCalls, 1);
  });
});

test("ensureCodexBinary rejects a bad integrity value and leaves no binary", async () => {
  await withTempDir(async (dir) => {
    const tarball = await makeFakeCodexTarball(dir);
    const fetchImpl = (async (url: string | URL | Request) => {
      if (String(url).includes("registry.npmjs.org")) {
        return new Response(
          JSON.stringify({
            dist: {
              tarball: "https://example.test/codex.tgz",
              integrity: sri(new TextEncoder().encode("wrong")),
            },
          }),
        );
      }
      return new Response(tarball);
    }) as typeof fetch;
    await assert.rejects(
      ensureCodexBinary({
        codexDir: join(dir, "codex"),
        version: "0.174.0",
        arch: "arm64",
        fetchImpl,
        downloads: allowCodex,
      }),
      /integrity check/,
    );
    const exists = await stat(join(dir, "codex", "0.174.0-linux-arm64")).then(
      () => true,
      () => false,
    );
    assert.equal(exists, false);
  });
});

test("parseDockerPort picks the loopback mapping", () => {
  assert.equal(parseDockerPort("127.0.0.1:54321\n"), "ws://127.0.0.1:54321");
  assert.equal(
    parseDockerPort("127.0.0.1:41000\n[::]:41000\n"),
    "ws://127.0.0.1:41000",
  );
  assert.throws(() => parseDockerPort("0.0.0.0:1234\n"), /Could not read/);
});

test("ensureExecServerRunning starts the detached server and waits for its port", async () => {
  const calls: string[][] = [];
  let started = false;
  const docker = new DockerCli("/usr/local/bin/docker", async (args) => {
    calls.push(args);
    if (args[0] === "exec" && args[1] !== "-d" && args[4]?.includes("ws://0.0.0.0:$port")) {
      return {
        stdout: "",
        stderr: "",
        exitCode: started ? 0 : 1,
      };
    }
    if (args[0] === "exec" && args[1] === "-d") {
      started = true;
      return { stdout: "", stderr: "", exitCode: 0 };
    }
    if (args[0] === "exec" && args[4]?.includes("/dev/tcp")) {
      return { stdout: "", stderr: "", exitCode: 0 };
    }
    return { stdout: "", stderr: `unexpected ${args.join(" ")}`, exitCode: 1 };
  });
  await ensureExecServerRunning(docker, "paseo-cw-x", "/codex/bin/codex", CODEX_EXEC_SERVER_PORT, 100);
  const start = calls.find((args) => args[0] === "exec" && args[1] === "-d");
  assert.ok(start);
  assert.ok(start.some((arg) => arg.includes("exec-server")));
  assert.ok(start.some((arg) => arg.includes(`ws://0.0.0.0:`)));
  assert.ok(start.includes("/codex/bin/codex"));
});

test("CodexExecServer prepare downloads, starts the server and returns the published URL", async () => {
  await withTempDir(async (dir) => {
    const tarball = await makeFakeCodexTarball(dir);
    const integrity = sri(tarball);
    const fetchImpl = (async (url: string | URL | Request) => {
      if (String(url).includes("registry.npmjs.org")) {
        return new Response(
          JSON.stringify({ dist: { tarball: "https://example.test/codex.tgz", integrity } }),
        );
      }
      return new Response(tarball);
    }) as typeof fetch;
    let started = false;
    const calls: string[][] = [];
    const docker = new DockerCli("/usr/local/bin/docker", async (args) => {
      calls.push(args);
      if (args[0] === "exec" && args[1] !== "-d" && args[4]?.includes("ws://0.0.0.0:$port")) {
        return { stdout: "", stderr: "", exitCode: started ? 0 : 1 };
      }
      if (args[0] === "exec" && args[1] === "-d") {
        started = true;
        return { stdout: "", stderr: "", exitCode: 0 };
      }
      if (args[0] === "exec" && args[4]?.includes("/dev/tcp")) {
        return { stdout: "", stderr: "", exitCode: 0 };
      }
      if (args[0] === "port") {
        return { stdout: "127.0.0.1:55001\n", stderr: "", exitCode: 0 };
      }
      return { stdout: "", stderr: `unexpected ${args.join(" ")}`, exitCode: 1 };
    });
    const service = new CodexExecServer({
      codexDir: join(dir, "codex"),
      downloads: allowCodex,
      fetchImpl,
      arch: "arm64",
      detectVersion: async () => "0.174.0",
      waitTimeoutMs: 100,
    });
    let ensured = false;
    const result = await service.prepare({
      workspace: { id: "ws-1", cwd: dir },
      containerName: "paseo-cw-x",
      docker,
      settings: {
        image: "example/image:1",
        memory: "1g",
        cpus: 2,
        dockerPath: "/usr/local/bin/docker",
        enabledByDefault: false,
        defaultMode: "own",
        turnOffBehavior: "stop" as const,
        pidsLimit: 512,
        shared: { folders: [] },
            },
      providers: {},
      ensureContainer: async () => {
        ensured = true;
      },
    });
    assert.equal(result.url, "ws://127.0.0.1:55001");
    assert.equal(ensured, true);
    assert.ok(calls.some((args) => args[0] === "port"));
  });
});

test("ensureCodexBinary refuses an unapproved download without making a request", async () => {
  await withTempDir(async (dir) => {
    let requests = 0;
    const fetchImpl = (async () => {
      requests += 1;
      return new Response("unexpected", { status: 500 });
    }) as typeof fetch;
    await assert.rejects(
      ensureCodexBinary({
        codexDir: join(dir, "codex"),
        version: "0.174.0",
        arch: "arm64",
        fetchImpl,
        downloads: { isCodexEnabled: async () => false },
      }),
      (error: unknown) => {
        assert.ok(error instanceof DownloadNotApprovedError);
        assert.equal(error.kind, "codex");
        assert.equal(error.message, CODEX_NOT_ENABLED_MESSAGE);
        return true;
      },
    );
    assert.equal(requests, 0);
    const exists = await stat(join(dir, "codex", "0.174.0-linux-arm64")).then(
      () => true,
      () => false,
    );
    assert.equal(exists, false);
  });
});

test("cached Codex needs no approval, while a new version asks unless enabled", async () => {
  await withTempDir(async (dir) => {
    const tarball = await makeFakeCodexTarball(dir);
    const integrity = sri(tarball);
    const requests: string[] = [];
    const fetchImpl = (async (url: string | URL | Request) => {
      const value = String(url);
      requests.push(value);
      if (value.includes("registry.npmjs.org")) {
        return new Response(
          JSON.stringify({ dist: { tarball: "https://example.test/codex.tgz", integrity } }),
        );
      }
      return new Response(tarball);
    }) as typeof fetch;
    const codexDir = join(dir, "codex");
    await ensureCodexBinary({
      codexDir,
      version: "0.174.0",
      arch: "arm64",
      fetchImpl,
      downloads: allowCodex,
    });
    const cached = await ensureCodexBinary({
      codexDir,
      version: "0.174.0",
      arch: "arm64",
      fetchImpl,
    });
    assert.equal(cached.downloaded, false);
    const before = requests.length;

    await assert.rejects(
      ensureCodexBinary({
        codexDir,
        version: "0.175.0",
        arch: "arm64",
        fetchImpl,
        downloads: { isCodexEnabled: async () => false },
      }),
      DownloadNotApprovedError,
    );
    assert.equal(requests.length, before);

    const next = await ensureCodexBinary({
      codexDir,
      version: "0.175.0",
      arch: "arm64",
      fetchImpl,
      downloads: allowCodex,
    });
    assert.equal(next.downloaded, true);
    assert.equal(next.packageVersion, "0.175.0-linux-arm64");
    assert.ok(requests.length > before);
  });
});

test("CodexExecServer status reports enabled, downloading and failures", async () => {
  await withTempDir(async (dir) => {
    const tarball = await makeFakeCodexTarball(dir);
    const integrity = sri(tarball);
    let enabled = false;
    let fail = true;
    const downloads = { isCodexEnabled: async () => enabled };
    const fetchImpl = (async (url: string | URL | Request) => {
      if (fail) return new Response("no", { status: 503 });
      if (String(url).includes("registry.npmjs.org")) {
        return new Response(
          JSON.stringify({ dist: { tarball: "https://example.test/codex.tgz", integrity } }),
        );
      }
      return new Response(tarball);
    }) as typeof fetch;
    const service = new CodexExecServer({
      codexDir: join(dir, "codex"),
      downloads,
      fetchImpl,
      arch: "arm64",
      detectVersion: async () => "0.174.0",
    });
    const off = await service.status({});
    assert.equal(off.enabled, false);
    assert.equal(off.downloaded, false);

    enabled = true;
    const first = await service.status({});
    assert.equal(first.enabled, true);
    assert.equal(first.version, "0.174.0");
    assert.equal(first.downloading, true);
    const deadline = Date.now() + 1000;
    let failed = await service.status({});
    while (failed.failed === null && Date.now() < deadline) {
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 10));
      failed = await service.status({});
    }
    assert.ok(failed.failed, "expected a download failure reason");

    fail = false;
    await service.startDownload({});
    let done = await service.status({});
    const readyDeadline = Date.now() + 2000;
    while (!done.downloaded && Date.now() < readyDeadline) {
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 10));
      done = await service.status({});
    }
    assert.equal(done.downloaded, true);
    assert.equal(done.failed, null);
  });
});
