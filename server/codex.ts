import { spawn } from "node:child_process";
import { createHash, timingSafeEqual } from "node:crypto";
import { chmod, mkdir, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import type { ContainerSettingsValues } from "../shared/settings";
import { CODEX_EXEC_SERVER_PORT, type ContainerWorkspace } from "./container";
import {
  CODEX_NOT_ENABLED_MESSAGE,
  DownloadNotApprovedError,
  type CodexDownloadApprovals,
} from "./downloads";
import type { DockerCli } from "./docker";

export interface CodexPackage {
  version: string;
  tarballUrl: string;
  integrity: string;
}

export interface CodexBinary {
  packageVersion: string;
  directory: string;
  binaryPath: string;
  downloaded: boolean;
}

export interface PrepareCodexInput {
  workspace: ContainerWorkspace;
  containerName: string;
  docker: DockerCli;
  settings: ContainerSettingsValues;
  providers: Record<string, unknown> | undefined;
  ensureContainer: () => Promise<void>;
}

export interface CodexRuntime {
  prepare(input: PrepareCodexInput): Promise<{ url: string }>;
}

export interface CodexStatus {
  enabled: boolean;
  version: string | null;
  packageVersion: string | null;
  downloaded: boolean;
  downloading: boolean;
  failed: string | null;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function parseCodexVersion(output: string): string {
  const match = output.match(/(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/);
  if (!match) {
    throw new Error(`Could not read the host Codex version from: ${output.trim() || "(empty output)"}`);
  }
  return match[1];
}

export function codexPackageVersion(hostVersion: string, arch: string = process.arch): string {
  if (arch !== "arm64" && arch !== "x64") {
    throw new Error(`Container Workspaces does not support Codex on host architecture "${arch}".`);
  }
  return `${hostVersion}-linux-${arch}`;
}

function providerCodexCommand(providers: Record<string, unknown> | undefined): string | null {
  const entry = providers?.codex;
  if (typeof entry !== "object" || entry === null) return null;
  const command = (entry as Record<string, unknown>).command;
  if (typeof command === "string" && command.trim()) return command.trim();
  if (Array.isArray(command)) {
    const first = command.find((part) => typeof part === "string" && part.trim());
    if (typeof first === "string") return first.trim();
  }
  return null;
}

function runCommandOutput(command: string, args: string[]): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", (error) => reject(error));
    child.on("close", (code) => {
      if (code !== 0) {
        reject(new Error(`${command} ${args.join(" ")} failed: ${(stderr || stdout).trim() || `exit code ${code}`}`));
        return;
      }
      resolvePromise(stdout || stderr);
    });
  });
}

export async function detectHostCodexVersion(
  providers?: Record<string, unknown>,
  run: (command: string, args: string[]) => Promise<string> = runCommandOutput,
): Promise<string> {
  const configured = providerCodexCommand(providers);
  const candidates = configured
    ? [configured]
    : ["codex", "/opt/homebrew/bin/codex", "/usr/local/bin/codex", "/usr/bin/codex"];
  let lastError: unknown;
  for (const command of candidates) {
    try {
      return parseCodexVersion(await run(command, ["--version"]));
    } catch (error) {
      lastError = error;
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" && configured) break;
    }
  }
  throw new Error(`Could not find the host Codex CLI: ${errorMessage(lastError)}`);
}

export async function resolveCodexPackage(
  hostVersion: string,
  arch: string = process.arch,
  fetchImpl: typeof fetch = fetch,
): Promise<CodexPackage> {
  const version = codexPackageVersion(hostVersion, arch);
  const url = `https://registry.npmjs.org/@openai%2fcodex/${encodeURIComponent(version)}`;
  const response = await fetchImpl(url);
  if (!response.ok) {
    throw new Error(`Could not read Codex package metadata for ${version}: HTTP ${response.status}`);
  }
  const body = (await response.json()) as {
    dist?: { tarball?: unknown; integrity?: unknown };
  };
  const tarballUrl = body.dist?.tarball;
  const integrity = body.dist?.integrity;
  if (typeof tarballUrl !== "string" || typeof integrity !== "string") {
    throw new Error(`Codex package metadata for ${version} is missing dist.tarball or dist.integrity.`);
  }
  return { version, tarballUrl, integrity };
}

