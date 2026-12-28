import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { access, mkdir, readdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { homedir, userInfo } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import {
  DEFAULT_PIDS_LIMIT,
  effectiveContainerMode,
  isContainerEnabled,
  memoryValidationError,
  parseContainerOverrides,
  parseMemoryBytes,
  parseWorkspaceContainerConfig,
  type ContainerMode,
  type ContainerOverrides,
  type ContainerSettingsValues,
  type WorkspaceContainerConfig,
} from "../shared/settings";
import { DockerCli, isNotFound, type DockerResult } from "./docker";
import {
  DownloadNotApprovedError,
  dockerfileNotApprovedMessage,
  imageNotApprovedMessage,
  type ImageDownloadApprovals,
} from "./downloads";

export const CONTAINER_LABEL = "dev.paseo.container-workspaces";
export const WORKSPACE_LABEL = "dev.paseo.container-workspaces.workspace";
export const SPEC_LABEL = "dev.paseo.container-workspaces.spec";
export const HOME_LABEL = "dev.paseo.container-workspaces.home";
export const TARGET_LABEL = "dev.paseo.container-workspaces.target";
export const MODE_LABEL = "dev.paseo.container-workspaces.mode";
export const LIMITS_LABEL = "dev.paseo.container-workspaces.limits";
export const MEMORY_LABEL = "dev.paseo.container-workspaces.memory";
export const IMAGE_LABEL = "dev.paseo.container-workspaces.image";
export const NETWORK_NAME = "paseo-container-workspaces";
export const HOME_PATH = "/var/tmp";
export const CODEX_EXEC_SERVER_PORT = 48765;
export const CONTAINER_PATH =
  "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/var/tmp/.local/bin";
export const LOCAL_BIN_PATH = "/var/tmp/.local/bin";
/** Bumped when the container environment or entrypoint layout changes, forcing one recreation. */
export const CONTAINER_CONFIG_VERSION = 2;
/** What the launch scripts run. Without one of them the image is refused. */
export const REQUIRED_TOOLS = ["bash", "setsid", "sh"] as const;
/** Agents expect it, but no script of ours runs it: only reported in the log. */
const EXPECTED_TOOLS = ["git"] as const;

export function imagePathFromInspect(stdout: string): string | null {
  try {
    const parsed: unknown = JSON.parse(stdout);
    const info = Array.isArray(parsed) ? parsed[0] : parsed;
    if (typeof info !== "object" || info === null) return null;
    const config = (info as { Config?: unknown }).Config;
    if (typeof config !== "object" || config === null) return null;
    const env = (config as { Env?: unknown }).Env;
    if (!Array.isArray(env)) return null;
    for (const entry of env) {
      if (typeof entry !== "string" || !entry.startsWith("PATH=")) continue;
      const value = entry.slice("PATH=".length).trim();
      return value || null;
    }
    return null;
  } catch {
    return null;
  }
}

export function containerPathForImage(imagePath: string | null): string {
  const parts = (imagePath ?? "")
    .split(":")
    .map((part) => part.trim())
    .filter(Boolean);
  if (parts.length === 0) return CONTAINER_PATH;
  if (!parts.includes(LOCAL_BIN_PATH)) parts.push(LOCAL_BIN_PATH);
  return parts.join(":");
}

export function shellSingleQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

const PATH_SOURCE_LINE =
  'if [ -f "$HOME/.paseo-cw/path" ]; then . "$HOME/.paseo-cw/path"; fi';

export const WRITE_PATH_PROFILE_SCRIPT = `dir="$HOME/.paseo-cw"
mkdir -p "$dir" || exit 1
printf '%s\\n' "$1" > "$dir/path" || exit 1
source_line='${PATH_SOURCE_LINE}'
write_profile() {
  file="$1"
  if [ -e "$file" ] || [ -L "$file" ]; then
    return 0
  fi
  printf '# paseo-cw-path\\n%s\\n' "$source_line" > "$file" || exit 1
}
write_profile "$HOME/.bash_profile"
write_profile "$HOME/.profile"
write_profile "$HOME/.zprofile"
exit 0`;

export interface ContainerWorkspace {
  id: string;
  cwd: string;
  untrusted?: boolean;
  projectId?: string | null;
  projectRootPath?: string | null;
  projectDisplayName?: string | null;
  projectCustomName?: string | null;
  name?: string | null;
  title?: string | null;
  workspaceKind?: "directory" | "local_checkout" | "checkout" | "worktree" | null;
  worktreeSlug?: string | null;
  scripts?: Array<{
    lifecycle?: string;
    scriptName?: string;
    type?: string;
  }>;
  metadata?: Record<string, unknown> | null;
}

export interface HostInfo {
  uid: number;
  gid: number;
  username: string;
  homeDir: string;
}

export interface MountSpec {
  source: string;
  target: string;
  readonly?: boolean;
}

export type ValueOrigin = "override" | "repository" | "default";

export interface ContainerSpec {
  containerName: string;
  volumeName: string;
  image: string;
  build?: { dockerfile: string; context: string };
  memory: string;
  memoryBytes: number;
  cpus: number;
  pidsLimit: number;
  origins: {
    image: ValueOrigin;
    memory: ValueOrigin;
    cpus: ValueOrigin;
    pidsLimit: ValueOrigin;
  };
  overrides: ContainerOverrides;
  user: string;
  env: Record<string, string>;
  mounts: MountSpec[];
  network: string;
  labels: Record<string, string>;
  fingerprint: string;
}

export interface EnsureResult {
  containerName: string;
  volumeName: string;
  created: boolean;
  recreated: boolean;
  started: boolean;
  missingTools: string[];
  pending?: boolean;
  pendingReason?: string;
  limitsUpdated?: boolean;
  startedAt?: string | null;
}

export interface ContainerContext {
  docker: DockerCli;
  settings: ContainerSettingsValues;
  /** A Codex turn holds a connection that a replacement would cut, also between commands. */
  codexTurnRunning?(): Promise<boolean>;
}

export type WorkspaceLookupResult =
  | { status: "active" }
  | { status: "archived" }
  | { status: "missing" };

/** The container a workspace resolves to: its own, or the shared container for this Paseo home. */
export interface ContainerTarget {
  id: string;
  mode: ContainerMode;
  containerName: string;
  volumeName: string;
  worktreesRoot?: string | null;
  sharedFolders?: string[];
  paseoHome?: string | null;
  paseoHomeHash?: string;
  workspaces: ContainerWorkspace[];
}

export interface ContainerTargetResolution {
  settings?: Pick<ContainerSettingsValues, "defaultMode" | "shared">;
  config?: WorkspaceContainerConfig;
  mode?: ContainerMode;
  untrusted?: boolean;
  worktreesRoot?: string | null;
  sharedFolders?: string[];
  paseoHome?: string | null;
  paseoHomeHash?: string;
}

export function sharedContainerName(paseoHomeHash: string): string {
  return `paseo-cw-shared-${paseoHomeHash}`;
}

export function sharedVolumeName(paseoHomeHash: string): string {
  return `paseo-cw-shared-${paseoHomeHash}-home`;
}

export function resolveContainerTarget(
  workspace: ContainerWorkspace,
  resolution: ContainerTargetResolution = {},
): ContainerTarget {
  const settings = resolution.settings ?? {
    defaultMode: "own",
    shared: { folders: [] },
  };
  const config = resolution.config ?? parseWorkspaceContainerConfig(workspace.metadata);
  const untrusted = resolution.untrusted ?? workspace.untrusted === true;
  const mode = untrusted
    ? "own"
    : resolution.mode ??
      effectiveContainerMode(
        config,
        settings,
        false,
        isContainerEnabled(workspace.metadata ?? undefined),
      );
  if (mode === "shared") {
    const paseoHome = resolution.paseoHome ?? defaultPaseoHome();
    const paseoHomeHash = resolution.paseoHomeHash ?? paseoHomeLabel(paseoHome);
    return {
      id: "shared",
      mode: "shared",
      containerName: sharedContainerName(paseoHomeHash),
      volumeName: sharedVolumeName(paseoHomeHash),
      worktreesRoot: resolution.worktreesRoot ?? null,
      sharedFolders: resolution.sharedFolders ?? settings.shared?.folders ?? [],
      paseoHome,
      paseoHomeHash,
      workspaces: [{ ...workspace, untrusted: false }],
    };
  }
  return {
    id: workspace.id,
    mode: "own",
    containerName: containerName(workspace.id),
    volumeName: volumeName(workspace.id),
    workspaces: [{ ...workspace, untrusted }],
  };
}

function sha256(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

export function shortHash(value: string): string {
  return sha256(value).slice(0, 12);
}

export function containerName(workspaceId: string): string {
  return `paseo-cw-${shortHash(workspaceId)}`;
}

export function volumeName(workspaceId: string): string {
  return `paseo-cw-${shortHash(workspaceId)}-home`;
}

function realpathSyncAllowMissing(path: string): string {
  const missing: string[] = [];
  let current = resolve(path);
  while (true) {
    try {
      const real = realpathSync(current);
      return missing.length === 0 ? real : join(real, ...missing.reverse());
    } catch {
      const parent = dirname(current);
      if (parent === current) return resolve(path);
      missing.push(basename(current));
      current = parent;
    }
  }
}

export function paseoHomeLabel(paseoHome: string): string {
  return shortHash(realpathSyncAllowMissing(paseoHome));
}

export const DOWNLOADING_IMAGE_MESSAGE = "Downloading image...";
export const BUILDING_IMAGE_MESSAGE = "Building image...";
export const STARTING_CONTAINER_MESSAGE = "Starting container...";
export const DOWNLOADING_LINE_PREFIX = "downloading: ";
export const PROGRESS_LINE_PREFIX = "progress: ";

export interface PreparationState {
  message: string;
  cancellable: boolean;
}

/** `.paseo/container.json` or its Dockerfile cannot be used. */
export class RepositoryImageError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause));
    this.name = "RepositoryImageError";
  }
}

export class PreparationCancelledError extends Error {
  constructor() {
    super("Container preparation was cancelled.");
    this.name = "PreparationCancelledError";
  }
}

export function pullLayerProgress(
  output: string,
): { done: number; total: number } | null {
  const layers = new Map<string, string>();
  for (const rawLine of output.split(/\r?\n|\r/)) {
    const line = rawLine.trim();
    const match = /^([0-9a-f]{6,64}):\s+(.+)$/i.exec(line);
    if (!match) continue;
    const id = match[1]!.toLowerCase();
    const status = match[2]!.trim();
    if (
      !/^(Pulling fs layer|Waiting|Downloading|Verifying Checksum|Download complete|Extracting|Pull complete|Already exists)/.test(
        status,
      )
    ) {
      continue;
    }
    layers.set(id, status);
  }
  if (layers.size === 0) return null;
  let done = 0;
  for (const status of layers.values()) {
    if (/^(Pull complete|Already exists)/.test(status)) done += 1;
  }
  return { done, total: layers.size };
}

export function pullProgressMessage(output: string): string {
  const progress = pullLayerProgress(output);
  if (!progress) return DOWNLOADING_IMAGE_MESSAGE;
  return `Downloading image: ${progress.done} of ${progress.total} layers`;
}

export function progressMessageFromContent(content: string): string | null {
  let message: string | null = null;
  for (const line of content.split("\n")) {
    if (line.startsWith(PROGRESS_LINE_PREFIX)) {
      message = line.slice(PROGRESS_LINE_PREFIX.length).trim() || null;
    } else if (line.startsWith(DOWNLOADING_LINE_PREFIX)) {
      message = DOWNLOADING_IMAGE_MESSAGE;
    }
  }
  return message;
}

export function isDownloadingContent(content: string): boolean {
  const message = progressMessageFromContent(content);
  return (
    message !== null &&
    (message.startsWith("Downloading image") || message.startsWith("Building image"))
  );
}

/** Marks a failure after which even a running container must not be used. */
const UNSAFE_LINE = "unsafe: yes";

class UnsafeContainerError extends Error {}

/** A container keeps this name while its replacement is being made. */
const PREVIOUS_SUFFIX = "-previous";
/** How long a change that `docker run` refused is not tried again, unless it changes. */
const REFUSED_RETRY_MS = 60000;

export function failureMessageFromContent(content: string): string {
  const lines = content.split("\n").filter(
    (line) =>
      line !== UNSAFE_LINE &&
      !line.startsWith(PROGRESS_LINE_PREFIX) &&
      !line.startsWith(DOWNLOADING_LINE_PREFIX),
  );
  if (/^(workspace|target): /.test(lines[0] ?? "")) lines.shift();
  return lines.join("\n").trim();
}

export function plainImageDownloadError(image: string, detail: string): string {
  const reason = detail
    .replace(/docker (?:pull|build|image inspect) failed:\s*/i, "")
    .trim();
  const lower = reason.toLowerCase();
  if (!reason || /invalid reference format|invalid reference/.test(lower)) {
    return `"${image}" is not a valid image name.`;
  }
  if (/cannot connect to the docker daemon|is the docker daemon running|docker daemon/.test(lower)) {
    return "Docker is not running or cannot be reached. Start Docker and try again.";
  }
  if (
    /pull access denied|repository does not exist|may require 'docker login'|denied: requested access/.test(
      lower,
    )
  ) {
    return `Docker could not download image "${image}": access was denied. Check the image name, or sign in if the image is private.`;
  }
  if (/manifest .* not found|manifest unknown|not found: manifest/.test(lower)) {
    return `Docker could not find image "${image}". Check the image name and tag.`;
  }
  if (/unauthorized|authentication required/.test(lower)) {
    return `Docker could not download image "${image}": the registry requires signing in.`;
  }
  if (/no such host|dial tcp|connection refused|i\/o timeout|network is unreachable|could not resolve host/.test(lower)) {
    return `Docker could not reach the registry for image "${image}". Check the network connection and try again.`;
  }
  if (/toomanyrequests|rate limit/.test(lower)) {
    return `Docker Hub is limiting downloads right now. Try image "${image}" again later.`;
  }
  const cleaned = reason.replace(/^Error response from daemon:\s*/i, "").replace(/\s+/g, " ");
  const sentence = `Docker could not download image "${image}": ${cleaned}`;
  return /[.!?]$/.test(sentence) ? sentence : `${sentence}.`;
}

