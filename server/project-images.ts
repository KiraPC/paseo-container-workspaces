import { JsonFileStore } from "./json-store";

export type ProjectImages = Record<string, string>;

export interface ProjectImageStoreOptions {
  filePath: string;
  log?: (message: string) => void;
}

function parseProjectImages(parsed: unknown): ProjectImages {
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("expected a JSON object");
  }
  const images: ProjectImages = {};
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof value !== "string") {
      throw new Error(`entry "${key}" is not a string`);
    }
    const projectId = key.trim();
    const image = value.trim();
    if (!projectId || !image) throw new Error(`entry "${key}" is invalid`);
    images[projectId] = image;
  }
  return images;
}

/** Remembers one image per project in a JSON file. */
export class ProjectImageStore {
  private readonly store: JsonFileStore<ProjectImages>;

  constructor(options: ProjectImageStoreOptions) {
    this.store = new JsonFileStore({
      filePath: options.filePath,
      label: "remembered images",
      fallback: () => ({}),
      parse: parseProjectImages,
      log: options.log,
    });
  }

  list(): Promise<ProjectImages> {
    return this.store.list();
  }

  set(projectId: string, image: string | null): Promise<ProjectImages> {
    const id = projectId.trim();
    if (!id) {
      return Promise.reject(new Error("Missing project id for a remembered image."));
    }
    const trimmedImage = image?.trim() ?? "";
    return this.store.update((current) => {
      const images = { ...current };
      if (trimmedImage) images[id] = trimmedImage;
      else delete images[id];
      return images;
    });
  }
}
