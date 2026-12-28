import test from "node:test";
import assert from "node:assert/strict";
import {
  CODEX_DESCRIPTION,
  CODEX_DISABLE_NOTE,
  codexStateLabel,
  imageDownloadButtonLabel,
  imageDownloadPrompt,
  newWorkspaceDownloadLabel,
  visibleStatusErrors,
} from "../client/download-copy";

test("image download copy names the image, registry and size", () => {
  const prompt = imageDownloadPrompt({
    kind: "image",
    image: "maven:3-eclipse-temurin-21",
    registry: "Docker Hub",
    dockerfile: null,
  });
  assert.match(prompt, /Java 21 \+ Maven/);
  assert.match(prompt, /maven:3-eclipse-temurin-21/);
  assert.match(prompt, /Docker Hub/);
  assert.match(prompt, /few GB/);
  assert.equal(
    imageDownloadButtonLabel(
      {
        kind: "image",
        image: "maven:3-eclipse-temurin-21",
        registry: "Docker Hub",
        dockerfile: null,
      },
      false,
    ),
    "Download and turn on",
  );
  assert.equal(
    imageDownloadButtonLabel(
      {
        kind: "image",
        image: "maven:3-eclipse-temurin-21",
        registry: "Docker Hub",
        dockerfile: null,
      },
      true,
    ),
    "Download image",
  );
});

test("Dockerfile copy says the repository Dockerfile runs and uses build labels", () => {
  const info = {
    kind: "dockerfile" as const,
    image: "paseo-cw-a-b",
    registry: null,
    dockerfile: "/repo/Dockerfile",
  };
  assert.match(imageDownloadPrompt(info), /repository's Dockerfile/);
  assert.equal(imageDownloadButtonLabel(info, false), "Build and turn on");
  assert.equal(imageDownloadButtonLabel(info, true), "Build image");
});

test("New workspace and Codex copy match the contract", () => {
  assert.equal(
    newWorkspaceDownloadLabel(false, false),
    "Allow download",
  );
  assert.match(CODEX_DESCRIPTION, /@openai\/codex/);
  assert.match(CODEX_DESCRIPTION, /same version as on this computer/);
  assert.match(CODEX_DESCRIPTION, /model and login stay on the host/);
  assert.match(CODEX_DISABLE_NOTE, /Downloaded files stay until removed/);
  assert.match(CODEX_DISABLE_NOTE, /running containers are not touched/);
  assert.equal(codexStateLabel(null), "Checking...");
  assert.equal(codexStateLabel({ enabled: false, downloading: false, failed: null }), "Not enabled");
  assert.equal(codexStateLabel({ enabled: true, downloading: true, failed: null }), "Downloading Codex...");
  assert.equal(
    codexStateLabel({ enabled: true, downloading: false, failed: "HTTP 503" }),
    "Failed: HTTP 503",
  );
  assert.equal(
    codexStateLabel({ enabled: true, version: "0.174.0", downloaded: true, downloading: false, failed: null }),
    "Enabled · Codex 0.174.0",
  );
});

test("the popover does not repeat a refused launch it is already asking about", () => {
  const download = { kind: "image" as const, image: "a:1", registry: "Docker Hub", dockerfile: null };
  const refused = 'Image "a:1" is not on this machine. Open the Container button.';
  assert.equal(visibleStatusErrors([refused], download), null);
  assert.equal(visibleStatusErrors([refused, "other"], download), "other");
  assert.equal(visibleStatusErrors([refused], null), refused);
});
