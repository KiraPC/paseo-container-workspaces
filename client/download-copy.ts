import type { ImageDownloadInfo } from "../shared/control";
import { imageLabel } from "../shared/images";

export const CODEX_DESCRIPTION =
  "It downloads OpenAI's Linux version of Codex from npm (@openai/codex), the same version as on this computer, and again whenever that version changes. It only runs commands in the container; model and login stay on the host.";

export const CODEX_DISABLE_NOTE =
  "Disabling removes the approval. Downloaded files stay until removed, and running containers are not touched.";

export function imageDownloadPrompt(info: ImageDownloadInfo): string {
  if (info.kind === "dockerfile") {
    return `The repository Dockerfile is built into image ${info.image}. Building it runs the repository's Dockerfile.`;
  }
  const label = imageLabel(info.image);
  const image = label !== info.image ? `${label} (${info.image})` : info.image;
  return `Image ${image} is not on this machine. It downloads from ${info.registry ?? "Docker Hub"} and can take a few GB.`;
}

export function imageDownloadButtonLabel(
  info: ImageDownloadInfo,
  enabled: boolean,
): string {
  if (info.kind === "dockerfile") {
    return enabled ? "Build image" : "Build and turn on";
  }
  return enabled ? "Download image" : "Download and turn on";
}

/** The popover already asks for the missing image, so it does not repeat the refused launch. */
export function visibleStatusErrors(
  errors: string[],
  download: ImageDownloadInfo | null,
): string | null {
  const refused = download ? `Image "${download.image}" is not on this machine.` : null;
  const visible = refused ? errors.filter((error) => !error.includes(refused)) : errors;
  return visible.length > 0 ? visible.join("\n") : null;
}

export function newWorkspaceDownloadLabel(
  approving: boolean,
  failed: boolean,
): string {
  if (approving) return "Allowing download...";
  if (failed) return "Could not allow download. Try again";
  return "Allow download";
}

export interface CodexStatusCopyInput {
  enabled: boolean;
  version?: string | null;
  downloaded?: boolean;
  downloading: boolean;
  failed: string | null;
}

export function codexStateLabel(status: CodexStatusCopyInput | null | undefined): string {
  if (!status) return "Checking...";
  if (!status.enabled) return "Not enabled";
  if (status.downloading) return "Downloading Codex...";
  if (status.failed) return `Failed: ${status.failed}`;
  return status.version ? `Enabled · Codex ${status.version}` : "Enabled";
}
