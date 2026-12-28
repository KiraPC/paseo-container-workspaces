import type {
  ContainerMode,
  ContainerSettingsValues,
  TurnOffBehavior,
} from "../shared/settings";

export interface SettingsDraft {
  image: string;
  memory: string;
  cpus: string;
  pidsLimit: string;
  dockerPath: string;
  enabledByDefault: boolean;
  defaultMode: ContainerMode;
  turnOffBehavior: TurnOffBehavior;
  sharedFolders: string[];
  sharedImage: string;
  sharedMemory: string;
  sharedCpus: string;
  sharedPidsLimit: string;
}

export function settingsDraftFromValues(values: ContainerSettingsValues): SettingsDraft {
  return {
    image: values.image,
    memory: values.memory,
    cpus: String(values.cpus),
    pidsLimit: String(values.pidsLimit),
    dockerPath: values.dockerPath,
    enabledByDefault: values.enabledByDefault,
    defaultMode: values.defaultMode,
    turnOffBehavior: values.turnOffBehavior,
    sharedFolders: [...values.shared.folders],
    sharedImage: values.shared.image ?? "",
    sharedMemory: values.shared.memory ?? "",
    sharedCpus:
      values.shared.cpus !== undefined ? String(values.shared.cpus) : "",
    sharedPidsLimit:
      values.shared.pidsLimit !== undefined ? String(values.shared.pidsLimit) : "",
  };
}

export function clearSharedOverrides(draft: SettingsDraft): SettingsDraft {
  return {
    ...draft,
    sharedImage: "",
    sharedMemory: "",
    sharedCpus: "",
    sharedPidsLimit: "",
  };
}

export interface SettingsSaveTarget {
  getRevision(): string;
  save(values: ContainerSettingsValues, revision: string): Promise<boolean>;
  reload(): Promise<void>;
}

/** Saves the draft and reloads the revision after a conflict without touching the draft. */
export async function saveSettingsDraft(
  target: SettingsSaveTarget,
  values: ContainerSettingsValues,
): Promise<boolean> {
  const ok = await target.save(values, target.getRevision());
  if (!ok) await target.reload();
  return ok;
}
