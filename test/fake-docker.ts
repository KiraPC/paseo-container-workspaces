import { DockerCli, type DockerResult, type DockerRunOptions } from "../server/docker";
import {
  CHECK_TOOLS_SCRIPT,
  CONTAINER_LABEL,
  IMAGE_LABEL,
  LIMITS_LABEL,
  LIST_PROCESSES_SCRIPT,
  MEMORY_LABEL,
  ADD_USER_SCRIPT,
  WRITE_PATH_PROFILE_SCRIPT,
} from "../server/container";
import { parseMemoryBytes } from "../shared/settings";

interface FakeContainer {
  running: boolean;
  labels: Record<string, string>;
  image?: string;
  memory?: string;
  memoryBytes?: number;
  cpus?: number;
  pidsLimit?: number;
  sizeBytes?: number;
  env?: Record<string, string>;
  startedAt?: string;
}

export interface FakeDockerState {
  containers: Map<string, FakeContainer>;
  volumes: Map<string, { labels: Record<string, string> }>;
  networks: Map<string, { labels: Record<string, string>; options: Record<string, string> }>;
  images: Set<string>;
  imageEnvs: Map<string, string[]>;
  missingTools: string[];
  processes: Array<{ pid: number; args: string; tag?: string }>;
  memoryTotalBytes: number;
  failUpdate?: string;
  failPull?: string;
  failBuild?: string;
  pullGate?: Promise<void>;
  pullOutput?: string;
  onPull?: () => void;
  buildGate?: Promise<void>;
  onBuild?: () => void;
  failProcessList?: string;
  failStats?: string;
  failPs?: string;
  failVolumeList?: string;
  stats: Map<string, { cpuPercent: number; memoryBytes: number; memoryLimitBytes?: number | null }>;
  volumeBytes: Map<string, number>;
  startedAtCounter: number;
}

export function createFakeState(): FakeDockerState {
  const state: FakeDockerState = {
    containers: new Map(),
    volumes: new Map(),
    networks: new Map(),
    images: new Set(["mcr.microsoft.com/devcontainers/javascript-node:24"]),
    imageEnvs: new Map(),
    missingTools: [],
    processes: [
      { pid: 1, args: "/sbin/docker-init -- sleep infinity" },
      { pid: 7, args: "sleep infinity" },
    ],
    memoryTotalBytes: 8 * 1024 * 1024 * 1024,
    stats: new Map(),
    volumeBytes: new Map(),
    startedAtCounter: 0,
  };
  state.networks.set("paseo-container-workspaces", {
    labels: { [CONTAINER_LABEL]: "1" },
    options: { "com.docker.network.bridge.enable_icc": "false" },
  });
  return state;
}

async function waitForGate(gate: Promise<void> | undefined, signal?: AbortSignal): Promise<void> {
  if (!gate) return;
  if (!signal) {
    await gate;
    return;
  }
  if (signal.aborted) {
    const error = new Error("Docker command was aborted.");
    error.name = "AbortError";
    throw error;
  }
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      signal.removeEventListener("abort", onAbort);
      const error = new Error("Docker command was aborted.");
      error.name = "AbortError";
      reject(error);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    gate.then(
      () => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

function parseFlags(args: string[], flag: string): string[] {
  const values: string[] = [];
  for (let index = 0; index < args.length; index++) {
    if (args[index] === flag && index + 1 < args.length) values.push(args[index + 1]);
  }
  return values;
}

function parseLabels(args: string[]): Record<string, string> {
  const labels: Record<string, string> = {};
  for (const label of parseFlags(args, "--label")) {
    const separator = label.indexOf("=");
    if (separator > 0) labels[label.slice(0, separator)] = label.slice(separator + 1);
  }
  return labels;
}

function formatRow(
  format: string,
  name: string,
  labels: Record<string, string>,
  running = true,
  size = "0B (virtual 0B)",
): string {
  return format
    .split(/\t|\\t/)
    .map((token) => {
      if (token.includes("{{.Names}}") || token.includes("{{.Name}}")) return name;
      if (token.includes("{{.State}}")) return running ? "running" : "exited";
      if (token.includes("{{.Size}}")) return size;
      const label = /\.Label\s+"([^"]+)"/.exec(token);
      if (label) return labels[label[1]!] ?? "";
      return "";
    })
    .join("\t");
}

