import type { ContainerOverridesPatch, ContainerStatus } from "../shared/control";
import {
  applyContainerOverridesPatch,
  containerOverridesValidationError,
  type ContainerMode,
  type ContainerOverrides,
} from "../shared/settings";

export type OverrideField = "image" | "memory" | "cpus" | "pidsLimit";

export interface SettingsDraft {
  mode: ContainerMode;
  image: string;
  memory: string;
  cpus: string;
  pidsLimit: string;
}

export function draftFromStatus(
  status: Pick<ContainerStatus, "modeSettings">,
  mode: ContainerMode,
): SettingsDraft {
  const values = status.modeSettings[mode].overrides;
  return {
    mode,
    image: values.image ?? "",
    memory: values.memory ?? "",
    cpus: values.cpus !== undefined ? String(values.cpus) : "",
    pidsLimit: values.pidsLimit !== undefined ? String(values.pidsLimit) : "",
  };
}

export function patchFromDraft(
  current: ContainerOverrides,
  draft: SettingsDraft,
): ContainerOverridesPatch {
  const patch: ContainerOverridesPatch = {};
  const image = draft.image.trim();
  if (image !== (current.image ?? "")) patch.image = image || null;
  const memory = draft.memory.trim();
  if (memory !== (current.memory ?? "")) patch.memory = memory || null;
  const cpus = draft.cpus.trim();
  if (cpus !== (current.cpus !== undefined ? String(current.cpus) : "")) {
    patch.cpus = cpus ? Number(cpus) : null;
  }
  const pidsLimit = draft.pidsLimit.trim();
  if (pidsLimit !== (current.pidsLimit !== undefined ? String(current.pidsLimit) : "")) {
    patch.pidsLimit = pidsLimit ? Number(pidsLimit) : null;
  }
  return patch;
}

export function restorePatch(overrides: ContainerOverrides): ContainerOverridesPatch {
  return {
    image: overrides.image ?? null,
    memory: overrides.memory ?? null,
    cpus: overrides.cpus ?? null,
    pidsLimit: overrides.pidsLimit ?? null,
  };
}

export type DraftValidation =
  | { ok: true; patch: ContainerOverridesPatch; applyDraft: boolean }
  | { ok: false; error: string };

export function validateSettingsDraft(
  status: Pick<ContainerStatus, "mode" | "modeSettings">,
  draft: SettingsDraft,
): DraftValidation {
  const modeSettings = status.modeSettings[draft.mode];
  if (draft.mode === "shared" && !status.modeSettings.shared.available) {
    return {
      ok: false,
      error:
        status.modeSettings.shared.unavailableReason ??
        "The shared container is not available for this workspace.",
    };
  }
  const patch = patchFromDraft(modeSettings.overrides, draft);
  const candidate = applyContainerOverridesPatch(modeSettings.overrides, patch);
  const error = containerOverridesValidationError(candidate);
  if (error) return { ok: false, error };
  return {
    ok: true,
    patch,
    applyDraft: Object.keys(patch).length > 0 || draft.mode !== status.mode,
  };
}

export type TurnOnPlan =
  | {
      ok: true;
      mode: ContainerMode;
      applyDraft: boolean;
      patch: ContainerOverridesPatch;
    }
  | { ok: false; error: string };

export function planTurnOn(
  status: Pick<ContainerStatus, "mode" | "modeSettings">,
  draft: SettingsDraft | null,
): TurnOnPlan {
  const selected = draft ?? draftFromStatus(status, status.mode);
  const validation = validateSettingsDraft(status, selected);
  if (!validation.ok) return validation;
  return {
    ok: true,
    mode: selected.mode,
    applyDraft: draft !== null && validation.applyDraft,
    patch: validation.patch,
  };
}

/** The download on offer is for the saved choice, so it must wait while the draft picks another. */
export function hasUnsavedImageChoice(
  status: Pick<ContainerStatus, "mode" | "modeSettings">,
  draft: SettingsDraft | null,
): boolean {
  if (!draft) return false;
  const saved = status.modeSettings[draft.mode].overrides.image ?? "";
  return draft.mode !== status.mode || draft.image.trim() !== saved;
}

export function rpcErrorMessage(error: unknown): string {
  let raw = error instanceof Error ? error.message : String(error);
  if (typeof error === "object" && error !== null && "userMessage" in error) {
    const userMessage = (error as { userMessage?: unknown }).userMessage;
    if (typeof userMessage === "string" && userMessage.trim()) raw = userMessage;
  }
  const cleaned = raw
    .replace(/^Request failed:\s*/i, "")
    .replace(/(?:\s*[,(]?\s*(?:requestType|code)=\S+)+[)\s]*$/i, "")
    .trim();
  return cleaned || raw;
}
