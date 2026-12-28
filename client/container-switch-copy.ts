import { imageLabel } from "../shared/images";
import type { ContainerMode, TurnOffBehavior } from "../shared/settings";
export interface SwitchCopy {
  targetEnabled: boolean;
  explanation: string;
  buttonLabel: string;
  actionLabel: string;
}

function turnOffExplanation(
  mode: ContainerMode,
  behavior: TurnOffBehavior,
): string {
  if (mode === "shared") {
    return "Turning off reopens idle agents on the host and stops the shared container when no workspace uses it; its files are kept. Running agents move when their work ends.";
  }
  if (behavior === "delete") {
    return "Turning off reopens idle agents on the host and removes the container and its home folder once nothing uses it; running agents move when their work ends.";
  }
  return "Turning off reopens idle agents on the host and stops the container once nothing uses it; its files and home folder are kept. Running agents move when their work ends.";
}

export function switchCopy(
  enabled: boolean,
  pendingEnabled: boolean | null,
  pendingMessage: string | null = null,
  options: { mode?: ContainerMode; turnOffBehavior?: TurnOffBehavior } = {},
): SwitchCopy {
  const targetEnabled = pendingEnabled ?? !enabled;
  return {
    targetEnabled,
    explanation: targetEnabled
      ? "Turning on prepares the container and reopens idle agents in it; running agents move when their work ends."
      : turnOffExplanation(options.mode ?? "own", options.turnOffBehavior ?? "stop"),
    buttonLabel:
      pendingEnabled !== null
        ? pendingMessage ?? (targetEnabled ? "Preparing container..." : "Turning off...")
        : targetEnabled
          ? "Turn on container"
          : "Turn off container",
    actionLabel: targetEnabled ? "Turn on container" : "Turn off container",
  };
}

export function containerSwitchLabel(enabled: boolean, pending: number): string {
  const state = enabled ? "On" : "Off";
  if (pending > 0) return `Container: ${state} · ${pending} to move`;
  return `Container: ${state}`;
}

export function containerSwitchTitle(enabled: boolean, pending: number): string {
  return containerSwitchLabel(enabled, pending);
}

export function memoryBudgetText(budget: {
  totalBytes: number | null;
  usedBytes: number;
  overBudget: boolean;
}): string | null {
  if (budget.totalBytes === null && budget.usedBytes === 0) return null;
  const format = (bytes: number) => {
    if (bytes >= 1024 ** 3) {
      const value = bytes / 1024 ** 3;
      return `${Number.isInteger(value) ? value : value.toFixed(1)} GB`;
    }
    if (bytes >= 1024 ** 2) return `${Math.round(bytes / 1024 ** 2)} MB`;
    return `${bytes} B`;
  };
  if (budget.usedBytes === 0 && budget.totalBytes !== null) {
    return `No memory is assigned to running containers. Docker has ${format(budget.totalBytes)}.`;
  }
  return `Memory limits of running containers: ${format(budget.usedBytes)} of ${budget.totalBytes !== null ? format(budget.totalBytes) : "unknown"} available to Docker.${budget.overBudget ? " Over budget." : ""}`;
}

/** Says which image is used and, when nobody chose one, what the project files suggest. */
export function currentImageCopy(
  image: string,
  origin: "default" | "repository" | "workspace" | "shared",
  detected: { image: string; label: string; file: string } | null,
): string {
  const current = `Image: ${imageLabel(image)}.`;
  if (origin !== "default" || !detected || detected.image === image) return current;
  return `${current} This project has ${detected.file}: choose ${detected.label} in Settings to use it.`;
}

export function pendingChangesCopy(changes: readonly string[], mode: "own" | "shared"): string {
  const where = mode === "shared" ? "any workspace" : "this workspace";
  return `Waiting to change: ${changes.join(", ")}. It happens on its own when nothing in ${where} uses the container. Close its container terminals to do it now.`;
}