export function verifyIntegrity(data: Uint8Array, integrity: string): boolean {
  const tokens = integrity.trim().split(/\s+/);
  const token = tokens.find((value) => value.startsWith("sha512-"));
  if (!token) {
    throw new Error(`Unsupported Codex package integrity: ${integrity}`);
  }
  const expected = Buffer.from(token.slice("sha512-".length), "base64");
  const actual = createHash("sha512").update(data).digest();
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

async function findExtractedCodexBinary(rootDir: string): Promise<string | null> {
  const vendorDir = join(rootDir, "vendor");
  let entries: string[];
  try {
    entries = await readdir(vendorDir);
  } catch {
    return null;
  }
  for (const entry of entries.sort()) {
    const candidate = join(vendorDir, entry, "bin", "codex");
    try {
      const info = await stat(candidate);
      if (info.isFile()) return candidate;
    } catch {
      // Keep looking.
    }
  }
  return null;
}

function extractTarball(tarballPath: string, targetDir: string): Promise<void> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn("tar", ["-xzf", tarballPath, "-C", targetDir, "--strip-components=1"], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", (error) => reject(new Error(`Failed to run tar: ${error.message}`)));
    child.on("close", (code) => {
      if (code !== 0) {
        reject(new Error(`Failed to extract Codex package: ${stderr.trim() || `exit code ${code}`}`));
        return;
      }
      resolvePromise();
    });
  });
}

const binaryInFlight = new Map<string, Promise<CodexBinary>>();
const binaryFailures = new Map<string, string>();

export async function ensureCodexBinary(options: {
  codexDir: string;
  version: string;
  arch?: string;
  fetchImpl?: typeof fetch;
  downloads?: CodexDownloadApprovals;
}): Promise<CodexBinary> {
  const packageVersion = codexPackageVersion(options.version, options.arch);
  const codexDir = resolve(options.codexDir);
  const directory = join(codexDir, packageVersion);
  const inFlightKey = `${directory}`;
  const existing = binaryInFlight.get(inFlightKey);
  if (existing) return existing;

  const promise = (async (): Promise<CodexBinary> => {
    await mkdir(codexDir, { recursive: true });
    const cachedBinary = await findExtractedCodexBinary(directory);
    if (cachedBinary) {
      binaryFailures.delete(directory);
      return { packageVersion, directory, binaryPath: cachedBinary, downloaded: false };
    }
    const approved = options.downloads
      ? await options.downloads.isCodexEnabled()
      : false;
    if (!approved) {
      throw new DownloadNotApprovedError(
        "codex",
        packageVersion,
        CODEX_NOT_ENABLED_MESSAGE,
      );
    }
    binaryFailures.delete(directory);
    try {
      const pkg = await resolveCodexPackage(options.version, options.arch, options.fetchImpl);
      const response = await (options.fetchImpl ?? fetch)(pkg.tarballUrl);
      if (!response.ok) {
        throw new Error(`Could not download Codex package ${pkg.version}: HTTP ${response.status}`);
      }
      const tarball = new Uint8Array(await response.arrayBuffer());
      if (!verifyIntegrity(tarball, pkg.integrity)) {
        throw new Error(`Codex package ${pkg.version} failed its integrity check.`);
      }

      await rm(directory, { recursive: true, force: true });
      const tempRoot = join(
        codexDir,
        `.tmp-${packageVersion}-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`,
      );
      const extractDir = join(tempRoot, "package");
      try {
        await mkdir(extractDir, { recursive: true });
        const tarballPath = join(tempRoot, "codex.tgz");
        await writeFile(tarballPath, tarball);
        await extractTarball(tarballPath, extractDir);
        const extractedBinary = await findExtractedCodexBinary(extractDir);
        if (!extractedBinary) {
          throw new Error(`Codex package ${pkg.version} does not contain vendor/*/bin/codex.`);
        }
        const relativeBinary = relative(extractDir, extractedBinary);
        const finalBinary = join(directory, relativeBinary);
        await chmod(extractedBinary, 0o755);
        await rename(extractDir, directory);
        return { packageVersion, directory, binaryPath: finalBinary, downloaded: true };
      } finally {
        await rm(tempRoot, { recursive: true, force: true }).catch(() => {});
      }
    } catch (error) {
      binaryFailures.set(directory, errorMessage(error));
      throw error;
    }
  })().finally(() => {
    if (binaryInFlight.get(inFlightKey) === promise) binaryInFlight.delete(inFlightKey);
  });
  binaryInFlight.set(inFlightKey, promise);
  return promise;
}

