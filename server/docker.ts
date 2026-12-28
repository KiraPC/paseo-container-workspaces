import { spawn } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { delimiter, dirname, join } from "node:path";

export interface DockerResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export interface DockerRunOptions {
  cwd?: string;
  stdin?: string;
  env?: NodeJS.ProcessEnv;
  onOutput?: (chunk: { stream: "stdout" | "stderr"; text: string }) => void;
  signal?: AbortSignal;
}

export type DockerRunner = (args: string[], options?: DockerRunOptions) => Promise<DockerResult>;

export const DOCKER_CANDIDATES = [
  "/Applications/Docker.app/Contents/Resources/bin/docker",
  "/usr/local/bin/docker",
  "/opt/homebrew/bin/docker",
  "/usr/bin/docker",
] as const;

function isExecutable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function findDockerPath(
  configured: string | undefined,
  options: {
    env?: NodeJS.ProcessEnv;
    candidates?: readonly string[];
    executable?: (path: string) => boolean;
  } = {},
): string {
  const explicit = configured?.trim();
  if (explicit) return explicit;

  const executable = options.executable ?? isExecutable;
  const envPath = (options.env ?? process.env).PATH ?? "";
  for (const directory of envPath.split(delimiter)) {
    if (!directory) continue;
    const candidate = join(directory, "docker");
    if (executable(candidate)) return candidate;
  }
  for (const candidate of options.candidates ?? DOCKER_CANDIDATES) {
    if (executable(candidate)) return candidate;
  }
  throw new Error(
    "Docker CLI not found. Install Docker or set the Docker path in the Container Workspaces settings.",
  );
}

export const DOCKER_TIMEOUT_MS = 60_000;

function formatTimeout(ms: number): string {
  if (ms >= 1000 && ms % 1000 === 0) return `${ms / 1000} seconds`;
  return `${ms} ms`;
}

function abortError(): Error {
  const error = new Error("Docker command was aborted.");
  error.name = "AbortError";
  return error;
}

export function createDockerRunner(
  dockerPath: string,
  runnerOptions: { timeoutMs?: number } = {},
): DockerRunner {
  const timeoutMs = runnerOptions.timeoutMs ?? DOCKER_TIMEOUT_MS;
  return (args, options = {}) =>
    new Promise<DockerResult>((resolve, reject) => {
      const signal = options.signal;
      if (signal?.aborted) {
        reject(abortError());
        return;
      }
      const env = { ...(options.env ?? process.env) };
      const binDir = dirname(dockerPath);
      const currentPath = env.PATH ?? "";
      const parts = currentPath.split(delimiter);
      if (!parts.includes(binDir)) {
        env.PATH = currentPath ? `${binDir}${delimiter}${currentPath}` : binDir;
      }

      const child = spawn(dockerPath, args, {
        cwd: options.cwd,
        env,
        stdio: ["pipe", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const clearTimer = () => {
        if (timer) clearTimeout(timer);
        timer = undefined;
      };
      const onAbort = () => {
        if (settled) return;
        settled = true;
        clearTimer();
        child.kill("SIGKILL");
        reject(abortError());
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      const cleanup = () => {
        clearTimer();
        signal?.removeEventListener("abort", onAbort);
      };
      const command = args[0] ?? "";
      if (timeoutMs > 0 && command !== "pull" && command !== "build") {
        timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          timer = undefined;
          signal?.removeEventListener("abort", onAbort);
          child.kill("SIGKILL");
          reject(
            new Error(
              `Docker command "${command}" timed out after ${formatTimeout(timeoutMs)}. Docker may be stuck; try again or restart Docker.`,
            ),
          );
        }, timeoutMs);
      }
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        stdout += chunk;
        options.onOutput?.({ stream: "stdout", text: chunk });
      });
      child.stderr.on("data", (chunk: string) => {
        stderr += chunk;
        options.onOutput?.({ stream: "stderr", text: chunk });
      });
      child.on("error", (error) => {
        cleanup();
        if (settled) return;
        settled = true;
        reject(new Error(`Failed to run Docker at ${dockerPath}: ${error.message}`));
      });
      child.on("close", (code) => {
        cleanup();
        if (settled) return;
        settled = true;
        resolve({ stdout, stderr, exitCode: code ?? -1 });
      });
      child.stdin.on("error", () => {
        // Commands such as echo may exit without reading stdin.
      });
      child.stdin.end(options.stdin ?? "");
    });
}

export class DockerCli {
  readonly dockerPath: string;
  readonly runner: DockerRunner;

  constructor(dockerPath: string, runner: DockerRunner = createDockerRunner(dockerPath)) {
    this.dockerPath = dockerPath;
    this.runner = runner;
  }

  run(args: string[], options?: DockerRunOptions): Promise<DockerResult> {
    return this.runner(args, options);
  }

  async runOrThrow(args: string[], options?: DockerRunOptions): Promise<string> {
    const result = await this.run(args, options);
    if (result.exitCode !== 0) {
      const detail = result.stderr.trim() || result.stdout.trim();
      throw new Error(`docker ${args[0] ?? ""} failed: ${detail || `exit code ${result.exitCode}`}`);
    }
    return result.stdout;
  }
}

export function isNotFound(result: DockerResult): boolean {
  return (
    /no such (container|image|volume|network|object)/i.test(result.stderr) ||
    /\b(container|image|volume|network)\b[^\n]*\bnot found\b/i.test(result.stderr)
  );
}
