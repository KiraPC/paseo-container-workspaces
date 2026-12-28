import {
  catalogEntryForImage,
  IMAGE_CATALOG,
  imageLabel,
  isValidImageReference,
  type ImageCatalogEntry,
} from "../shared/images";
import {
  CONTAINER_METADATA_KEY,
  EXPLICIT_DEFAULT_IMAGE_METADATA_KEY,
  parseWorkspaceContainerConfig,
} from "../shared/settings";

export interface ImageSuggestionInput {
  image: string;
  label: string;
  file: string;
}

export interface ImageOption {
  id: string;
  label: string;
  description?: string;
  /** Null means "Default" (no workspace or shared override). */
  image: string | null;
  custom?: boolean;
  suggested?: boolean;
  defaultOption?: boolean;
}

export function detectedShortLabel(label: string): string {
  const short = label
    .replace(/\s\+\s.*$/, "")
    .replace(/\s+v?\d+(?:\.\d+)*$/, "")
    .trim();
  return short || label;
}

export function labelMatchesQuery(label: string, query: string): boolean {
  const words = query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  if (words.length === 0) return true;
  const tokens = label
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  return words.every((word) => tokens.some((token) => token.startsWith(word)));
}

export function buildImageOptions(input: {
  query?: string;
  suggestion?: ImageSuggestionInput | null;
  allowDefault?: boolean;
  defaultLabel?: string;
  defaultDescription?: string;
  catalog?: readonly ImageCatalogEntry[];
}): ImageOption[] {
  const query = (input.query ?? "").trim().toLowerCase();
  const options: ImageOption[] = [];
  if (input.suggestion) {
    const suggestion = input.suggestion;
    options.push({
      id: `suggestion:${suggestion.image}`,
      label: suggestion.label,
      description: `${suggestion.image} · from ${suggestion.file}`,
      image: suggestion.image,
      suggested: true,
    });
  }
  if (input.allowDefault !== false) {
    options.push({
      id: "default",
      label: input.defaultLabel ?? "Default",
      ...(input.defaultDescription ? { description: input.defaultDescription } : {}),
      image: null,
      defaultOption: true,
    });
  }
  for (const entry of input.catalog ?? IMAGE_CATALOG) {
    if (input.suggestion?.image === entry.image) continue;
    options.push({
      id: `catalog:${entry.id}`,
      label: entry.label,
      description: entry.image,
      image: entry.image,
    });
  }
  let filtered: ImageOption[];
  if (!query) {
    filtered = options;
  } else {
    const labelMatches = options.filter((option) =>
      labelMatchesQuery(option.label, query),
    );
    filtered =
      labelMatches.length > 0
        ? labelMatches
        : options.filter((option) =>
            (option.image ?? "").toLowerCase().includes(query),
          );
  }
  const trimmed = (input.query ?? "").trim();
  if (trimmed && isValidImageReference(trimmed) && !catalogEntryForImage(trimmed)) {
    if (!filtered.some((option) => option.image === trimmed)) {
      filtered.push({
        id: `custom:${trimmed}`,
        label: `Use "${trimmed}"`,
        image: trimmed,
        custom: true,
      });
    }
  }
  return filtered;
}

export interface ProjectImageContext {
  defaultImage: string;
  remembered: string | null;
  detected: ImageSuggestionInput | null;
  repository:
    | { kind: "image"; image: string }
    | { kind: "dockerfile" }
    | null;
}

export interface ImageDisplay {
  id: string;
  label: string;
  description?: string;
  image: string | null;
  source: "chosen" | "repository" | "remembered" | "default";
}

export function newWorkspaceImageDisplay(input: {
  chosenImage?: string | null;
  explicitDefault?: boolean;
  context?: ProjectImageContext | null;
  fallbackDefaultImage: string;
}): ImageDisplay {
  const context: ProjectImageContext = input.context ?? {
    defaultImage: input.fallbackDefaultImage,
    remembered: null,
    detected: null,
    repository: null,
  };
  const chosen = input.chosenImage?.trim() || null;
  let source: ImageDisplay["source"];
  let label: string;
  let description: string | undefined;
  let effectiveImage: string | null;
  if (chosen) {
    source = "chosen";
    const catalogLabel = imageLabel(chosen);
    label = catalogLabel;
    description = catalogLabel !== chosen ? chosen : undefined;
    effectiveImage = chosen;
  } else if (context.repository) {
    source = "repository";
    label = "From repository";
    description =
      context.repository.kind === "image"
        ? context.repository.image
        : "Dockerfile in the repository";
    effectiveImage =
      context.repository.kind === "image" ? context.repository.image : null;
  } else if (!input.explicitDefault && context.remembered) {
    source = "remembered";
    const rememberedLabel = imageLabel(context.remembered);
    label = `${rememberedLabel} (last used)`;
    description = rememberedLabel !== context.remembered ? context.remembered : undefined;
    effectiveImage = context.remembered;
  } else {
    source = "default";
    const defaultLabel = imageLabel(context.defaultImage);
    // The suggestion added below already says that nothing was chosen; keep the field short.
    label =
      context.detected && context.detected.image !== context.defaultImage
        ? defaultLabel
        : `${defaultLabel} (default)`;
    description = defaultLabel !== context.defaultImage ? context.defaultImage : undefined;
    effectiveImage = context.defaultImage;
  }
  if (
    !chosen &&
    context.detected &&
    context.detected.image !== effectiveImage
  ) {
    label = `${label} · ${detectedShortLabel(context.detected.label)} found`;
  }
  return {
    id: `${source}:${effectiveImage ?? "repository"}`,
    label,
    ...(description ? { description } : {}),
    image: effectiveImage,
    source,
  };
}

export function newWorkspaceImagePatch(
  metadata: Readonly<Record<string, unknown>>,
  image: string | null,
): Record<string, unknown> {
  const raw = metadata[CONTAINER_METADATA_KEY];
  const container =
    typeof raw === "object" && raw !== null && !Array.isArray(raw)
      ? { ...(raw as Record<string, unknown>) }
      : {};
  if (image === null) {
    delete container.image;
    return {
      [CONTAINER_METADATA_KEY]: container,
      [EXPLICIT_DEFAULT_IMAGE_METADATA_KEY]: true,
    };
  }
  container.image = image.trim();
  return {
    [CONTAINER_METADATA_KEY]: container,
    [EXPLICIT_DEFAULT_IMAGE_METADATA_KEY]: null,
  };
}

export function chosenImageFromMetadata(
  metadata: Readonly<Record<string, unknown>>,
): string | null {
  return parseWorkspaceContainerConfig(metadata).image ?? null;
}