export function parseDockerPort(output: string): string {
  for (const line of output.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const match = trimmed.match(/^127\.0\.0\.1:(\d+)$/);
    if (match) {
      const port = Number(match[1]);
      if (Number.isInteger(port) && port > 0 && port <= 65535) {
        return `ws://127.0.0.1:${port}`;
      }
    }
  }
  throw new Error(`Could not read the published exec-server port from docker port: ${output.trim() || "(empty)"}`);
}

/**
 * Exits 0 when the server to use is running. One of another Codex version is stopped, unless an
 * agent is connected to it: it then stays until none is, so no turn loses its commands.
 */
const EXEC_SERVER_RUNNING = `port="$1"
binary="$2"
other=""
for file in /proc/[0-9]*/cmdline; do
  [ -r "$file" ] || continue
  saw_server=0
  saw_listen=0
  saw_binary=0
  while IFS= read -r -d "" arg 2>/dev/null; do
    if [ "$arg" = "exec-server" ]; then saw_server=1; fi
    if [ "$arg" = "ws://0.0.0.0:$port" ]; then saw_listen=1; fi
    if [ "$arg" = "$binary" ]; then saw_binary=1; fi
  done < "$file" 2>/dev/null
  if [ "$saw_server" = "1" ] && [ "$saw_listen" = "1" ]; then
    [ "$saw_binary" = "1" ] && exit 0
    other="\${file#/proc/}"
    other="\${other%/cmdline}"
  fi
done
[ -n "$other" ] || exit 1
listening="$(printf ':%04X' "$port")"
while read -r _ address _ state _; do
  [[ "$address" == *"$listening" && "$state" == "01" ]] && exit 0
done < <(cat /proc/net/tcp /proc/net/tcp6 2>/dev/null)
kill "$other" 2>/dev/null
for _ in {1..50}; do
  kill -0 "$other" 2>/dev/null || exit 1
  sleep 0.1
done
kill -KILL "$other" 2>/dev/null
exit 1`;

const TCP_PROBE = `port="$1"
exec 3<>/dev/tcp/127.0.0.1/"$port"`;

