import { JsonFileStore } from "./json-store";

export interface ContainerFolder {
  cwd: string;
  /** The workspace's container choice, so a command still reaches the right container. */
  config?: unknown;
  /** An untrusted repository must stay unable to choose the image. */
  untrusted?: boolean;
  /** When the workspace was archived, in milliseconds. Its teardown may still run for a while. */
  archivedAt?: number;
}

export type ContainerFolders = Record<string, ContainerFolder>;

function parseContainerFolders(parsed: unknown): ContainerFolders {
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("expected a JSON object");
  }
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof (value as ContainerFolder | null)?.cwd !== "string") {
      throw new Error(`entry "${key}" has no folder`);
    }
  }
  return parsed as ContainerFolders;
}

/**
 * The folders of workspaces with Container on. Paseo no longer reports a workspace once it is
 * archived, while its teardown still has to run in the container, also after a plugin restart.
 */
export class ContainerFolderStore {
  private readonly store: JsonFileStore<ContainerFolders>;

  constructor(options: { filePath: string; log?: (message: string) => void }) {
    this.store = new JsonFileStore({
      filePath: options.filePath,
      label: "container folders",
      fallback: () => ({}),
      parse: parseContainerFolders,
      log: options.log,
    });
  }

  list(): Promise<ContainerFolders> {
    return this.store.list();
  }

  async set(workspaceId: string, folder: ContainerFolder | null): Promise<void> {
    const saved = (await this.store.list())[workspaceId];
    if (JSON.stringify(saved) === JSON.stringify(folder ?? undefined)) return;
    await this.store.update((current) => {
      const next = { ...current };
      if (folder) next[workspaceId] = folder;
      else delete next[workspaceId];
      return next;
    });
  }
}