function matchesFilters(labels: Record<string, string>, filters: string[]): boolean {
  for (const filter of filters) {
    if (filter === "status=running") continue;
    if (!filter.startsWith("label=")) continue;
    const [key, ...rest] = filter.slice("label=".length).split("=");
    if (!key) continue;
    const value = rest.join("=");
    if (value && labels[key] !== value) return false;
    if (!value && !(key in labels)) return false;
  }
  return true;
}

export function createFakeDocker(state: FakeDockerState = createFakeState()): {
  state: FakeDockerState;
  docker: DockerCli;
  calls: Array<{ args: string[]; options?: DockerRunOptions }>;
} {
  const calls: Array<{ args: string[]; options?: DockerRunOptions }> = [];
  const ok = (stdout = ""): DockerResult => ({ stdout, stderr: "", exitCode: 0 });
  const fail = (stderr: string, exitCode = 1): DockerResult => ({ stdout: "", stderr, exitCode });

  const runner = async (args: string[], options?: DockerRunOptions): Promise<DockerResult> => {
    calls.push({ args, options });
    const [command, subcommand] = args;
    if (command === "container" && subcommand === "inspect") {
      const names = args.slice(2).filter((arg) => !arg.startsWith("-"));
      const results: unknown[] = [];
      for (const name of names) {
        const container = state.containers.get(name);
        if (!container) return fail(`Error response from daemon: No such container: ${name}`);
        results.push({
          Config: { Labels: container.labels, Image: container.image },
          State: { Running: container.running, StartedAt: container.startedAt ?? "" },
          HostConfig: {
            Memory: container.memoryBytes ?? 0,
            MemorySwap: container.memoryBytes ?? 0,
            NanoCpus: Math.round((container.cpus ?? 0) * 1_000_000_000),
            PidsLimit: container.pidsLimit ?? null,
          },
        });
      }
      return ok(JSON.stringify(results));
    }
    if (command === "network" && subcommand === "inspect") {
      const name = args[2];
      const network = state.networks.get(name);
      if (!network) return fail(`Error response from daemon: network ${name} not found`);
      return ok(JSON.stringify([{ Labels: network.labels, Options: network.options }]));
    }
    if (command === "network" && subcommand === "create") {
      const name = args[args.length - 1];
      if (state.networks.has(name)) {
        return fail(`Error response from daemon: network with name ${name} already exists`);
      }
      state.networks.set(name, {
        labels: parseLabels(args),
        options: { "com.docker.network.bridge.enable_icc": "false" },
      });
      return ok(name);
    }
    if (command === "volume" && subcommand === "inspect") {
      const name = args[2];
      const volume = state.volumes.get(name);
      if (!volume) return fail(`Error response from daemon: No such volume: ${name}`);
      return ok(JSON.stringify([{ Labels: volume.labels }]));
    }
    if (command === "volume" && subcommand === "create") {
      const labels = parseLabels(args);
      const name = args[args.length - 1];
      state.volumes.set(name, { labels });
      return ok(name);
    }
    if (command === "volume" && subcommand === "rm") {
      const name = args[2];
      if (!state.volumes.has(name)) return fail(`Error response from daemon: No such volume: ${name}`);
      state.volumes.delete(name);
      return ok(name);
    }
    if (command === "volume" && subcommand === "ls") {
      if (state.failVolumeList) return fail(state.failVolumeList);
      const format = parseFlags(args, "--format")[0] ?? '{{.Name}}\\t{{.Label "workspace"}}';
      if (format.includes("{{.Names}}")) {
        return fail("template parsing error: can't evaluate field Names in type *formatter.volumeContext");
      }
      const filters = parseFlags(args, "--filter");
      const lines = [...state.volumes.entries()]
        .filter(([, volume]) => matchesFilters(volume.labels, filters))
        .map(([name, volume]) => formatRow(format, name, volume.labels));
      return ok(lines.join("\n"));
    }
    if (command === "image" && subcommand === "inspect") {
      const image = args[2];
      if (!state.images.has(image)) return fail(`Error response from daemon: No such image: ${image}`);
      const env = state.imageEnvs.get(image);
      return ok(env ? JSON.stringify([{ Config: { Env: env } }]) : "[]");
    }
    if (command === "pull") {
      state.onPull?.();
      if (state.pullOutput) {
        options?.onOutput?.({ stream: "stdout", text: state.pullOutput });
      }
      await waitForGate(state.pullGate, options?.signal);
      if (state.failPull) return fail(state.failPull);
      state.images.add(args[1]);
      return ok();
    }
    if (command === "build") {
      state.onBuild?.();
      await waitForGate(state.buildGate, options?.signal);
      if (state.failBuild) return fail(state.failBuild);
      const tag = args[args.indexOf("-t") + 1];
      state.images.add(tag);
      return ok(tag);
    }
    if (command === "run") {
      if (args.at(-1) === CHECK_TOOLS_SCRIPT) return ok(state.missingTools.join("\n"));
      if (args.includes("--rm")) {
        const mounts = parseFlags(args, "-v");
        const mount = mounts.find((value) => value.includes(":/var/tmp:ro"));
        const volumeName = mount?.split(":")[0] ?? "";
        const image = args[args.length - 3] ?? "";
        if (!state.images.has(image)) {
          return fail(`Unable to find image '${image}' locally`);
        }
        if (!state.volumes.has(volumeName)) return fail(`No such volume: ${volumeName}`);
        const bytes = state.volumeBytes.get(volumeName) ?? 0;
        return ok(`${Math.floor(bytes / 1024)}\n`);
      }
      const name = args[args.indexOf("--name") + 1];
      const labels = parseLabels(args);
      const volumeMount = parseFlags(args, "-v").find((mount) => mount.endsWith(":/var/tmp"));
      const volumeName = volumeMount?.split(":")[0];
      if (volumeName && !state.volumes.has(volumeName)) {
        state.volumes.set(volumeName, { labels });
      }
      const image = args[args.indexOf("--network") + 2];
      const memory = parseFlags(args, "--memory")[0];
      const cpus = Number(parseFlags(args, "--cpus")[0] ?? "0");
      const pidsLimit = Number(parseFlags(args, "--pids-limit")[0] ?? "0");
      const imageValue = args[args.length - 3] ?? image;
      const labelsWithImage = labels[IMAGE_LABEL]
        ? labels
        : {
            ...labels,
            ...(imageValue ? { [IMAGE_LABEL]: imageValue } : {}),
            ...(memory
              ? {
                  [LIMITS_LABEL]: `${memory}|${cpus}|${pidsLimit}`,
                  [MEMORY_LABEL]: memory,
                }
              : {}),
          };
      const env: Record<string, string> = {};
      for (const entry of parseFlags(args, "-e")) {
        const separator = entry.indexOf("=");
        if (separator > 0) env[entry.slice(0, separator)] = entry.slice(separator + 1);
      }
      state.containers.set(name, {
        running: true,
        labels: labelsWithImage,
        image: imageValue,
        memory,
        memoryBytes: memory ? parseMemoryBytes(memory) ?? 0 : 0,
        cpus,
        pidsLimit,
        env,
        startedAt: new Date(1_700_000_000_000 + state.startedAtCounter++ * 1000).toISOString(),
      });
      return ok("fake-container-id");
    }
    if (command === "start") {
      const container = state.containers.get(args[1]);
      if (!container) return fail(`Error response from daemon: No such container: ${args[1]}`);
      container.running = true;
      container.startedAt = new Date(
        1_700_000_000_000 + state.startedAtCounter++ * 1000,
      ).toISOString();
      return ok(args[1]);
    }
    if (command === "stop") {
      const container = state.containers.get(args[1]);
      if (!container) return fail(`Error response from daemon: No such container: ${args[1]}`);
      container.running = false;
      return ok(args[1]);
    }
    if (command === "update") {
      if (state.failUpdate) return fail(state.failUpdate);
      const name = args[args.length - 1];
      const container = state.containers.get(name);
      if (!container) return fail(`Error response from daemon: No such container: ${name}`);
      const memory = parseFlags(args, "--memory")[0];
      const cpus = parseFlags(args, "--cpus")[0];
      const pids = parseFlags(args, "--pids-limit")[0];
      if (memory !== undefined) {
        container.memory = memory;
        container.memoryBytes = parseMemoryBytes(memory) ?? 0;
        container.labels = { ...container.labels, [MEMORY_LABEL]: memory };
      }
      if (cpus !== undefined) container.cpus = Number(cpus);
      if (pids !== undefined) container.pidsLimit = Number(pids);
      if (memory !== undefined || cpus !== undefined || pids !== undefined) {
        container.labels = {
          ...container.labels,
          [LIMITS_LABEL]: `${container.memory ?? "0"}|${container.cpus ?? 0}|${container.pidsLimit ?? 0}`,
        };
      }
      return ok(name);
    }
    if (command === "rename") {
      const [, from, to] = args;
      const container = state.containers.get(from!);
      if (!container) return fail(`Error response from daemon: No such container: ${from}`);
      if (state.containers.has(to!)) return fail(`Error response from daemon: name ${to} is already in use`);
      state.containers.delete(from!);
      state.containers.set(to!, container);
      return ok();
    }
    if (command === "rm") {
      const name = args[args.length - 1];
      if (!state.containers.has(name)) return fail(`Error response from daemon: No such container: ${name}`);
      state.containers.delete(name);
      return ok(name);
    }
    if (command === "exec" && args[2] === "bash" && args[3] === "-c" && args[4] === LIST_PROCESSES_SCRIPT) {
      if (state.failProcessList) return fail(state.failProcessList);
      return ok(state.processes.map((process) => `${process.pid}\t${process.tag ?? ""}\t${process.args}`).join("\n"));
    }
    if (command === "exec" && args[1] === "--user" && args[6] === ADD_USER_SCRIPT) {
      return ok();
    }
    if (command === "exec" && args[2] === "sh" && args[3] === "-c" && args[4] === WRITE_PATH_PROFILE_SCRIPT) {
      return ok();
    }
    if (command === "ps") {
      if (state.failPs) return fail(state.failPs);
      const format =
        parseFlags(args, "--format")[0] ??
        '{{.Names}}\\t{{.Label "workspace"}}\\t{{.Label "home"}}';
      const filters = parseFlags(args, "--filter");
      const lines = [...state.containers.entries()]
        .filter(([, container]) => {
          if (filters.includes("status=running") && !container.running) return false;
          return matchesFilters(container.labels, filters);
        })
        .map(([name, container]) =>
          formatRow(
            format,
            name,
            container.labels,
            container.running,
            `${container.sizeBytes ?? 0}B (virtual 0B)`,
          ),
        );
      return ok(lines.join("\n"));
    }
    if (command === "info") {
      const format = parseFlags(args, "--format")[0] ?? "";
      if (format.includes("MemTotal")) return ok(String(state.memoryTotalBytes));
      return ok("{}");
    }
    if (command === "stats") {
      if (state.failStats) return fail(state.failStats);
      const formatIndex = args.indexOf("--format");
      const format =
        formatIndex >= 0
          ? args[formatIndex + 1] ?? ""
          : "{{.Name}}\\t{{.CPUPerc}}\\t{{.MemUsage}}";
      const names = args.slice(formatIndex + 2);
      const lines: string[] = [];
      for (const name of names) {
        const container = state.containers.get(name);
        if (!container) return fail(`No such container: ${name}`);
        const stat = state.stats.get(name);
        const memoryBytes = stat?.memoryBytes ?? 0;
        const memoryLimit = stat?.memoryLimitBytes ?? container.memoryBytes ?? 0;
        const cpuPercent = stat?.cpuPercent ?? 0;
        const row = format
          .split(/\t|\\t/)
          .map((token) => {
            if (token.includes("{{.Name}}")) return name;
            if (token.includes("{{.CPUPerc}}")) return `${cpuPercent}%`;
            if (token.includes("{{.MemUsage}}")) return `${memoryBytes}B / ${memoryLimit}B`;
            return "";
          })
          .join("\t");
        lines.push(row);
      }
      return ok(lines.join("\n"));
    }
    return fail(`Unexpected docker command in test: ${args.join(" ")}`);
  };

  return {
    state,
    docker: new DockerCli("/usr/local/bin/docker", runner),
    calls,
  };
}