function sleep(ms: number): Promise<void> {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

export async function ensureExecServerRunning(
  docker: DockerCli,
  containerName: string,
  binaryPath: string,
  port: number = CODEX_EXEC_SERVER_PORT,
  waitTimeoutMs = 10000,
): Promise<void> {
  const running = await docker.run([
    "exec",
    containerName,
    "bash",
    "-c",
    EXEC_SERVER_RUNNING,
    "bash",
    String(port),
    binaryPath,
  ]);
  if (running.exitCode !== 0) {
    const start = await docker.run([
      "exec",
      "-d",
      containerName,
      "bash",
      "-c",
      `mkdir -p "$HOME/.paseo-cw" && exec "$1" exec-server --listen "ws://0.0.0.0:$2" > "$HOME/.paseo-cw/codex-exec-server.log" 2>&1`,
      "bash",
      binaryPath,
      String(port),
    ]);
    if (start.exitCode !== 0) {
      throw new Error(
        `Could not start the Codex exec-server in ${containerName}: ${start.stderr.trim() || `exit code ${start.exitCode}`}`,
      );
    }
  }
  const deadline = Date.now() + waitTimeoutMs;
  let lastError = "";
  while (true) {
    const probe = await docker.run([
      "exec",
      containerName,
      "bash",
      "-c",
      TCP_PROBE,
      "bash",
      String(port),
    ]);
    if (probe.exitCode === 0) return;
    lastError = probe.stderr.trim();
    if (Date.now() >= deadline) {
      throw new Error(
        `Codex exec-server did not start in ${containerName}: ${lastError || "connection failed"}`,
      );
    }
    await sleep(100);
  }
}

export class CodexExecServer implements CodexRuntime {
  private readonly codexDir: string;
  private readonly downloads?: CodexDownloadApprovals;
  private readonly fetchImpl?: typeof fetch;
  private readonly arch?: string;
  private readonly detectVersion: (providers: Record<string, unknown> | undefined) => Promise<string>;
  private readonly waitTimeoutMs: number;

  constructor(options: {
    codexDir: string;
    downloads?: CodexDownloadApprovals;
    fetchImpl?: typeof fetch;
    arch?: string;
    detectVersion?: (providers: Record<string, unknown> | undefined) => Promise<string>;
    waitTimeoutMs?: number;
  }) {
    this.codexDir = options.codexDir;
    this.downloads = options.downloads;
    this.fetchImpl = options.fetchImpl;
    this.arch = options.arch;
    this.detectVersion = options.detectVersion ?? detectHostCodexVersion;
    this.waitTimeoutMs = options.waitTimeoutMs ?? 10000;
  }

  private startDownloadForVersion(version: string): void {
    const packageVersion = codexPackageVersion(version, this.arch);
    const directory = join(resolve(this.codexDir), packageVersion);
    binaryFailures.delete(directory);
    void ensureCodexBinary({
      codexDir: this.codexDir,
      version,
      arch: this.arch,
      fetchImpl: this.fetchImpl,
      downloads: this.downloads,
    }).catch(() => {});
  }

  async startDownload(providers: Record<string, unknown> | undefined): Promise<void> {
    let version: string;
    try {
      version = await this.detectVersion(providers);
    } catch {
      return;
    }
    this.startDownloadForVersion(version);
  }

  async status(providers: Record<string, unknown> | undefined): Promise<CodexStatus> {
    const enabled = this.downloads ? await this.downloads.isCodexEnabled() : false;
    if (!enabled) {
      return {
        enabled: false,
        version: null,
        packageVersion: null,
        downloaded: false,
        downloading: false,
        failed: null,
      };
    }
    let version: string;
    try {
      version = await this.detectVersion(providers);
    } catch (error) {
      return {
        enabled: true,
        version: null,
        packageVersion: null,
        downloaded: false,
        downloading: false,
        failed: errorMessage(error),
      };
    }
    const packageVersion = codexPackageVersion(version, this.arch);
    const directory = join(resolve(this.codexDir), packageVersion);
    const downloaded = (await findExtractedCodexBinary(directory)) !== null;
    const downloading = binaryInFlight.has(directory);
    const failed = binaryFailures.get(directory) ?? null;
    if (!downloaded && !downloading && failed === null) {
      this.startDownloadForVersion(version);
      return {
        enabled: true,
        version,
        packageVersion,
        downloaded: false,
        downloading: true,
        failed: null,
      };
    }
    return {
      enabled: true,
      version,
      packageVersion,
      downloaded,
      downloading,
      failed: downloaded ? null : failed,
    };
  }

  async prepare(input: PrepareCodexInput): Promise<{ url: string }> {
    const version = await this.detectVersion(input.providers);
    const binary = await ensureCodexBinary({
      codexDir: this.codexDir,
      version,
      arch: this.arch,
      fetchImpl: this.fetchImpl,
      downloads: this.downloads,
    });
    await input.ensureContainer();
    await ensureExecServerRunning(
      input.docker,
      input.containerName,
      binary.binaryPath,
      CODEX_EXEC_SERVER_PORT,
      this.waitTimeoutMs,
    );
    const port = await input.docker.run([
      "port",
      input.containerName,
      `${CODEX_EXEC_SERVER_PORT}/tcp`,
    ]);
    if (port.exitCode !== 0) {
      throw new Error(
        `Could not read the Codex exec-server port from ${input.containerName}: ${port.stderr.trim() || `exit code ${port.exitCode}`}`,
      );
    }
    return { url: parseDockerPort(port.stdout) };
  }
}
