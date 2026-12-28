import { JsonFileStore } from "./json-store";

export type DownloadKind = "image" | "dockerfile" | "codex";

export interface DownloadApprovals {
  images: Record<string, true>;
  codex: boolean;
}

export interface DownloadStoreOptions {
  filePath: string;
  log?: (message: string) => void;
}

export interface ImageDownloadApprovals {
  isImageApproved(image: string): Promise<boolean>;
}

export interface CodexDownloadApprovals {
  isCodexEnabled(): Promise<boolean>;
}

export type DownloadApprovalsSource = ImageDownloadApprovals & CodexDownloadApprovals;

export const CODEX_NOT_ENABLED_MESSAGE =
  "Codex in containers is not enabled. Open Settings > Plugins > Container Workspaces and press Enable Codex.";

export function imageNotApprovedMessage(image: string): string {
  return `Image "${image}" is not on this machine. Open the Container button in this workspace and press Download image.`;
}

export function dockerfileNotApprovedMessage(image: string): string {
  return `Image "${image}" is not on this machine. Open the Container button in this workspace and press Build image.`;
}

export class DownloadNotApprovedError extends Error {
  readonly kind: DownloadKind;
  readonly reference: string;

  constructor(kind: DownloadKind, reference: string, message: string) {
    super(message);
    this.name = "DownloadNotApprovedError";
    this.kind = kind;
    this.reference = reference;
  }
}

export function isDownloadNotApprovedError(
  error: unknown,
): error is DownloadNotApprovedError {
  return error instanceof DownloadNotApprovedError;
}

function parseDownloadApprovals(parsed: unknown): DownloadApprovals {
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("expected a JSON object");
  }
  const record = parsed as Record<string, unknown>;
  const images: Record<string, true> = {};
  if (record.images !== undefined) {
    if (
      typeof record.images !== "object" ||
      record.images === null ||
      Array.isArray(record.images)
    ) {
      throw new Error("images must be a JSON object");
    }
    for (const [key, value] of Object.entries(record.images as Record<string, unknown>)) {
      const image = key.trim();
      if (!image) throw new Error("an image approval has an empty key");
      if (value !== true) throw new Error(`approval for "${key}" must be true`);
      images[image] = true;
    }
  }
  let codex = false;
  if (record.codex !== undefined) {
    if (typeof record.codex !== "boolean") {
      throw new Error("codex must be a boolean");
    }
    codex = record.codex;
  }
  return { images, codex };
}

/** Keeps the user's download and build approvals in a JSON file. */
export class DownloadStore {
  private readonly store: JsonFileStore<DownloadApprovals>;

  constructor(options: DownloadStoreOptions) {
    this.store = new JsonFileStore({
      filePath: options.filePath,
      label: "download approvals",
      fallback: () => ({ images: {}, codex: false }),
      parse: parseDownloadApprovals,
      log: options.log,
    });
  }

  list(): Promise<DownloadApprovals> {
    return this.store.list();
  }

  async isImageApproved(image: string): Promise<boolean> {
    const reference = image.trim();
    if (!reference) return false;
    const approvals = await this.store.list();
    return approvals.images[reference] === true;
  }

  approveImage(image: string): Promise<DownloadApprovals> {
    const reference = image.trim();
    if (!reference) {
      return Promise.reject(new Error("Missing image reference to approve."));
    }
    return this.store.update((current) => ({
      ...current,
      images: { ...current.images, [reference]: true },
    }));
  }

  async isCodexEnabled(): Promise<boolean> {
    return (await this.store.list()).codex;
  }

  setCodexEnabled(enabled: boolean): Promise<DownloadApprovals> {
    return this.store.update((current) => ({ ...current, codex: enabled }));
  }
}