export function plainImageBuildError(
  image: string,
  output: string,
  dockerfile?: string,
): string {
  const lines = output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const tail = lines.slice(-4).join("\n");
  const source = dockerfile ? ` from ${dockerfile}` : "";
  const heading = `Docker could not build the repository image${source} for "${image}".`;
  return tail ? `${heading}\n${tail}` : heading;
}

export function failureFilePath(failureDir: string, container: string): string {
  return join(failureDir, `${container}.txt`);
}

function formatFailureFile(target: ContainerTarget, message: string): string {
  if (target.mode === "shared") {
    return `target: ${target.id}\n${message}`;
  }
  const workspaceId = target.workspaces[0]?.id ?? target.id;
  return `workspace: ${workspaceId}\n${message}`;
}

function workspaceIdFromFailureFile(content: string): string | null {
  const firstLine = content.split("\n", 1)[0] ?? "";
  const match = /^workspace: (.+)$/.exec(firstLine);
  return match ? match[1].trim() || null : null;
}

function targetIdFromFailureFile(content: string): string | null {
  const firstLine = content.split("\n", 1)[0] ?? "";
  const match = /^target: (.+)$/.exec(firstLine);
  return match ? match[1].trim() || null : null;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export const LIST_PROCESSES_SCRIPT = `self="$$"
for file in /proc/[0-9]*/cmdline; do
  [ -r "$file" ] || continue
  pid="\${file#/proc/}"
  pid="\${pid%/cmdline}"
  [ "$pid" = "$self" ] && continue
  cmd=""
  while IFS= read -r -d "" arg 2>/dev/null; do
    cmd="$cmd $arg"
  done < "$file" 2>/dev/null
  tag=""
  while IFS= read -r -d "" entry 2>/dev/null; do
    case "$entry" in PASEO_CW_TAG=*) tag="\${entry#PASEO_CW_TAG=}"; break ;; esac
  done 2>/dev/null < "/proc/$pid/environ"
  printf '%s\t%s\t%s\n' "$pid" "$tag" "$cmd"
done`;

export interface ContainerProcess {
  pid: string;
  /** The launch tag the process inherited, or an empty string. */
  tag: string;
  command: string;
}

/** Counts the terminals open in the container, for one workspace or for all of them. */
export function countContainerTerminals(
  processes: ContainerProcess[],
  workspaceId?: string,
): number {
  const prefix = `paseo-cw-terminal-${workspaceId === undefined ? "" : `${workspaceId}-`}`;
  return new Set(
    processes.map((process) => process.tag).filter((tag) => tag.startsWith(prefix)),
  ).size;
}

export const CODEX_TURN_REASON =
  "A Codex agent is in a turn: the change is applied when it ends.";

export function isIdleContainerProcess(command: string): boolean {
  const tokens = command.trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return true;
  const program = tokens[0]!.split("/").pop() ?? tokens[0]!;
  const args = tokens.slice(1);
  if (program === "docker-init") {
    const inner = args[0] === "--" ? args.slice(1) : args;
    return inner.length === 2 && inner[0] === "sleep" && inner[1] === "infinity";
  }
  if (program === "sleep") return args.length === 1 && args[0] === "infinity";
  if (program === "codex") return args[0] === "exec-server";
  return false;
}

export const KILL_WORKSPACE_PROCESSES_SCRIPT = `workspace="$1"
self="$$"
for environ in /proc/[0-9]*/environ; do
  [ -r "$environ" ] || continue
  pid="\${environ#/proc/}"
  pid="\${pid%/environ}"
  [ "$pid" = "$self" ] && continue
  match=0
  while IFS= read -r -d "" entry 2>/dev/null; do
    case "$entry" in
      PASEO_CW_TAG=paseo-cw-agent-"$workspace"-*|PASEO_CW_TAG=paseo-cw-command-"$workspace"-*|PASEO_CW_TAG=paseo-cw-terminal-"$workspace"-*)
        match=1
        break
        ;;
    esac
  done < "$environ" 2>/dev/null
  if [ "$match" = "1" ]; then
    kill -KILL "$pid" 2>/dev/null || true
  fi
done
exit 0`;

export async function listContainerProcesses(
  docker: DockerCli,
  container: string,
): Promise<ContainerProcess[] | null> {
  const result = await docker.run(["exec", container, "bash", "-c", LIST_PROCESSES_SCRIPT]);
  if (result.exitCode !== 0) {
    // Without bash none of our commands ever ran, so nothing there can be in use. Other
    // failures to exec, such as a full process table, stay "unknown".
    const noBash =
      (result.exitCode === 126 || result.exitCode === 127) &&
      /"bash": executable file not found/.test(`${result.stderr}\n${result.stdout}`);
    return noBash ? [] : null;
  }
  const processes: ContainerProcess[] = [];
  for (const line of result.stdout.split("\n")) {
    if (!line.trim()) continue;
    const [pid, tag, ...command] = line.split("\t");
    if (command.length === 0) continue;
    processes.push({ pid: pid!, tag: tag!, command: command.join("\t") });
  }
  return processes;
}

export function defaultHostInfo(): HostInfo {
  if (typeof process.getuid !== "function" || typeof process.getgid !== "function") {
    throw new Error("Container Workspaces requires a POSIX host.");
  }
  return {
    uid: process.getuid(),
    gid: process.getgid(),
    username: userInfo().username,
    homeDir: homedir(),
  };
}

function isInside(child: string, parent: string): boolean {
  const rel = relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function runGit(cwd: string, args: string[]): Promise<DockerResult> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn("git", ["-C", cwd, ...args], {
      env: { ...process.env, LC_ALL: "C" },
      stdio: ["ignore", "pipe", "pipe"],
    });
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
    child.on("error", (error) => {
      reject(new Error(`Failed to run git: ${error.message}`));
    });
    child.on("close", (code) => {
      resolvePromise({ stdout, stderr, exitCode: code ?? -1 });
    });
  });
}

async function resolveWorkspaceLayout(
  cwd: string,
  homeDir: string,
): Promise<{ top: string; mounts: MountSpec[] }> {
  const realCwd = await realpath(cwd);
  const topResult = await runGit(realCwd, ["rev-parse", "--show-toplevel"]);
  let top: string | null = null;
  if (topResult.exitCode === 0 && topResult.stdout.trim()) {
    top = await realpath(topResult.stdout.trim());
  } else if (
    topResult.exitCode !== 0 &&
    !/not a git repository|must be run in a work tree/i.test(topResult.stderr)
  ) {
    const detail = topResult.stderr.trim() || `exit code ${topResult.exitCode}`;
    throw new Error(`Failed to inspect git repository at ${cwd}: ${detail}`);
  }

  const mounts: MountSpec[] = top
    ? [{ source: top, target: top }]
    : [{ source: realCwd, target: realCwd }];

  if (top) {
    const commonResult = await runGit(realCwd, ["rev-parse", "--git-common-dir"]);
    if (commonResult.exitCode !== 0) {
      const detail = commonResult.stderr.trim() || `exit code ${commonResult.exitCode}`;
      throw new Error(`Failed to find the git common directory at ${cwd}: ${detail}`);
    }
    const rawCommon = commonResult.stdout.trim();
    if (rawCommon) {
      const commonDir = await realpath(resolve(realCwd, rawCommon));
      if (!isInside(commonDir, top) && commonDir !== top) {
        mounts.push({ source: commonDir, target: commonDir });
      }
    }
  }

  const rmGuard = join(homeDir, ".claude", "rm-guard");
  try {
    await access(rmGuard);
    const realRmGuard = await realpath(rmGuard);
    if (!mounts.some((mount) => mount.target === realRmGuard)) {
      mounts.push({ source: realRmGuard, target: realRmGuard, readonly: true });
    }
  } catch {
    // The guard is optional.
  }

  return { top: top ?? realCwd, mounts };
}

export async function resolveMounts(
  cwd: string,
  options: { homeDir?: string } = {},
): Promise<MountSpec[]> {
  const layout = await resolveWorkspaceLayout(cwd, options.homeDir ?? homedir());
  return layout.mounts;
}

export type RepositoryImage =
  | { kind: "image"; image: string }
  | { kind: "dockerfile"; dockerfile: string; context: string };

export async function repositoryRootFor(cwd: string): Promise<string> {
  let realCwd: string;
  try {
    realCwd = await realpath(cwd);
  } catch {
    realCwd = resolve(cwd);
  }
  const result = await runGit(realCwd, ["rev-parse", "--show-toplevel"]);
  if (result.exitCode === 0 && result.stdout.trim()) {
    try {
      return await realpath(result.stdout.trim());
    } catch {
      return resolve(result.stdout.trim());
    }
  }
  return realCwd;
}

export async function repositoryHasContainerFile(cwd: string): Promise<boolean> {
  const root = await repositoryRootFor(cwd);
  try {
    await access(join(root, ".paseo", "container.json"));
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

export async function readRepositoryImage(
  repoRoot: string,
  untrusted: boolean,
): Promise<RepositoryImage | null> {
  if (untrusted) return null;
  const file = join(repoRoot, ".paseo", "container.json");
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(`Invalid ${file}: ${(error as Error).message}`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`Invalid ${file}: expected a JSON object.`);
  }
  const record = parsed as Record<string, unknown>;
  const keys = Object.keys(record);
  const unknownKeys = keys.filter((key) => key !== "image" && key !== "dockerfile");
  if (unknownKeys.length > 0) {
    throw new Error(`Invalid ${file}: unknown field(s): ${unknownKeys.join(", ")}.`);
  }
  if (keys.length !== 1) {
    throw new Error(`Invalid ${file}: set exactly one of image or dockerfile.`);
  }

  if (keys[0] === "image") {
    if (typeof record.image !== "string" || record.image.trim() === "") {
      throw new Error(`Invalid ${file}: image must be a non-empty string.`);
    }
    return { kind: "image", image: record.image.trim() };
  }

  if (typeof record.dockerfile !== "string" || record.dockerfile.trim() === "") {
    throw new Error(`Invalid ${file}: dockerfile must be a non-empty string.`);
  }
  const dockerfileRelative = record.dockerfile.trim();
  if (isAbsolute(dockerfileRelative)) {
    throw new Error(`Invalid ${file}: dockerfile must be relative to the repository.`);
  }
  const realRoot = await realpath(repoRoot);
  const candidate = resolve(realRoot, dockerfileRelative);
  if (!isInside(candidate, realRoot)) {
    throw new Error(`Invalid ${file}: dockerfile must be inside the repository.`);
  }
  let realDockerfile: string;
  try {
    realDockerfile = await realpath(candidate);
  } catch {
    throw new Error(`Invalid ${file}: dockerfile ${dockerfileRelative} does not exist.`);
  }
  if (!isInside(realDockerfile, realRoot)) {
    throw new Error(`Invalid ${file}: dockerfile must be inside the repository.`);
  }
  return { kind: "dockerfile", dockerfile: realDockerfile, context: realRoot };
}

export function defaultPaseoHome(): string {
  const configured = process.env.PASEO_HOME;
  if (!configured) return join(homedir(), ".paseo");
  if (configured === "~") return homedir();
  if (configured.startsWith("~/")) return join(homedir(), configured.slice(2));
  return resolve(configured);
}

export function defaultWorktreesRoot(): string {
  return join(defaultPaseoHome(), "worktrees");
}

export async function configuredWorktreesRoot(paseoHome: string): Promise<string | null> {
  const file = join(paseoHome, "config.json");
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new Error(`Could not read Paseo config ${file}: ${errorMessage(error)}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(`Invalid Paseo config ${file}: ${errorMessage(error)}`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`Invalid Paseo config ${file}: expected a JSON object.`);
  }
  const worktrees = (parsed as Record<string, unknown>).worktrees;
  if (worktrees === undefined) return null;
  if (typeof worktrees !== "object" || worktrees === null || Array.isArray(worktrees)) {
    throw new Error(`Invalid Paseo config ${file}: worktrees must be an object.`);
  }
  const root = (worktrees as Record<string, unknown>).root;
  if (root === undefined) return null;
  if (typeof root !== "string") {
    throw new Error(`Invalid Paseo config ${file}: worktrees.root must be a string.`);
  }
  const trimmed = root.trim();
  if (!trimmed) return null;
  if (trimmed === "~") return homedir();
  if (trimmed.startsWith("~/")) return join(homedir(), trimmed.slice(2));
  return isAbsolute(trimmed) ? trimmed : resolve(paseoHome, trimmed);
}

async function resolveRealPathAllowMissing(path: string): Promise<string> {
  const missing: string[] = [];
  let current = resolve(path);
  while (true) {
    try {
      const real = await realpath(current);
      return missing.length === 0 ? real : join(real, ...missing.reverse());
    } catch {
      const parent = dirname(current);
      if (parent === current) return resolve(path);
      missing.push(basename(current));
      current = parent;
    }
  }
}

export interface SharedFoldersValidation {
  folders: string[];
  errors: string[];
}

export async function validateSharedFolders(
  folders: string[],
  options: { paseoHome: string; homeDir?: string },
): Promise<SharedFoldersValidation> {
  const homeDir = options.homeDir ?? homedir();
  const homeReal = await resolveRealPathAllowMissing(homeDir);
  const paseoHomeReal = await resolveRealPathAllowMissing(options.paseoHome);
  const errors: string[] = [];
  const resolved: string[] = [];
  for (const rawFolder of folders) {
    const raw = rawFolder.trim();
    if (!raw) {
      errors.push("Shared folder entries cannot be empty.");
      continue;
    }
    let expanded: string;
    if (raw === "~") expanded = homeDir;
    else if (raw.startsWith("~/")) expanded = join(homeDir, raw.slice(2));
    else if (isAbsolute(raw)) expanded = raw;
    else {
      errors.push(`Shared folder ${raw} must be an absolute path or start with ~.`);
      continue;
    }
    let info;
    try {
      info = await stat(expanded);
    } catch {
      errors.push(`Shared folder ${raw} does not exist.`);
      continue;
    }
    if (!info.isDirectory()) {
      errors.push(`Shared folder ${raw} is not a folder.`);
      continue;
    }
    let real: string;
    try {
      real = await realpath(expanded);
    } catch (error) {
      errors.push(`Could not resolve shared folder ${raw}: ${errorMessage(error)}`);
      continue;
    }
    if (real === "/") {
      errors.push("Shared folder / cannot be shared.");
      continue;
    }
    if (real === homeReal) {
      errors.push(`Shared folder ${raw} is the home folder and cannot be shared.`);
      continue;
    }
    if (isInside(homeReal, real)) {
      errors.push(`Shared folder ${raw} contains the home folder and cannot be shared.`);
      continue;
    }
    if (real === paseoHomeReal || isInside(real, paseoHomeReal) || isInside(paseoHomeReal, real)) {
      errors.push(
        `Shared folder ${raw} cannot contain or be inside the Paseo home folder.`,
      );
      continue;
    }
    resolved.push(real);
  }
  if (errors.length > 0) return { folders: [], errors };
  const sorted = [...new Set(resolved)].sort(
    (left, right) => left.length - right.length || left.localeCompare(right),
  );
  const collapsed: string[] = [];
  for (const folder of sorted) {
    if (collapsed.some((outer) => isInside(folder, outer))) continue;
    collapsed.push(folder);
  }
  return { folders: collapsed, errors: [] };
}

async function resolveSharedLayout(
  target: ContainerTarget,
  homeDir: string,
  options: { createWorktreeFolder?: boolean } = {},
): Promise<{ top: string; mounts: MountSpec[] }> {
  const paseoHome = target.paseoHome ?? defaultPaseoHome();
  const validation = await validateSharedFolders(target.sharedFolders ?? [], {
    paseoHome,
    homeDir,
  });
  if (validation.errors.length > 0) {
    throw new Error(validation.errors.join(" "));
  }
  const worktreesBase = target.worktreesRoot ?? join(paseoHome, "worktrees");
  if (options.createWorktreeFolder) await mkdir(worktreesBase, { recursive: true });
  const realWorktrees = await resolveRealPathAllowMissing(worktreesBase);
  const candidates = [...new Set([...validation.folders, realWorktrees])].sort(
    (left, right) => left.length - right.length || left.localeCompare(right),
  );
  const roots: string[] = [];
  for (const candidate of candidates) {
    if (roots.some((outer) => isInside(candidate, outer))) continue;
    roots.push(candidate);
  }
  const mounts: MountSpec[] = roots.map((root) => ({ source: root, target: root }));
  const rmGuard = join(homeDir, ".claude", "rm-guard");
  try {
    await access(rmGuard);
    const realRmGuard = await realpath(rmGuard);
    if (!mounts.some((mount) => mount.target === realRmGuard)) {
      mounts.push({ source: realRmGuard, target: realRmGuard, readonly: true });
    }
  } catch {
    // The guard is optional.
  }
  return { top: "", mounts };
}

export async function ensureSharedWorktreesRoot(
  target: ContainerTarget,
  _homeDir: string = homedir(),
): Promise<string | null> {
  if (target.mode !== "shared") return null;
  const paseoHome = target.paseoHome ?? defaultPaseoHome();
  const base = target.worktreesRoot ?? join(paseoHome, "worktrees");
  await mkdir(base, { recursive: true });
  return resolveRealPathAllowMissing(base);
}

export async function assertSharedWorkspaceInMounts(
  target: ContainerTarget,
  workspace: ContainerWorkspace,
  homeDir: string = homedir(),
): Promise<void> {
  if (target.mode !== "shared") return;
  if ((target.sharedFolders ?? []).length === 0) {
    throw new Error(
      "Shared folders must be chosen first in Settings > Plugins > Container Workspaces.",
    );
  }
  const layout = await resolveTargetLayout(target, homeDir);
  const allowedRoots = layout.mounts
    .filter((mount) => !mount.readonly)
    .map((mount) => mount.source);
  let realCwd: string;
  try {
    realCwd = await realpath(workspace.cwd);
  } catch {
    realCwd = resolve(workspace.cwd);
  }
  const paths = [realCwd];
  const topResult = await runGit(realCwd, ["rev-parse", "--show-toplevel"]);
  let isGit = false;
  if (topResult.exitCode === 0 && topResult.stdout.trim()) {
    isGit = true;
    const rawTop = topResult.stdout.trim();
    try {
      paths.push(await realpath(rawTop));
    } catch {
      paths.push(resolve(rawTop));
    }
  } else if (
    topResult.exitCode !== 0 &&
    !/not a git repository|must be run in a work tree/i.test(topResult.stderr)
  ) {
    throw new Error(
      `Could not inspect git repository at ${workspace.cwd}: ${
        topResult.stderr.trim() || `exit code ${topResult.exitCode}`
      }`,
    );
  }
  if (isGit) {
    const commonResult = await runGit(realCwd, ["rev-parse", "--git-common-dir"]);
    if (commonResult.exitCode !== 0 || !commonResult.stdout.trim()) {
      throw new Error(
        `Could not inspect git repository at ${workspace.cwd}: ${
          commonResult.stderr.trim() || `exit code ${commonResult.exitCode}`
        }`,
      );
    }
    try {
      paths.push(await realpath(resolve(realCwd, commonResult.stdout.trim())));
    } catch {
      paths.push(resolve(realCwd, commonResult.stdout.trim()));
    }
  }
  for (const path of [...new Set(paths)]) {
    if (allowedRoots.some((root) => isInside(path, root))) continue;
    throw new Error(
      `${path} is not in the shared folders. Add it, or a parent folder, in Settings > Plugins > Container Workspaces, or use the Own container.`,
    );
  }
}

export async function resolveTargetLayout(
  target: ContainerTarget,
  homeDir: string = homedir(),
  options: { createWorktreeFolder?: boolean } = {},
): Promise<{ top: string; mounts: MountSpec[] }> {
  if (target.mode === "shared") return resolveSharedLayout(target, homeDir, options);
  const workspace = target.workspaces[0];
  if (!workspace) throw new Error(`Container target ${target.id} has no workspace.`);
  return resolveWorkspaceLayout(workspace.cwd, homeDir);
}

export function targetOverrides(
  target: ContainerTarget,
  settings: ContainerSettingsValues,
): ContainerOverrides {
  if (target.mode === "shared") {
    return parseContainerOverrides(settings.shared);
  }
  const workspace = target.workspaces[0];
  return parseContainerOverrides(parseWorkspaceContainerConfig(workspace?.metadata));
}

export interface ResolvedTargetSettings {
  image: string;
  build?: ContainerSpec["build"];
  imageOrigin: ValueOrigin;
  memory: string;
  memoryBytes: number;
  memoryOrigin: ValueOrigin;
  cpus: number;
  cpusOrigin: ValueOrigin;
  pidsLimit: number;
  pidsOrigin: ValueOrigin;
  overrides: ContainerOverrides;
}

export async function resolveTargetSettings(
  target: ContainerTarget,
  settings: ContainerSettingsValues,
  options: {
    repositoryRoot: string;
    untrusted: boolean;
  },
): Promise<ResolvedTargetSettings> {
  const overrides = targetOverrides(target, settings);
  let repositoryImage: RepositoryImage | null = null;
  if (!overrides.image && target.mode !== "shared") {
    try {
      repositoryImage = await readRepositoryImage(options.repositoryRoot, options.untrusted);
    } catch (error) {
      throw new RepositoryImageError(error);
    }
  }
  let image = settings.image;
  let build: ContainerSpec["build"];
  let imageOrigin: ValueOrigin = "default";
  if (overrides.image) {
    image = overrides.image;
    imageOrigin = "override";
  } else if (repositoryImage?.kind === "image") {
    image = repositoryImage.image;
    imageOrigin = "repository";
  } else if (repositoryImage?.kind === "dockerfile") {
    const digest = sha256(
      await readFile(repositoryImage.dockerfile).catch((error) => {
        throw new RepositoryImageError(error);
      }),
    );
    image = `paseo-cw-${shortHash(target.id)}-${digest.slice(0, 12)}`;
    build = { dockerfile: repositoryImage.dockerfile, context: repositoryImage.context };
    imageOrigin = "repository";
  }
  const memory = (overrides.memory ?? settings.memory).trim();
  const memoryError = memoryValidationError(memory);
  if (memoryError) throw new Error(memoryError);
  const memoryBytes = parseMemoryBytes(memory);
  if (memoryBytes === null) throw new Error(memoryValidationError(memory) ?? "Invalid memory limit.");
  const cpus = overrides.cpus ?? settings.cpus;
  if (!Number.isFinite(cpus) || cpus <= 0) {
    throw new Error("CPUs must be a positive number.");
  }
  const pidsLimit = overrides.pidsLimit ?? settings.pidsLimit ?? DEFAULT_PIDS_LIMIT;
  if (!Number.isSafeInteger(pidsLimit) || pidsLimit <= 0) {
    throw new Error("Process limit must be a positive whole number.");
  }
  return {
    image,
    ...(build ? { build } : {}),
    imageOrigin,
    memory,
    memoryBytes,
    memoryOrigin: overrides.memory !== undefined ? "override" : "default",
    cpus,
    cpusOrigin: overrides.cpus !== undefined ? "override" : "default",
    pidsLimit,
    pidsOrigin: overrides.pidsLimit !== undefined ? "override" : "default",
    overrides,
  };
}

export async function buildContainerSpec(
  workspace: ContainerWorkspace,
  settings: ContainerSettingsValues,
  options: {
    host?: HostInfo;
    codexDir?: string;
    paseoHomeHash?: string;
  } = {},
): Promise<ContainerSpec> {
  return buildTargetSpec(
    resolveContainerTarget(workspace, { settings }),
    settings,
    options,
  );
}

export async function buildTargetSpec(
  target: ContainerTarget,
  settings: ContainerSettingsValues,
  options: {
    host?: HostInfo;
    codexDir?: string;
    paseoHomeHash?: string;
    worktreesRoot?: string;
    paseoHome?: string;
  } = {},
): Promise<ContainerSpec> {
  const workspace = target.workspaces[0];
  if (!workspace) throw new Error(`Container target ${target.id} has no workspace.`);
  const host = options.host ?? defaultHostInfo();
  const homeHash = options.paseoHomeHash ?? paseoHomeLabel(defaultPaseoHome());
  const layoutTarget =
    target.mode === "shared"
      ? {
          ...target,
          ...(target.worktreesRoot || !options.worktreesRoot
            ? {}
            : { worktreesRoot: options.worktreesRoot }),
          ...(target.paseoHome || !options.paseoHome ? {} : { paseoHome: options.paseoHome }),
        }
      : target;
  const layout = await resolveTargetLayout(layoutTarget, host.homeDir);
  const values = await resolveTargetSettings(target, settings, {
    repositoryRoot: layout.top,
    untrusted: target.mode === "shared" ? false : workspace.untrusted === true,
  });
  const env = {
    HOME: HOME_PATH,
    USER: host.username,
    PATH: CONTAINER_PATH,
    LANG: "C.UTF-8",
  };
  const mounts = layout.mounts;
  if (options.codexDir && !mounts.some((mount) => mount.target === options.codexDir)) {
    mounts.push({ source: options.codexDir, target: options.codexDir, readonly: true });
  }
  const volume = target.volumeName;
  const user = `${host.uid}:${host.gid}`;
  const fingerprint = sha256(
    JSON.stringify({
      configVersion: CONTAINER_CONFIG_VERSION,
      target: target.id,
      mode: target.mode,
      image: values.image,
      user,
      env,
      mounts,
      volume,
      network: NETWORK_NAME,
      publish: `127.0.0.1::${CODEX_EXEC_SERVER_PORT}`,
      command: ["sleep", "infinity"],
      init: true,
      home: homeHash,
    }),
  );
  const workspaceLabel = target.mode === "shared" ? "shared" : workspace.id;
  return {
    containerName: target.containerName,
    volumeName: volume,
    image: values.image,
    build: values.build,
    memory: values.memory,
    memoryBytes: values.memoryBytes,
    cpus: values.cpus,
    pidsLimit: values.pidsLimit,
    origins: {
      image: values.imageOrigin,
      memory: values.memoryOrigin,
      cpus: values.cpusOrigin,
      pidsLimit: values.pidsOrigin,
    },
    overrides: values.overrides,
    user,
    env,
    mounts,
    network: NETWORK_NAME,
    labels: {
      [CONTAINER_LABEL]: "1",
      [WORKSPACE_LABEL]: workspaceLabel,
      [TARGET_LABEL]: target.id,
      [MODE_LABEL]: target.mode,
      [SPEC_LABEL]: fingerprint,
      [HOME_LABEL]: homeHash,
      [LIMITS_LABEL]: `${values.memory}|${values.cpus}|${values.pidsLimit}`,
      [MEMORY_LABEL]: values.memory,
      [IMAGE_LABEL]: values.image,
    },
    fingerprint,
  };
}

export function containerRunArgs(
  spec: ContainerSpec,
  options: { containerPath?: string } = {},
): string[] {
  const args = [
    "run",
    "-d",
    // Every download is confirmed by the user; `docker run` must not make one by itself.
    "--pull",
    "never",
    "--name",
    spec.containerName,
    "--init",
    "--memory",
    spec.memory,
    "--memory-swap",
    spec.memory,
    "--cpus",
    String(spec.cpus),
    "--pids-limit",
    String(spec.pidsLimit),
    "--user",
    spec.user,
  ];
  for (const [key, value] of Object.entries(spec.labels)) {
    args.push("--label", `${key}=${value}`);
  }
  for (const [key, value] of Object.entries(spec.env)) {
    const resolved = key === "PATH" && options.containerPath ? options.containerPath : value;
    args.push("-e", `${key}=${resolved}`);
  }
  for (const mount of spec.mounts) {
    args.push("-v", `${mount.source}:${mount.target}${mount.readonly ? ":ro" : ""}`);
  }
  args.push("-v", `${spec.volumeName}:${HOME_PATH}`);
  args.push("--network", spec.network);
  args.push("--publish", `127.0.0.1::${CODEX_EXEC_SERVER_PORT}`);
  // Images such as maven and gradle ship an entrypoint that expects root or runs setup.
  args.push("--entrypoint", "");
  args.push(spec.image, "sleep", "infinity");
  return args;
}

interface InspectedContainer {
  Config?: { Labels?: Record<string, string> | null; Image?: string };
  State?: { Running?: boolean; StartedAt?: string };
  HostConfig?: {
    Memory?: number | null;
    MemorySwap?: number | null;
    NanoCpus?: number | null;
    PidsLimit?: number | null;
  };
}

function parseInspect<T>(result: DockerResult, what: string): T {
  try {
    const parsed: unknown = JSON.parse(result.stdout);
    if (Array.isArray(parsed)) {
      if (parsed.length === 0) throw new Error("empty inspect result");
      return parsed[0] as T;
    }
    if (typeof parsed === "object" && parsed !== null) return parsed as T;
    throw new Error("unexpected inspect result");
  } catch (error) {
    throw new Error(`Failed to parse docker inspect output for ${what}: ${(error as Error).message}`);
  }
}

async function inspectContainer(docker: DockerCli, name: string): Promise<InspectedContainer | null> {
  const result = await docker.run(["container", "inspect", name]);
  if (result.exitCode !== 0) {
    if (isNotFound(result)) return null;
    const detail = result.stderr.trim() || `exit code ${result.exitCode}`;
    throw new Error(`Failed to inspect container ${name}: ${detail}`);
  }
  return parseInspect<InspectedContainer>(result, `container ${name}`);
}

function labelTargetDescription(target: ContainerTarget): string {
  return target.mode === "shared"
    ? "the shared container"
    : `workspace ${target.workspaces[0]?.id ?? target.id}`;
}

function assertOurLabels(
  labels: Record<string, string> | null | undefined,
  target: ContainerTarget,
  homeHash: string,
  what: string,
): void {
  if (labels?.[CONTAINER_LABEL] !== "1" || labels?.[HOME_LABEL] !== homeHash) {
    throw new UnsafeContainerError(
      `${what} exists but is not managed by Container Workspaces for ${labelTargetDescription(target)}.`,
    );
  }
  const targetLabel = labels?.[TARGET_LABEL];
  if (targetLabel !== undefined) {
    if (targetLabel !== target.id) {
      throw new UnsafeContainerError(
        `${what} exists but belongs to another Container Workspaces target than ${labelTargetDescription(target)}.`,
      );
    }
    return;
  }
  const owner = target.workspaces[0];
  if (target.mode !== "own" || !owner || labels?.[WORKSPACE_LABEL] !== owner.id) {
    throw new UnsafeContainerError(
      `${what} exists but is not managed by Container Workspaces for ${labelTargetDescription(target)}.`,
    );
  }
}

function targetLabels(target: ContainerTarget): Record<string, string> {
  const workspace = target.workspaces[0];
  return {
    [WORKSPACE_LABEL]: target.mode === "shared" ? "shared" : workspace?.id ?? target.id,
    [TARGET_LABEL]: target.id,
    [MODE_LABEL]: target.mode,
  };
}

async function checkExistingNetwork(docker: DockerCli): Promise<"missing" | "ok"> {
  const result = await docker.run(["network", "inspect", NETWORK_NAME]);
  if (result.exitCode !== 0) {
    if (!isNotFound(result)) {
      const detail = result.stderr.trim() || `exit code ${result.exitCode}`;
      throw new Error(`Failed to inspect Docker network ${NETWORK_NAME}: ${detail}`);
    }
    return "missing";
  }
  const network = parseInspect<{
    Labels?: Record<string, string> | null;
    Options?: Record<string, string> | null;
  }>(result, `network ${NETWORK_NAME}`);
  if (network.Labels?.[CONTAINER_LABEL] !== "1") {
    throw new Error(
      `Docker network ${NETWORK_NAME} exists but is not managed by Container Workspaces. Choose another Docker network or remove it.`,
    );
  }
  if (network.Options?.["com.docker.network.bridge.enable_icc"] !== "false") {
    throw new Error(
      `Docker network ${NETWORK_NAME} does not have inter-container communication disabled.`,
    );
  }
  return "ok";
}

async function ensureNetwork(docker: DockerCli): Promise<void> {
  if ((await checkExistingNetwork(docker)) === "ok") return;
  const created = await docker.run([
    "network",
    "create",
    "--driver",
    "bridge",
    "--opt",
    "com.docker.network.bridge.enable_icc=false",
    "--label",
    `${CONTAINER_LABEL}=1`,
    NETWORK_NAME,
  ]);
  if (created.exitCode === 0) return;
  const detail = created.stderr.trim() || created.stdout.trim() || `exit code ${created.exitCode}`;
  if (/already exists/i.test(detail) && (await checkExistingNetwork(docker)) === "ok") {
    return;
  }
  throw new Error(`Failed to create Docker network ${NETWORK_NAME}: ${detail}`);
}

async function ensureVolume(
  docker: DockerCli,
  spec: ContainerSpec,
  target: ContainerTarget,
  homeHash: string,
): Promise<{ created: boolean }> {
  const result = await docker.run(["volume", "inspect", spec.volumeName]);
  if (result.exitCode !== 0) {
    if (!isNotFound(result)) {
      const detail = result.stderr.trim() || `exit code ${result.exitCode}`;
      throw new Error(`Failed to inspect volume ${spec.volumeName}: ${detail}`);
    }
    const args = [
      "volume",
      "create",
      "--label",
      `${CONTAINER_LABEL}=1`,
      "--label",
      `${HOME_LABEL}=${homeHash}`,
    ];
    for (const [key, value] of Object.entries(targetLabels(target))) {
      args.push("--label", `${key}=${value}`);
    }
    args.push(spec.volumeName);
    await docker.runOrThrow(args);
    return { created: true };
  }
  const volume = parseInspect<{ Labels?: Record<string, string> | null }>(
    result,
    `volume ${spec.volumeName}`,
  );
  assertOurLabels(volume.Labels, target, homeHash, `Volume ${spec.volumeName}`);
  return { created: false };
}

async function ensureImage(
  docker: DockerCli,
  spec: ContainerSpec,
  options: {
    onProgress?: (message: string) => void | Promise<void>;
    onPullOutput?: (text: string) => void;
    isApproved: (image: string) => Promise<boolean>;
    signal?: AbortSignal;
  },
): Promise<string> {
  let result = await docker.run(["image", "inspect", spec.image]);
  if (result.exitCode !== 0) {
    if (!isNotFound(result)) {
      const detail = result.stderr.trim() || `exit code ${result.exitCode}`;
      throw new Error(plainImageDownloadError(spec.image, detail));
    }
    if (!(await options.isApproved(spec.image))) {
      if (spec.build) {
        throw new DownloadNotApprovedError(
          "dockerfile",
          spec.image,
          dockerfileNotApprovedMessage(spec.image),
        );
      }
      throw new DownloadNotApprovedError(
        "image",
        spec.image,
        imageNotApprovedMessage(spec.image),
      );
    }
    if (spec.build) {
      await options.onProgress?.(BUILDING_IMAGE_MESSAGE);
      const build = await docker.run(
        [
          "build",
          "-t",
          spec.image,
          "-f",
          spec.build.dockerfile,
          spec.build.context,
        ],
        options.signal ? { signal: options.signal } : undefined,
      );
      if (build.exitCode !== 0) {
        const detail = build.stderr.trim() || build.stdout.trim() || `exit code ${build.exitCode}`;
        throw new Error(plainImageBuildError(spec.image, detail, spec.build.dockerfile));
      }
    } else {
      await options.onProgress?.(DOWNLOADING_IMAGE_MESSAGE);
      const pull = await docker.run(["pull", spec.image], {
        onOutput: (chunk) => options.onPullOutput?.(chunk.text),
        ...(options.signal ? { signal: options.signal } : {}),
      });
      if (pull.exitCode !== 0) {
        const detail = pull.stderr.trim() || pull.stdout.trim() || `exit code ${pull.exitCode}`;
        throw new Error(plainImageDownloadError(spec.image, detail));
      }
    }
    result = await docker.run(["image", "inspect", spec.image]);
    if (result.exitCode !== 0) {
      const detail = result.stderr.trim() || `exit code ${result.exitCode}`;
      throw new Error(plainImageDownloadError(spec.image, detail));
    }
  }
  return containerPathForImage(imagePathFromInspect(result.stdout));
}

async function writePathProfile(
  docker: DockerCli,
  container: string,
  containerPath: string,
): Promise<void> {
  const result = await docker.run([
    "exec",
    container,
    "sh",
    "-c",
    WRITE_PATH_PROFILE_SCRIPT,
    "sh",
    `export PATH=${shellSingleQuote(containerPath)}`,
  ]);
  if (result.exitCode !== 0) {
    const detail = result.stderr.trim() || `exit code ${result.exitCode}`;
    throw new Error(`Failed to set the image PATH in container ${container}: ${detail}`);
  }
}

export const ADD_USER_SCRIPT = `[ -w /etc/passwd ] || exit 0
grep -q "^[^:]*:[^:]*:$1:" /etc/passwd && exit 0
name="$3"
if grep -q "^$name:" /etc/passwd; then name="$name-host"; fi
printf '%s:x:%s:%s::%s:/bin/bash\\n' "$name" "$1" "$2" "$HOME" >> /etc/passwd`;

/**
 * Give the host user a name inside the container. Without one the prompt says "I have no name!",
 * and tools that look up the home folder by user, such as older JDKs, do not find it.
 */
async function addUserEntry(
  docker: DockerCli,
  container: string,
  spec: ContainerSpec,
  log: (message: string) => void,
): Promise<void> {
  const [uid, gid] = spec.user.split(":");
  const result = await docker.run([
    "exec",
    "--user",
    "0",
    container,
    "sh",
    "-c",
    ADD_USER_SCRIPT,
    "sh",
    uid,
    gid,
    spec.env.USER,
  ]);
  if (result.exitCode !== 0) {
    log(`Could not name the user in container ${container}: ${result.stderr.trim()}`);
  }
}

export const CHECK_TOOLS_SCRIPT = `for tool in ${[...REQUIRED_TOOLS, ...EXPECTED_TOOLS].join(" ")}; do command -v "$tool" >/dev/null 2>&1 || printf "%s\\n" "$tool"; done`;

/** Looks inside the image, in a throwaway container, before any container of ours is replaced. */
async function missingImageTools(docker: DockerCli, image: string): Promise<string[]> {
  const result = await docker.run([
    "run",
    "--rm",
    "--pull",
    "never",
    "--network",
    "none",
    "--entrypoint",
    "sh",
    image,
    "-c",
    CHECK_TOOLS_SCRIPT,
  ]);
  if (result.exitCode !== 0) {
    const detail = result.stderr.trim() || result.stdout.trim() || `exit code ${result.exitCode}`;
    if (/"sh": executable file not found/.test(detail)) return ["sh"];
    throw new Error(`Failed to check the tools in image ${image}: ${detail}`);
  }
  return result.stdout
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
}

export interface ManagedContainerRow {
  containerName: string;
  targetId: string;
  mode: ContainerMode;
  workspaceId: string;
  home: string;
  running: boolean;
  image: string | null;
  memoryLimit: string | null;
  cpuLimit: number | null;
  pidsLimit: number | null;
}

export interface ManagedVolumeRow {
  volumeName: string;
  targetId: string;
  mode: ContainerMode;
  workspaceId: string;
  home: string;
}

export function formatMemorySize(bytes: number): string {
  if (bytes >= 1024 ** 3) {
    const value = bytes / 1024 ** 3;
    return `${Number.isInteger(value) ? value : value.toFixed(1)} GB`;
  }
  if (bytes >= 1024 ** 2) {
    const value = bytes / 1024 ** 2;
    return `${Number.isInteger(value) ? value : value.toFixed(1)} MB`;
  }
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${Math.round(bytes)} B`;
}

export interface ContainerUsageStats {
  cpuPercent: number;
  memoryBytes: number;
  memoryLimitBytes: number | null;
}

export interface DiskUsageResult {
  containers: Map<string, number | null>;
  volumes: Map<string, number | null>;
  errors: string[];
}

export interface TargetResourceState {
  containerExists: boolean;
  containerRunning: boolean;
  homeExists: boolean;
}

export function parseDockerSize(value: string): number | null {
  const match = /^([0-9]+(?:\.[0-9]+)?)\s*([A-Za-z]*)$/.exec(value.trim());
  if (!match) return null;
  const amount = Number(match[1]);
  if (!Number.isFinite(amount)) return null;
  const unit = (match[2] ?? "B").toLowerCase();
  const factors: Record<string, number> = {
    "": 1,
    b: 1,
    k: 1000,
    kb: 1000,
    kib: 1024,
    m: 1000 ** 2,
    mb: 1000 ** 2,
    mib: 1024 ** 2,
    g: 1000 ** 3,
    gb: 1000 ** 3,
    gib: 1024 ** 3,
    t: 1000 ** 4,
    tb: 1000 ** 4,
    tib: 1024 ** 4,
  };
  const factor = factors[unit];
  if (factor === undefined) return null;
  return Math.max(0, Math.round(amount * factor));
}

export interface ContainerManagerOptions {
  host?: HostInfo;
  downloads?: ImageDownloadApprovals;
  codexDir?: string;
  paseoHome?: string;
  worktreesRoot?: string;
  failureDir?: string;
  log?: (message: string) => void;
}

interface EnsureObservation {
  existedBefore: boolean;
  wasRunningBefore: boolean;
  created: boolean;
  recreated: boolean;
  startedExisting: boolean;
  volumeCreated: boolean;
}

export class ContainerManager {
  private readonly host: HostInfo;
  private readonly downloads?: ImageDownloadApprovals;
  private readonly codexDir?: string;
  private readonly worktreesRoot: string;
  private readonly paseoHome: string;
  private readonly homeHash: string;
  private readonly failureDir?: string;
  private readonly log: (message: string) => void;
  private readonly inFlight = new Map<
    string,
    { generation: number; promise: Promise<EnsureResult> }
  >();
  private readonly generations = new Map<string, number>();
  private readonly imageTools = new Map<string, string[]>();
  private readonly imagePulls = new Map<string, string>();
  private readonly pendingReasons = new Map<string, string>();
  private readonly preparations = new Map<string, PreparationState>();
  private readonly pullBuffers = new Map<string, string>();
  private readonly preparationControllers = new Map<string, AbortController>();
  private readonly settling = new Map<string, Promise<void>>();
  private readonly refused = new Map<string, { change: string; at: number; reason: unknown }>();

  constructor(options: ContainerManagerOptions = {}) {
    this.host = options.host ?? defaultHostInfo();
    this.downloads = options.downloads;
    this.codexDir = options.codexDir;
    const paseoHome = options.paseoHome ?? defaultPaseoHome();
    this.paseoHome = paseoHome;
    this.worktreesRoot = options.worktreesRoot ?? join(paseoHome, "worktrees");
    this.homeHash = paseoHomeLabel(paseoHome);
    this.failureDir = options.failureDir;
    this.log = options.log ?? ((message) => console.warn(message));
  }

  private generationOf(workspaceId: string): number {
    return this.generations.get(workspaceId) ?? 0;
  }

  private async clearFailureFile(target: ContainerTarget): Promise<void> {
    if (!this.failureDir) return;
    await rm(failureFilePath(this.failureDir, target.containerName), {
      force: true,
    }).catch(() => {});
  }

  isDownloadingContainer(containerName: string): boolean {
    return this.imagePulls.has(containerName);
  }

  pendingReason(targetId: string): string | null {
    return this.pendingReasons.get(targetId) ?? null;
  }

  preparation(targetId: string): PreparationState | null {
    const state = this.preparations.get(targetId);
    return state ? { ...state } : null;
  }

  async cancelPreparation(target: ContainerTarget): Promise<void> {
    this.generations.set(target.id, this.generationOf(target.id) + 1);
    this.preparations.delete(target.id);
    this.pullBuffers.delete(target.id);
    this.imagePulls.delete(target.containerName);
    this.preparationControllers.get(target.id)?.abort();
    await this.clearFailureFile(target);
  }

  cancelAllPreparations(): void {
    for (const [targetId, controller] of this.preparationControllers) {
      this.generations.set(targetId, this.generationOf(targetId) + 1);
      controller.abort();
    }
    this.preparationControllers.clear();
    this.preparations.clear();
    this.pullBuffers.clear();
    this.imagePulls.clear();
  }

  dispose(): void {
    this.cancelAllPreparations();
  }

  private async updateProgress(
    target: ContainerTarget,
    message: string,
    generation: number,
  ): Promise<void> {
    if (this.generationOf(target.id) !== generation) return;
    const current = this.preparations.get(target.id);
    if (current?.message === message) return;
    this.preparations.set(target.id, { message, cancellable: true });
    await this.writeProgressFile(target, message);
  }

  private async writeProgressFile(target: ContainerTarget, message: string): Promise<void> {
    if (!this.failureDir) return;
    const file = failureFilePath(this.failureDir, target.containerName);
    try {
      await mkdir(this.failureDir, { recursive: true });
      await writeFile(file, formatFailureFile(target, `${PROGRESS_LINE_PREFIX}${message}`), "utf8");
    } catch {
      // Progress display is best-effort.
    }
  }

  /**
   * Present from `docker run` until the setup after it ends, so a container left half-made by
   * a timeout or a crash is replaced instead of used.
   */
  private setupMarker(target: ContainerTarget): string | null {
    return this.failureDir ? join(this.failureDir, `${target.containerName}.setup`) : null;
  }

  private async setupUnfinished(target: ContainerTarget): Promise<boolean> {
    const marker = this.setupMarker(target);
    if (!marker) return false;
    try {
      await access(marker);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Ends a replacement: a new container whose setup ended takes over, otherwise it is removed
   * and the previous one gets its name back. Also repairs what a crash left halfway.
   */
  private settlePrevious(target: ContainerTarget, docker: DockerCli): Promise<void> {
    let run = this.settling.get(target.id);
    if (!run) {
      run = this.settle(target, docker).finally(() => this.settling.delete(target.id));
      this.settling.set(target.id, run);
    }
    return run;
  }

  private async settle(target: ContainerTarget, docker: DockerCli): Promise<void> {
    const name = target.containerName;
    const previousName = `${name}${PREVIOUS_SUFFIX}`;
    const previous = await inspectContainer(docker, previousName);
    if (!previous) return;
    assertOurLabels(previous.Config?.Labels, target, this.homeHash, `Container ${previousName}`);
    const current = await inspectContainer(docker, name);
    if (current) {
      assertOurLabels(current.Config?.Labels, target, this.homeHash, `Container ${name}`);
      if (!(await this.setupUnfinished(target))) {
        await docker.runOrThrow(["rm", "-f", previousName]);
        return;
      }
      await docker.runOrThrow(["rm", "-f", name]);
    }
    // First: if the answer to the rename is lost, the marker must not condemn the previous one.
    const marker = this.setupMarker(target);
    if (marker) await rm(marker, { force: true });
    await docker.runOrThrow(["rename", previousName, name]);
  }

  private async writeFailureFile(target: ContainerTarget, message: string): Promise<string | null> {
    if (!this.failureDir) return null;
    const file = failureFilePath(this.failureDir, target.containerName);
    try {
      await mkdir(this.failureDir, { recursive: true });
      await writeFile(file, formatFailureFile(target, message), "utf8");
      return file;
    } catch {
      return null;
    }
  }

  private async cleanupCancelled(
    target: ContainerTarget,
    docker: DockerCli,
    observation?: EnsureObservation,
  ): Promise<void> {
    try {
      if (observation?.created || observation?.recreated) {
        const container = await inspectContainer(docker, target.containerName);
        if (container) {
          assertOurLabels(
            container.Config?.Labels,
            target,
            this.homeHash,
            `Container ${target.containerName}`,
          );
          const result = await docker.run(["rm", "-f", target.containerName]);
          if (result.exitCode !== 0 && !isNotFound(result)) {
            const detail = result.stderr.trim() || `exit code ${result.exitCode}`;
            throw new Error(`Failed to remove cancelled container ${target.containerName}: ${detail}`);
          }
        }
        if (observation.volumeCreated) {
          const volumeResult = await docker.run(["volume", "inspect", target.volumeName]);
          if (volumeResult.exitCode === 0) {
            const inspected = parseInspect<{ Labels?: Record<string, string> | null }>(
              volumeResult,
              `volume ${target.volumeName}`,
            );
            assertOurLabels(
              inspected.Labels,
              target,
              this.homeHash,
              `Volume ${target.volumeName}`,
            );
            const result = await docker.run(["volume", "rm", target.volumeName]);
            if (result.exitCode !== 0 && !isNotFound(result)) {
              const detail = result.stderr.trim() || `exit code ${result.exitCode}`;
              throw new Error(
                `Failed to remove cancelled volume ${target.volumeName}: ${detail}`,
              );
            }
          }
        }
      } else if (observation?.startedExisting && !observation.wasRunningBefore) {
        const container = await inspectContainer(docker, target.containerName);
        if (container?.State?.Running) {
          await docker.run(["stop", target.containerName]);
        }
      }
      await this.clearFailureFile(target);
    } catch (error) {
      this.log(
        `Could not remove cancelled resources for ${labelTargetDescription(target)}: ${errorMessage(error)}`,
      );
    }
  }

  ensure(workspace: ContainerWorkspace, context: ContainerContext): Promise<EnsureResult> {
    const target = resolveContainerTarget(workspace, {
      settings: context.settings,
      worktreesRoot: this.worktreesRoot,
      sharedFolders: context.settings.shared.folders,
      paseoHome: this.paseoHome,
      paseoHomeHash: this.homeHash,
    });
    return this.ensureTarget(target, context);
  }

  async waitForInFlight(targetId: string): Promise<void> {
    const entry = this.inFlight.get(targetId);
    if (!entry) return;
    await entry.promise.catch(() => {});
  }

  ensureTarget(target: ContainerTarget, context: ContainerContext): Promise<EnsureResult> {
    const start = (): Promise<EnsureResult> => {
      const existing = this.inFlight.get(target.id);
      if (!existing) return this.startEnsureTarget(target, context);
      if (existing.generation === this.generationOf(target.id)) return existing.promise;
      return existing.promise.catch(() => {}).then(() => start());
    };
    return start();
  }

  private startEnsureTarget(
    target: ContainerTarget,
    context: ContainerContext,
  ): Promise<EnsureResult> {
    const generation = this.generationOf(target.id);
    const controller = new AbortController();
    this.preparationControllers.set(target.id, controller);
    const promise = (async () => {
      const workspace = target.workspaces[0];
      if (workspace) {
        await assertSharedWorkspaceInMounts(target, workspace, this.host.homeDir);
      }
      return this.ensureInner(target, context, generation, controller.signal);
    })().finally(() => {
      if (this.preparationControllers.get(target.id) === controller) {
        this.preparationControllers.delete(target.id);
      }
      const current = this.inFlight.get(target.id);
      if (current?.promise === promise) this.inFlight.delete(target.id);
    });
    this.inFlight.set(target.id, { generation, promise });
    return promise;
  }

  private async ensureInner(
    target: ContainerTarget,
    context: ContainerContext,
    generation: number,
    signal: AbortSignal,
  ): Promise<EnsureResult> {
    await this.clearFailureFile(target);
    this.preparations.delete(target.id);
    this.pullBuffers.delete(target.id);
    const observation: EnsureObservation = {
      existedBefore: false,
      wasRunningBefore: false,
      created: false,
      recreated: false,
      startedExisting: false,
      volumeCreated: false,
    };
    try {
      const result = await this.ensureContainer(target, context, generation, observation, signal);
      if (this.generationOf(target.id) !== generation) {
        await this.cleanupCancelled(target, context.docker, observation);
        throw new PreparationCancelledError();
      }
      await this.clearFailureFile(target);
      if (result.pendingReason) this.pendingReasons.set(target.id, result.pendingReason);
      else this.pendingReasons.delete(target.id);
      return result;
    } catch (error) {
      this.pendingReasons.delete(target.id);
      const generationChanged = this.generationOf(target.id) !== generation;
      if (generationChanged) {
        await this.cleanupCancelled(target, context.docker, observation);
        if (error instanceof Error && error.name === "AbortError") {
          throw new PreparationCancelledError();
        }
      } else if (
        error instanceof PreparationCancelledError ||
        (error instanceof Error && error.name === "AbortError")
      ) {
        await this.cleanupCancelled(target, context.docker, observation);
        if (error instanceof Error && error.name === "AbortError") {
          throw new PreparationCancelledError();
        }
      } else {
        if (observation.created || observation.recreated) {
          await this.cleanupCancelled(target, context.docker, observation);
        }
        const message = errorMessage(error);
        const file = await this.writeFailureFile(
          target,
          error instanceof UnsafeContainerError ? `${UNSAFE_LINE}\n${message}` : message,
        );
        if (file && this.generationOf(target.id) !== generation) {
          await rm(file, { force: true }).catch(() => {});
        }
      }
      throw error;
    } finally {
      this.preparations.delete(target.id);
      this.pullBuffers.delete(target.id);
    }
  }

  private limitDiffs(
    existing: InspectedContainer,
    spec: ContainerSpec,
  ): { memory: boolean; cpus: boolean; pids: boolean } {
    const host = existing.HostConfig;
    if (
      host &&
      (host.Memory !== undefined ||
        host.MemorySwap !== undefined ||
        host.NanoCpus !== undefined ||
        host.PidsLimit !== undefined)
    ) {
      return {
        memory:
          (host.Memory !== undefined && host.Memory !== spec.memoryBytes) ||
          (host.MemorySwap !== undefined && host.MemorySwap !== spec.memoryBytes),
        cpus:
          host.NanoCpus !== undefined &&
          host.NanoCpus !== Math.round(spec.cpus * 1_000_000_000),
        pids: host.PidsLimit !== undefined && host.PidsLimit !== spec.pidsLimit,
      };
    }
    const label = existing.Config?.Labels?.[LIMITS_LABEL];
    if (label !== undefined) {
      const [memory = "", cpus = "", pids = ""] = label.split("|");
      return {
        memory: memory !== spec.memory,
        cpus: cpus !== String(spec.cpus),
        pids: pids !== String(spec.pidsLimit),
      };
    }
    return { memory: false, cpus: false, pids: false };
  }

  private limitsMatch(existing: InspectedContainer, spec: ContainerSpec): boolean {
    const diffs = this.limitDiffs(existing, spec);
    return !diffs.memory && !diffs.cpus && !diffs.pids;
  }

  private async readMemoryUsageBytes(
    docker: DockerCli,
    containerName: string,
  ): Promise<number | null> {
    try {
      const result = await docker.run([
        "stats",
        "--no-stream",
        "--no-trunc",
        "--format",
        "{{.Name}}\t{{.MemUsage}}",
        containerName,
      ]);
      if (result.exitCode !== 0) return null;
      const line = result.stdout.split("\n").find((entry) => entry.trim());
      if (!line) return null;
      const [rawName, ...rest] = line.split("\t");
      if (!rawName || rawName.trim().replace(/^\/+/, "") !== containerName) {
        return null;
      }
      const memory = rest.join("\t");
      const [used] = memory.split("/");
      return parseDockerSize(used ?? "");
    } catch {
      return null;
    }
  }

  private async applyLimits(
    docker: DockerCli,
    target: ContainerTarget,
    spec: ContainerSpec,
    existing: InspectedContainer,
  ): Promise<{ updated: boolean; pendingReason?: string }> {
    const diffs = this.limitDiffs(existing, spec);
    if (!diffs.memory && !diffs.cpus && !diffs.pids) return { updated: false };
    const host = existing.HostConfig;
    const labels = existing.Config?.Labels;
    const labelMemory =
      parseMemoryBytes(labels?.[LIMITS_LABEL]?.split("|")[0] ?? "") ??
      parseMemoryBytes(labels?.[MEMORY_LABEL] ?? "");
    const currentMemoryBytes =
      typeof host?.Memory === "number" && host.Memory > 0 ? host.Memory : labelMemory;
    let applyMemory = diffs.memory;
    let pendingReason: string | undefined;
    if (
      diffs.memory &&
      existing.State?.Running === true &&
      currentMemoryBytes !== null &&
      spec.memoryBytes < currentMemoryBytes
    ) {
      const used = await this.readMemoryUsageBytes(docker, spec.containerName);
      const safeLimit = Math.floor(spec.memoryBytes * 0.9);
      if (used === null) {
        applyMemory = false;
        pendingReason = `Container memory use could not be read, so the limit stays at ${formatMemorySize(currentMemoryBytes)} instead of ${formatMemorySize(spec.memoryBytes)}: stop some work or restart the container.`;
      } else if (used > safeLimit) {
        applyMemory = false;
        pendingReason = `Container uses ${formatMemorySize(used)}, the new limit is ${formatMemorySize(spec.memoryBytes)}: stop some work or restart the container.`;
      }
    }
    const args = ["update"];
    if (applyMemory) args.push("--memory", spec.memory, "--memory-swap", spec.memory);
    if (diffs.cpus) args.push("--cpus", String(spec.cpus));
    if (diffs.pids) args.push("--pids-limit", String(spec.pidsLimit));
    let updated = false;
    let dockerError: string | null = null;
    if (args.length > 1) {
      try {
        const result = await docker.run([...args, spec.containerName]);
        if (result.exitCode === 0) {
          updated = true;
        } else {
          dockerError =
            result.stderr.trim() || result.stdout.trim() || `exit code ${result.exitCode}`;
        }
      } catch (error) {
        dockerError = errorMessage(error);
      }
    }
    if (dockerError !== null) {
      const detail = `Could not update container limits for ${labelTargetDescription(target)}: ${dockerError}`;
      return {
        updated: false,
        pendingReason: pendingReason ? `${pendingReason} ${detail}` : detail,
      };
    }
    return pendingReason !== undefined ? { updated, pendingReason } : { updated };
  }

  /** Throws for an image the launch scripts cannot use; returns the other missing tools. */
  private async checkImage(docker: DockerCli, image: string): Promise<string[]> {
    // Kept by image id, so a waiting change does not start a new check at every retry.
    const inspected = await docker.run(["image", "inspect", "--format", "{{.Id}}", image]);
    const id = inspected.stdout.trim();
    const cached = id.startsWith("sha256:") ? this.imageTools.get(id) : undefined;
    const missing = cached ?? (await missingImageTools(docker, image));
    if (id.startsWith("sha256:")) this.imageTools.set(id, missing);
    const required = missing.filter((tool) =>
      (REQUIRED_TOOLS as readonly string[]).includes(tool),
    );
    if (required.length > 0) {
      throw new Error(
        `Image "${image}" has no ${required.join(" or ")}. Choose an image with bash and setsid.`,
      );
    }
    if (missing.length > 0) this.log(`Container image ${image} has no ${missing.join(", ")}.`);
    return missing;
  }

  /** Why the container cannot be replaced now: null when it can, "" for processes in it. */
  private async busyReason(
    context: ContainerContext,
    containerName: string,
    running: boolean | undefined,
  ): Promise<string | null> {
    if (!running) return null;
    const processes = await listContainerProcesses(context.docker, containerName);
    if (processes === null) return "";
    if (processes.some((process) => !isIdleContainerProcess(process.command))) return "";
    // The exec-server counts as idle, but Codex stays connected to it during a turn.
    const codex = processes.some((process) => /(^|\/)codex exec-server\b/.test(process.command));
    return codex && (await context.codexTurnRunning?.()) ? CODEX_TURN_REASON : null;
  }

  private async ensureContainer(
    target: ContainerTarget,
    context: ContainerContext,
    generation: number,
    observation: EnsureObservation,
    signal: AbortSignal,
  ): Promise<EnsureResult> {
    const { docker, settings } = context;
    const workspace = target.workspaces[0];
    if (!workspace) throw new Error(`Container target ${target.id} has no workspace.`);
    let spec: ContainerSpec;
    try {
      spec = await buildTargetSpec(target, settings, {
        host: this.host,
        codexDir: this.codexDir,
        paseoHomeHash: this.homeHash,
        worktreesRoot: this.worktreesRoot,
        paseoHome: this.paseoHome,
      });
    } catch (error) {
      // A wrong repository file never stops a container that works.
      // The target or its folders are no longer valid.
      if (!(error instanceof RepositoryImageError)) {
        throw new UnsafeContainerError(errorMessage(error));
      }
      await this.settlePrevious(target, docker);
      const kept = await inspectContainer(docker, target.containerName);
      if (!kept || (await this.setupUnfinished(target))) throw error;
      assertOurLabels(
        kept.Config?.Labels,
        target,
        this.homeHash,
        `Container ${target.containerName}`,
      );
      observation.existedBefore = true;
      observation.wasRunningBefore = kept.State?.Running === true;
      return this.keepExisting(target, context.docker, generation, observation, kept, error);
    }
    let existing = await inspectContainer(docker, spec.containerName);
    let unfinished = Boolean(existing) && (await this.setupUnfinished(target));
    if (!existing || unfinished) {
      await this.settlePrevious(target, docker);
      existing = await inspectContainer(docker, spec.containerName);
      unfinished = Boolean(existing) && (await this.setupUnfinished(target));
    }
    observation.existedBefore = Boolean(existing);
    observation.wasRunningBefore = existing?.State?.Running === true;
    let recreated = false;
    let needsRecreate = false;
    if (existing) {
      assertOurLabels(
        existing.Config?.Labels,
        target,
        this.homeHash,
        `Container ${spec.containerName}`,
      );
      const existingFingerprint = existing.Config?.Labels?.[SPEC_LABEL];
      if (existingFingerprint === spec.fingerprint && !unfinished) {
        let started = false;
        let startedAt = existing.State?.StartedAt ?? null;
        if (!existing.State?.Running) {
          await this.updateProgress(target, STARTING_CONTAINER_MESSAGE, generation);
          await docker.runOrThrow(["start", spec.containerName]);
          started = true;
          observation.startedExisting = true;
          startedAt =
            (await inspectContainer(docker, spec.containerName))?.State?.StartedAt ?? startedAt;
        }
        const limits = await this.applyLimits(docker, target, spec, existing);
        return {
          containerName: spec.containerName,
          volumeName: spec.volumeName,
          created: false,
          recreated: false,
          started,
          missingTools: [],
          limitsUpdated: limits.updated,
          pending: limits.pendingReason !== undefined,
          ...(limits.pendingReason !== undefined
            ? { pendingReason: limits.pendingReason }
            : {}),
          startedAt,
        };
      }
      const busy = unfinished
        ? null
        : await this.busyReason(context, spec.containerName, existing.State?.Running);
      if (busy !== null) {
        this.log(
          `Container ${spec.containerName} has running processes; keeping it and applying the changed settings later.`,
        );
        const limits = await this.applyLimits(docker, target, spec, existing);
        const pendingReason = [busy, limits.pendingReason].filter(Boolean).join(" ");
        return {
          containerName: spec.containerName,
          volumeName: spec.volumeName,
          created: false,
          recreated: false,
          started: false,
          missingTools: [],
          pending: true,
          ...(pendingReason ? { pendingReason } : {}),
          startedAt: existing.State?.StartedAt ?? null,
        };
      }
      needsRecreate = true;
    }

    let downloadStarted = false;
    let replaced: InspectedContainer | null = null;
    const change = [spec.fingerprint, spec.memory, spec.cpus, spec.pidsLimit].join("|");
    let containerPath: string;
    let missingTools: string[];
    let pullOutput = "";
    try {
      try {
        containerPath = await ensureImage(docker, spec, {
          isApproved: async (image) =>
            this.downloads ? this.downloads.isImageApproved(image) : false,
          onProgress: async (message) => {
            if (!downloadStarted) {
              downloadStarted = true;
              this.imagePulls.set(spec.containerName, spec.image);
            }
            await this.updateProgress(target, message, generation);
          },
          onPullOutput: (text) => {
            if (this.generationOf(target.id) !== generation) return;
            pullOutput += text;
            const progress = pullLayerProgress(pullOutput);
            if (progress) {
              void this.updateProgress(
                target,
                `Downloading image: ${progress.done} of ${progress.total} layers`,
                generation,
              );
            }
          },
          signal,
        });
        missingTools = await this.checkImage(docker, spec.image);
      } catch (error) {
        if (
          !existing ||
          unfinished ||
          this.generationOf(target.id) !== generation ||
          (error instanceof Error && error.name === "AbortError")
        ) {
          throw error;
        }
        return this.keepExisting(target, docker, generation, observation, existing, error);
      }
      if (this.generationOf(target.id) !== generation) {
        throw new PreparationCancelledError();
      }
      if (needsRecreate) {
        const current = await inspectContainer(docker, spec.containerName);
        if (current) {
          assertOurLabels(
            current.Config?.Labels,
            target,
            this.homeHash,
            `Container ${spec.containerName}`,
          );
          if (current.Config?.Labels?.[SPEC_LABEL] === spec.fingerprint && !unfinished) {
            let started = false;
            let startedAt = current.State?.StartedAt ?? null;
            if (!current.State?.Running) {
              await this.updateProgress(target, STARTING_CONTAINER_MESSAGE, generation);
              await docker.runOrThrow(["start", spec.containerName]);
              started = true;
              observation.startedExisting = true;
              startedAt =
                (await inspectContainer(docker, spec.containerName))?.State?.StartedAt ?? startedAt;
            }
            const limits = await this.applyLimits(docker, target, spec, current);
            if (downloadStarted) await this.clearFailureFile(target);
            return {
              containerName: spec.containerName,
              volumeName: spec.volumeName,
              created: false,
              recreated: false,
              started,
              missingTools: [],
              limitsUpdated: limits.updated,
              pending: limits.pendingReason !== undefined,
              ...(limits.pendingReason !== undefined
                ? { pendingReason: limits.pendingReason }
                : {}),
              startedAt,
            };
          }
          const busy = unfinished
            ? null
            : await this.busyReason(context, spec.containerName, current.State?.Running);
          if (busy !== null) {
            this.log(
              `Container ${spec.containerName} became busy while its new image was being prepared; keeping it and applying the changed settings later.`,
            );
            const limits = await this.applyLimits(docker, target, spec, current);
            if (downloadStarted) await this.clearFailureFile(target);
            const pendingReason = [busy, limits.pendingReason].filter(Boolean).join(" ");
            return {
              containerName: spec.containerName,
              volumeName: spec.volumeName,
              created: false,
              recreated: false,
              started: false,
              missingTools: [],
              pending: true,
              ...(pendingReason ? { pendingReason } : {}),
              startedAt: current.State?.StartedAt ?? null,
            };
          }
          if (unfinished) {
            await docker.runOrThrow(["rm", "-f", spec.containerName]);
          } else {
            const refused = this.refused.get(target.id);
            if (refused?.change === change && Date.now() - refused.at < REFUSED_RETRY_MS) {
              return this.keepExisting(target, docker, generation, observation, current, refused.reason);
            }
            // Kept until the new one is ready: Docker can refuse it for many reasons.
            await this.settlePrevious(target, docker);
            await docker.runOrThrow([
              "rename",
              spec.containerName,
              `${spec.containerName}${PREVIOUS_SUFFIX}`,
            ]);
            replaced = current;
          }
          recreated = true;
          observation.recreated = true;
        } else {
          recreated = true;
          observation.recreated = true;
        }
      }

      if (this.generationOf(target.id) !== generation) {
        throw new PreparationCancelledError();
      }
      if (target.mode === "shared") {
        await ensureSharedWorktreesRoot(target, this.host.homeDir);
      }
      await ensureNetwork(docker);
      const volume = await ensureVolume(docker, spec, target, this.homeHash);
      observation.volumeCreated = volume.created;
      await this.updateProgress(target, STARTING_CONTAINER_MESSAGE, generation);
      if (this.generationOf(target.id) !== generation) {
        throw new PreparationCancelledError();
      }
      const marker = this.setupMarker(target);
      if (marker) {
        await mkdir(dirname(marker), { recursive: true });
        await writeFile(marker, "");
      }
      // Set first: a `docker run` that fails or times out may still have created it.
      observation.created = true;
      const run = await docker.run(containerRunArgs(spec, { containerPath }));
      if (run.exitCode !== 0) {
        const detail = run.stderr.trim() || run.stdout.trim() || `exit code ${run.exitCode}`;
        throw new Error(`Failed to create container ${spec.containerName}: ${detail}`);
      }
      if (downloadStarted) await this.clearFailureFile(target);
      await addUserEntry(docker, spec.containerName, spec, this.log);
      await writePathProfile(docker, spec.containerName, containerPath);
      if (this.generationOf(target.id) !== generation) {
        throw new PreparationCancelledError();
      }
      if (marker) await rm(marker, { force: true });
      this.refused.delete(target.id);
      if (replaced) {
        await this.settlePrevious(target, docker).catch((error) => {
          this.log(`Could not remove the replaced container: ${errorMessage(error)}`);
        });
      }
      return {
        containerName: spec.containerName,
        volumeName: spec.volumeName,
        created: true,
        recreated,
        started: false,
        missingTools,
        startedAt:
          (await inspectContainer(docker, spec.containerName))?.State?.StartedAt ?? null,
      };
    } catch (error) {
      if (!replaced) throw error;
      const half = await inspectContainer(docker, spec.containerName);
      if (half) {
        assertOurLabels(half.Config?.Labels, target, this.homeHash, `Container ${spec.containerName}`);
        await docker.runOrThrow(["rm", "-f", spec.containerName]);
      }
      // The failed one is gone: what has this name from here on is the previous one.
      observation.created = false;
      observation.recreated = false;
      await this.settlePrevious(target, docker);
      if (
        this.generationOf(target.id) !== generation ||
        (error instanceof Error && error.name === "AbortError")
      ) {
        throw error;
      }
      this.refused.set(target.id, { change, at: Date.now(), reason: error });
      return this.keepExisting(target, docker, generation, observation, replaced, error);
    } finally {
      if (downloadStarted) {
        this.imagePulls.delete(spec.containerName);
      }
    }
  }

  /** Keeps our container with its old configuration, started, and says why. */
  private async keepExisting(
    target: ContainerTarget,
    docker: DockerCli,
    generation: number,
    observation: EnsureObservation,
    existing: InspectedContainer,
    reason: unknown,
  ): Promise<EnsureResult> {
    const name = target.containerName;
    let started = false;
    let startedAt = existing.State?.StartedAt ?? null;
    if (!existing.State?.Running) {
      await this.updateProgress(target, STARTING_CONTAINER_MESSAGE, generation);
      await docker.runOrThrow(["start", name]);
      started = true;
      observation.startedExisting = true;
      startedAt = (await inspectContainer(docker, name))?.State?.StartedAt ?? startedAt;
    }
    await this.clearFailureFile(target);
    return {
      containerName: name,
      volumeName: target.volumeName,
      created: false,
      recreated: false,
      started,
      missingTools: [],
      pending: true,
      pendingReason: errorMessage(reason),
      startedAt,
    };
  }

  private parseManagedRows(output: string): Array<{
    name: string;
    workspaceId: string;
    home: string;
    targetId: string;
    mode: ContainerMode;
    state: string;
    limits: string;
    image: string;
    containerLabel: string;
  }> {
    const rows: Array<{
      name: string;
      workspaceId: string;
      home: string;
      targetId: string;
      mode: ContainerMode;
      state: string;
      limits: string;
      image: string;
      containerLabel: string;
    }> = [];
    for (const line of output.split("\n")) {
      if (!line.trim()) continue;
      const parts = line.split("\t");
      const [
        name,
        workspaceId = "",
        home = "",
        rawTarget = "",
        rawMode = "",
        state = "",
        limits = "",
        image = "",
        containerLabel = "",
      ] = parts;
      if (!name || home !== this.homeHash) continue;
      if (containerLabel && containerLabel !== "1") continue;
      const targetId = rawTarget || workspaceId;
      const mode: ContainerMode =
        rawMode === "shared" || targetId === "shared" ? "shared" : "own";
      rows.push({
        name,
        workspaceId,
        home,
        targetId,
        mode,
        state,
        limits,
        image,
        containerLabel,
      });
    }
    return rows;
  }

  async listManagedTargets(docker: DockerCli): Promise<ManagedContainerRow[]> {
    const result = await docker.run([
      "ps",
      "-a",
      "--filter",
      `label=${CONTAINER_LABEL}=1`,
      "--filter",
      `label=${HOME_LABEL}=${this.homeHash}`,
      "--format",
      `{{.Names}}\t{{.Label "${WORKSPACE_LABEL}"}}\t{{.Label "${HOME_LABEL}"}}\t{{.Label "${TARGET_LABEL}"}}\t{{.Label "${MODE_LABEL}"}}\t{{.State}}\t{{.Label "${LIMITS_LABEL}"}}\t{{.Label "${IMAGE_LABEL}"}}\t{{.Label "${CONTAINER_LABEL}"}}`,
    ]);
    if (result.exitCode !== 0) {
      const detail = result.stderr.trim() || `exit code ${result.exitCode}`;
      throw new Error(`Failed to list Docker containers: ${detail}`);
    }
    const rows = this.parseManagedRows(result.stdout).filter(
      (row) => !row.name.endsWith(PREVIOUS_SUFFIX),
    );
    return rows.map((row) => {
      const [memory, cpus, pids] = row.limits.split("|");
      const cpuLimit = cpus !== undefined ? Number(cpus) : NaN;
      const pidsLimit = pids !== undefined ? Number(pids) : NaN;
      return {
        containerName: row.name,
        targetId: row.targetId,
        mode: row.mode,
        workspaceId: row.workspaceId,
        home: row.home,
        running: row.state === "running",
        image: row.image || null,
        memoryLimit: memory && memory.trim() ? memory.trim() : null,
        cpuLimit: Number.isFinite(cpuLimit) && cpuLimit > 0 ? cpuLimit : null,
        pidsLimit: Number.isSafeInteger(pidsLimit) && pidsLimit > 0 ? pidsLimit : null,
      };
    });
  }

  async listManagedVolumes(docker: DockerCli): Promise<ManagedVolumeRow[]> {
    const result = await docker.run([
      "volume",
      "ls",
      "--filter",
      `label=${CONTAINER_LABEL}=1`,
      "--filter",
      `label=${HOME_LABEL}=${this.homeHash}`,
      "--format",
      `{{.Name}}\t{{.Label "${WORKSPACE_LABEL}"}}\t{{.Label "${HOME_LABEL}"}}\t{{.Label "${TARGET_LABEL}"}}\t{{.Label "${MODE_LABEL}"}}\t\t\t\t{{.Label "${CONTAINER_LABEL}"}}`,
    ]);
    if (result.exitCode !== 0) {
      const detail = result.stderr.trim() || `exit code ${result.exitCode}`;
      throw new Error(`Failed to list Docker volumes: ${detail}`);
    }
    return this.parseManagedRows(result.stdout).map((row) => ({
      volumeName: row.name,
      targetId: row.targetId,
      mode: row.mode,
      workspaceId: row.workspaceId,
      home: row.home,
    }));
  }

  async listManagedResources(
    docker: DockerCli,
  ): Promise<{ containers: ManagedContainerRow[]; volumes: ManagedVolumeRow[] }> {
    const [containers, volumes] = await Promise.all([
      this.listManagedTargets(docker),
      this.listManagedVolumes(docker),
    ]);
    return { containers, volumes };
  }

  async containerStats(
    docker: DockerCli,
    names: string[],
  ): Promise<Map<string, ContainerUsageStats>> {
    const unique = [...new Set(names.filter(Boolean))];
    const stats = new Map<string, ContainerUsageStats>();
    if (unique.length === 0) return stats;
    const result = await docker.run([
      "stats",
      "--no-stream",
      "--no-trunc",
      "--format",
      "{{.Name}}\t{{.CPUPerc}}\t{{.MemUsage}}",
      ...unique,
    ]);
    if (result.exitCode !== 0) {
      const detail = result.stderr.trim() || `exit code ${result.exitCode}`;
      throw new Error(`Failed to read Docker container usage: ${detail}`);
    }
    for (const line of result.stdout.split("\n")) {
      if (!line.trim()) continue;
      const [rawName, rawCpu = "", rawMemory = ""] = line.split("\t");
      const name = (rawName ?? "").trim().replace(/^\/+/, "");
      if (!name) continue;
      const cpuPercent = Number.parseFloat(rawCpu.replace("%", "").trim());
      const [usedRaw = "", limitRaw = ""] = rawMemory.split("/");
      const memoryBytes = parseDockerSize(usedRaw);
      const memoryLimitBytes = parseDockerSize(limitRaw);
      stats.set(name, {
        cpuPercent: Number.isFinite(cpuPercent) ? Math.max(0, cpuPercent) : 0,
        memoryBytes: memoryBytes ?? 0,
        memoryLimitBytes,
      });
    }
    return stats;
  }

  async diskUsage(
    docker: DockerCli,
    input: {
      volumes: Array<{ name: string; image?: string | null }>;
      fallbackImage: string;
    },
  ): Promise<DiskUsageResult> {
    const containers = new Map<string, number | null>();
    const volumes = new Map<string, number | null>();
    const errors: string[] = [];

    const ps = await docker.run([
      "ps",
      "-a",
      "--size",
      "--filter",
      `label=${CONTAINER_LABEL}=1`,
      "--filter",
      `label=${HOME_LABEL}=${this.homeHash}`,
      "--format",
      "{{.Names}}\t{{.Size}}",
    ]);
    if (ps.exitCode !== 0) {
      const detail = ps.stderr.trim() || `exit code ${ps.exitCode}`;
      throw new Error(`Failed to read container disk usage: ${detail}`);
    }
    for (const line of ps.stdout.split("\n")) {
      if (!line.trim()) continue;
      const [name, rawSize = ""] = line.split("\t");
      if (!name) continue;
      const first = rawSize.trim().split(/\s+/)[0] ?? "";
      containers.set(name, parseDockerSize(first));
    }

    for (const volume of input.volumes) {
      const image = volume.image?.trim() || input.fallbackImage;
      if (!image) {
        volumes.set(volume.name, null);
        continue;
      }
      const result = await docker.run([
        "run",
        "--rm",
        "--pull",
        "never",
        "--network",
        "none",
        "--memory",
        "64m",
        "--pids-limit",
        "64",
        "--user",
        `${this.host.uid}:${this.host.gid}`,
        "--entrypoint",
        "sh",
        "-v",
        `${volume.name}:${HOME_PATH}:ro`,
        image,
        "-c",
        `du -sk ${HOME_PATH} 2>/dev/null | cut -f1`,
      ]);
      const raw = result.stdout.trim();
      if (result.exitCode === 0 && /^[0-9]+$/.test(raw)) {
        volumes.set(volume.name, Number(raw) * 1024);
      } else {
        volumes.set(volume.name, null);
        const detail = result.stderr.trim();
        if (detail && errors.length < 5) {
          errors.push(`Could not read home folder size for ${volume.name}: ${detail}`);
        }
      }
    }
    return { containers, volumes, errors };
  }

  async inspectTargetResources(
    target: ContainerTarget,
    docker: DockerCli,
  ): Promise<TargetResourceState> {
    const container = await inspectContainer(docker, target.containerName);
    let containerExists = false;
    let containerRunning = false;
    if (container) {
      assertOurLabels(
        container.Config?.Labels,
        target,
        this.homeHash,
        `Container ${target.containerName}`,
      );
      containerExists = true;
      containerRunning = container.State?.Running === true;
    }
    const volumeResult = await docker.run(["volume", "inspect", target.volumeName]);
    let homeExists = false;
    if (volumeResult.exitCode === 0) {
      const inspected = parseInspect<{ Labels?: Record<string, string> | null }>(
        volumeResult,
        `volume ${target.volumeName}`,
      );
      assertOurLabels(
        inspected.Labels,
        target,
        this.homeHash,
        `Volume ${target.volumeName}`,
      );
      homeExists = true;
    } else if (!isNotFound(volumeResult)) {
      const detail = volumeResult.stderr.trim() || `exit code ${volumeResult.exitCode}`;
      throw new Error(`Failed to inspect volume ${target.volumeName}: ${detail}`);
    }
    return { containerExists, containerRunning, homeExists };
  }

  private async requireManagedContainer(
    target: ContainerTarget,
    docker: DockerCli,
  ): Promise<InspectedContainer> {
    const container = await inspectContainer(docker, target.containerName);
    if (!container) {
      throw new Error("That container is no longer there.");
    }
    assertOurLabels(
      container.Config?.Labels,
      target,
      this.homeHash,
      `Container ${target.containerName}`,
    );
    return container;
  }

  async stopTarget(target: ContainerTarget, docker: DockerCli): Promise<void> {
    const container = await this.requireManagedContainer(target, docker);
    if (container.State?.Running !== true) return;
    const result = await docker.run(["stop", target.containerName]);
    if (result.exitCode !== 0 && !isNotFound(result)) {
      const detail = result.stderr.trim() || `exit code ${result.exitCode}`;
      throw new Error(`Could not stop ${target.containerName}: ${detail}`);
    }
  }

  async restartTarget(target: ContainerTarget, docker: DockerCli): Promise<void> {
    const container = await this.requireManagedContainer(target, docker);
    if (container.State?.Running === true) {
      const stopped = await docker.run(["stop", target.containerName]);
      if (stopped.exitCode !== 0 && !isNotFound(stopped)) {
        const detail = stopped.stderr.trim() || `exit code ${stopped.exitCode}`;
        throw new Error(`Could not stop ${target.containerName}: ${detail}`);
      }
    }
    const started = await docker.run(["start", target.containerName]);
    if (started.exitCode !== 0 && !isNotFound(started)) {
      const detail = started.stderr.trim() || `exit code ${started.exitCode}`;
      throw new Error(`Could not start ${target.containerName}: ${detail}`);
    }
  }

  async listManagedWorkspaceIds(docker: DockerCli): Promise<string[]> {
    const targets = await this.listManagedTargets(docker);
    const ids: string[] = [];
    for (const target of targets) {
      if (target.mode === "shared") continue;
      if (target.workspaceId && !ids.includes(target.workspaceId)) ids.push(target.workspaceId);
    }
    return ids;
  }

  async hasManagedContainer(workspaceId: string, docker: DockerCli): Promise<boolean> {
    const target = resolveContainerTarget({ id: workspaceId, cwd: "" });
    return this.hasManagedContainerForTarget(target, docker);
  }

  async hasManagedContainerForTarget(
    target: ContainerTarget,
    docker: DockerCli,
  ): Promise<boolean> {
    const container = await inspectContainer(docker, target.containerName);
    if (!container) return false;
    try {
      assertOurLabels(
        container.Config?.Labels,
        target,
        this.homeHash,
        `Container ${target.containerName}`,
      );
      return true;
    } catch {
      return false;
    }
  }

  async containerStartedAt(
    target: ContainerTarget,
    docker: DockerCli,
  ): Promise<string | null> {
    const container = await inspectContainer(docker, target.containerName);
    if (!container) return null;
    return container.State?.StartedAt ?? null;
  }

  async containerState(
    target: ContainerTarget,
    docker: DockerCli,
  ): Promise<{ exists: boolean; running: boolean }> {
    const container = await inspectContainer(docker, target.containerName);
    if (!container) return { exists: false, running: false };
    assertOurLabels(
      container.Config?.Labels,
      target,
      this.homeHash,
      `Container ${target.containerName}`,
    );
    return { exists: true, running: container.State?.Running === true };
  }

  async remove(
    workspaceId: string,
    docker: DockerCli,
  ): Promise<{ removedContainer: boolean; removedVolume: boolean }> {
    return this.removeTarget(resolveContainerTarget({ id: workspaceId, cwd: "" }), docker);
  }

  async removeContainerOnly(target: ContainerTarget, docker: DockerCli): Promise<void> {
    this.generations.set(target.id, this.generationOf(target.id) + 1);
    this.preparationControllers.get(target.id)?.abort();
    this.pendingReasons.delete(target.id);
    const container = await inspectContainer(docker, target.containerName);
    try {
      if (container) {
        assertOurLabels(
          container.Config?.Labels,
          target,
          this.homeHash,
          `Container ${target.containerName}`,
        );
        const result = await docker.run(["rm", "-f", target.containerName]);
        if (result.exitCode !== 0 && !isNotFound(result)) {
          const detail = result.stderr.trim() || `exit code ${result.exitCode}`;
          throw new Error(`Failed to remove container ${target.containerName}: ${detail}`);
        }
      }
    } finally {
      await this.clearFailureFile(target);
    }
  }

  async killWorkspaceProcesses(
    target: ContainerTarget,
    workspaceId: string,
    docker: DockerCli,
  ): Promise<void> {
    const result = await docker.run([
      "exec",
      target.containerName,
      "bash",
      "-c",
      KILL_WORKSPACE_PROCESSES_SCRIPT,
      "bash",
      workspaceId,
    ]);
    if (result.exitCode === 126 || result.exitCode === 127) {
      return;
    }
  }

  async removeTarget(
    target: ContainerTarget,
    docker: DockerCli,
  ): Promise<{ removedContainer: boolean; removedVolume: boolean }> {
    this.generations.set(target.id, this.generationOf(target.id) + 1);
    this.preparationControllers.get(target.id)?.abort();
    this.pendingReasons.delete(target.id);
    try {
      return await this.removeResources(target, docker);
    } finally {
      await this.clearFailureFile(target);
    }
  }

  private async removeResources(
    target: ContainerTarget,
    docker: DockerCli,
  ): Promise<{ removedContainer: boolean; removedVolume: boolean }> {
    const name = target.containerName;
    const volume = target.volumeName;
    let removedContainer = false;
    let removedVolume = false;

    // Left by a replacement that was interrupted. First: it may be getting its name back.
    const previousName = `${name}${PREVIOUS_SUFFIX}`;
    const previous = await inspectContainer(docker, previousName);
    if (previous) {
      assertOurLabels(previous.Config?.Labels, target, this.homeHash, `Container ${previousName}`);
      const result = await docker.run(["rm", "-f", previousName]);
      if (result.exitCode !== 0 && !isNotFound(result)) {
        const detail = result.stderr.trim() || `exit code ${result.exitCode}`;
        throw new Error(`Failed to remove container ${previousName}: ${detail}`);
      }
    }

    const container = await inspectContainer(docker, name);
    if (container) {
      assertOurLabels(container.Config?.Labels, target, this.homeHash, `Container ${name}`);
      const result = await docker.run(["rm", "-f", name]);
      if (result.exitCode !== 0 && !isNotFound(result)) {
        const detail = result.stderr.trim() || `exit code ${result.exitCode}`;
        throw new Error(`Failed to remove container ${name}: ${detail}`);
      }
      removedContainer = result.exitCode === 0;
    }

    const volumeResult = await docker.run(["volume", "inspect", volume]);
    if (volumeResult.exitCode === 0) {
      const inspected = parseInspect<{ Labels?: Record<string, string> | null }>(
        volumeResult,
        `volume ${volume}`,
      );
      assertOurLabels(inspected.Labels, target, this.homeHash, `Volume ${volume}`);
      const result = await docker.run(["volume", "rm", volume]);
      if (result.exitCode !== 0 && !isNotFound(result)) {
        const detail = result.stderr.trim() || `exit code ${result.exitCode}`;
        throw new Error(`Failed to remove volume ${volume}: ${detail}`);
      }
      removedVolume = result.exitCode === 0;
    } else if (!isNotFound(volumeResult)) {
      const detail = volumeResult.stderr.trim() || `exit code ${volumeResult.exitCode}`;
      throw new Error(`Failed to inspect volume ${volume}: ${detail}`);
    }

    return { removedContainer, removedVolume };
  }

  async applyTargetLimits(
    target: ContainerTarget,
    settings: ContainerSettingsValues,
    docker: DockerCli,
  ): Promise<{ updated: boolean; pendingReason?: string }> {
    const spec = await buildTargetSpec(target, settings, {
      host: this.host,
      codexDir: this.codexDir,
      paseoHomeHash: this.homeHash,
      worktreesRoot: this.worktreesRoot,
      paseoHome: this.paseoHome,
    });
    const existing = await inspectContainer(docker, spec.containerName);
    if (!existing) {
      this.pendingReasons.delete(target.id);
      return { updated: false };
    }
    assertOurLabels(
      existing.Config?.Labels,
      target,
      this.homeHash,
      `Container ${spec.containerName}`,
    );
    const result = await this.applyLimits(docker, target, spec, existing);
    if (result.pendingReason) this.pendingReasons.set(target.id, result.pendingReason);
    else this.pendingReasons.delete(target.id);
    return result;
  }

  async pendingChanges(
    target: ContainerTarget,
    settings: ContainerSettingsValues,
    docker: DockerCli,
  ): Promise<string[]> {
    const spec = await buildTargetSpec(target, settings, {
      host: this.host,
      codexDir: this.codexDir,
      paseoHomeHash: this.homeHash,
      worktreesRoot: this.worktreesRoot,
      paseoHome: this.paseoHome,
    });
    const existing = await inspectContainer(docker, spec.containerName);
    if (!existing) return [];
    assertOurLabels(
      existing.Config?.Labels,
      target,
      this.homeHash,
      `Container ${spec.containerName}`,
    );
    const labels = existing.Config?.Labels;
    const existingFingerprint = labels?.[SPEC_LABEL];
    if (existingFingerprint === spec.fingerprint) {
      const diffs = this.limitDiffs(existing, spec);
      const changes: string[] = [];
      if (diffs.memory) changes.push("memory limit");
      if (diffs.cpus) changes.push("CPU limit");
      if (diffs.pids) changes.push("process limit");
      return changes;
    }
    const changes: string[] = [];
    const oldImage = labels?.[IMAGE_LABEL];
    if (oldImage && oldImage !== spec.image) changes.push("image");
    if (changes.length === 0) changes.push("container configuration");
    return changes;
  }

  async memoryBudget(docker: DockerCli): Promise<{
    totalBytes: number | null;
    usedBytes: number;
    overBudget: boolean;
  }> {
    let totalBytes: number | null = null;
    const info = await docker.run(["info", "--format", "{{.MemTotal}}"]);
    if (info.exitCode === 0) {
      const parsed = Number(info.stdout.trim());
      if (Number.isFinite(parsed) && parsed > 0) totalBytes = Math.trunc(parsed);
    }
    const ps = await docker.run([
      "ps",
      "--filter",
      `label=${CONTAINER_LABEL}=1`,
      "--filter",
      `label=${HOME_LABEL}=${this.homeHash}`,
      "--filter",
      "status=running",
      "--format",
      "{{.Names}}",
    ]);
    if (ps.exitCode !== 0) {
      throw new Error(
        `Failed to list running Container Workspaces containers: ${ps.stderr.trim() || `exit code ${ps.exitCode}`}`,
      );
    }
    const names = ps.stdout
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
    let usedBytes = 0;
    if (names.length > 0) {
      const inspected = await docker.run(["container", "inspect", ...names]);
      if (inspected.exitCode !== 0) {
        throw new Error(
          `Failed to inspect running Container Workspaces containers: ${inspected.stderr.trim() || `exit code ${inspected.exitCode}`}`,
        );
      }
      const parsed = JSON.parse(inspected.stdout) as Array<{
        HostConfig?: { Memory?: number | null };
      }>;
      for (const container of parsed) {
        const bytes = container.HostConfig?.Memory;
        if (typeof bytes === "number" && bytes > 0) usedBytes += Math.trunc(bytes);
      }
    }
    return {
      totalBytes,
      usedBytes,
      overBudget: totalBytes !== null && usedBytes > totalBytes,
    };
  }

  async cleanupOrphans(
    lookupWorkspace: (workspaceId: string) => Promise<WorkspaceLookupResult>,
    docker: DockerCli,
    lookupShared?: () => Promise<WorkspaceLookupResult>,
  ): Promise<{ removedContainers: string[]; removedVolumes: string[] }> {
    const containerFormat = `{{.Names}}\t{{.Label "${WORKSPACE_LABEL}"}}\t{{.Label "${HOME_LABEL}"}}\t{{.Label "${TARGET_LABEL}"}}\t{{.Label "${MODE_LABEL}"}}`;
    const volumeFormat = `{{.Name}}\t{{.Label "${WORKSPACE_LABEL}"}}\t{{.Label "${HOME_LABEL}"}}\t{{.Label "${TARGET_LABEL}"}}\t{{.Label "${MODE_LABEL}"}}`;
    const containerList = await docker.run([
      "ps",
      "-a",
      "--filter",
      `label=${CONTAINER_LABEL}=1`,
      "--filter",
      `label=${HOME_LABEL}=${this.homeHash}`,
      "--format",
      containerFormat,
    ]);
    if (containerList.exitCode !== 0) {
      const detail = containerList.stderr.trim() || `exit code ${containerList.exitCode}`;
      throw new Error(`Failed to list Docker containers: ${detail}`);
    }
    const volumeList = await docker.run([
      "volume",
      "ls",
      "--filter",
      `label=${CONTAINER_LABEL}=1`,
      "--filter",
      `label=${HOME_LABEL}=${this.homeHash}`,
      "--format",
      volumeFormat,
    ]);
    if (volumeList.exitCode !== 0) {
      const detail = volumeList.stderr.trim() || `exit code ${volumeList.exitCode}`;
      throw new Error(`Failed to list Docker volumes: ${detail}`);
    }

    const workspaceLookups = new Map<string, Promise<WorkspaceLookupResult | null>>();
    const lookup = async (
      key: string,
      cache: Map<string, Promise<WorkspaceLookupResult | null>>,
      run: () => Promise<WorkspaceLookupResult>,
    ): Promise<boolean> => {
      let promise = cache.get(key);
      if (!promise) {
        promise = Promise.resolve()
          .then(run)
          .catch((error) => {
            this.log(
              `Could not look up ${key}; skipping orphan cleanup for it: ${(error as Error).message}`,
            );
            return null;
          });
        cache.set(key, promise);
      }
      const result = await promise;
      return result?.status === "archived" || result?.status === "missing";
    };
    const shouldRemove = async (row: {
      workspaceId: string;
      targetId: string;
      mode: ContainerMode;
    }): Promise<boolean> => {
      // The shared container is never deleted automatically; only Delete in settings removes it.
      if (row.mode === "shared" || row.targetId === "shared") return false;
      return lookup(row.workspaceId, workspaceLookups, () => lookupWorkspace(row.workspaceId));
    };

    const removedContainers: string[] = [];
    for (const row of this.parseManagedRows(containerList.stdout)) {
      if (!(await shouldRemove(row))) {
        // A replacement cut off by a crash. One in progress finishes by itself.
        if (row.name.endsWith(PREVIOUS_SUFFIX) && !this.inFlight.has(row.targetId)) {
          const target: ContainerTarget = {
            ...resolveContainerTarget({ id: row.workspaceId, cwd: "" }),
            id: row.targetId,
            mode: row.mode,
            containerName: row.name.slice(0, -PREVIOUS_SUFFIX.length),
          };
          await this.settlePrevious(target, docker).catch((error) => {
            this.log(`Could not restore container ${row.name}: ${errorMessage(error)}`);
          });
        }
        continue;
      }
      const result = await docker.run(["rm", "-f", row.name]);
      if (result.exitCode === 0) {
        this.pendingReasons.delete(row.targetId);
        removedContainers.push(row.name);
      } else if (!isNotFound(result)) {
        this.log(`Failed to remove orphan container ${row.name}: ${result.stderr.trim()}`);
      }
    }

    const removedVolumes: string[] = [];
    for (const row of this.parseManagedRows(volumeList.stdout)) {
      if (!(await shouldRemove(row))) continue;
      const result = await docker.run(["volume", "rm", row.name]);
      if (result.exitCode === 0) {
        this.pendingReasons.delete(row.targetId);
        removedVolumes.push(row.name);
      } else if (!isNotFound(result)) {
        this.log(`Failed to remove orphan volume ${row.name}: ${result.stderr.trim()}`);
      }
    }

    if (this.failureDir) {
      const failureFiles: Array<{
        path: string;
        workspaceId?: string;
        shared?: boolean;
      }> = [];
      try {
        const entries = await readdir(this.failureDir);
        for (const entry of entries.sort()) {
          if (!entry.endsWith(".txt")) continue;
          const filePath = join(this.failureDir, entry);
          try {
            const content = await readFile(filePath, "utf8");
            const targetId = targetIdFromFailureFile(content);
            if (targetId === "shared") {
              if (`${sharedContainerName(this.homeHash)}.txt` !== entry) continue;
              failureFiles.push({ path: filePath, shared: true });
              continue;
            }
            const workspaceId = workspaceIdFromFailureFile(content);
            if (!workspaceId) continue;
            if (`${containerName(workspaceId)}.txt` !== entry) continue;
            failureFiles.push({ path: filePath, workspaceId });
          } catch {
            // Keep files that cannot be read.
          }
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          this.log(
            `Could not read failure files in ${this.failureDir}: ${(error as Error).message}`,
          );
        }
      }
      for (const file of failureFiles) {
        const remove = file.shared
          ? lookupShared
            ? await lookup("shared", workspaceLookups, lookupShared)
            : false
          : file.workspaceId
            ? await lookup(file.workspaceId, workspaceLookups, () =>
                lookupWorkspace(file.workspaceId!),
              )
            : false;
        if (!remove) continue;
        await rm(file.path, { force: true }).catch((error) => {
          this.log(
            `Failed to remove orphan failure file ${file.path}: ${(error as Error).message}`,
          );
        });
      }
    }

    return { removedContainers, removedVolumes };
  }

}
