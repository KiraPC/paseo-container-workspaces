import test from "node:test";
import assert from "node:assert/strict";
import {
  buildImageOptions,
  detectedShortLabel,
  newWorkspaceImageDisplay,
  newWorkspaceImagePatch,
} from "../client/image-options";
import { IMAGE_CATALOG } from "../shared/images";

test("image options put the suggestion first, then Default, then the catalog", () => {
  const options = buildImageOptions({
    suggestion: {
      image: "maven:3-eclipse-temurin-21",
      label: "Java 21 + Maven",
      file: "pom.xml",
    },
  });
  assert.equal(options[0].id, "suggestion:maven:3-eclipse-temurin-21");
  assert.match(options[0].description ?? "", /from pom\.xml/);
  assert.equal(options[1].id, "default");
  assert.equal(options[1].image, null);
  assert.equal(options.length, IMAGE_CATALOG.length + 1);
  assert.ok(!options.slice(2).some((option) => option.image === "maven:3-eclipse-temurin-21"));
  assert.equal(
    options[2].description,
    IMAGE_CATALOG.find((entry) => entry.image !== "maven:3-eclipse-temurin-21")?.image,
  );
});

test("typing filters labels and image names and adds a valid custom image", () => {
  const java = buildImageOptions({ query: "java" });
  assert.ok(java.some((option) => option.label === "Java 21 + Maven"));
  assert.ok(!java.some((option) => option.label === "Node 24"));
  assert.ok(!java.some((option) => option.defaultOption));

  const custom = buildImageOptions({ query: "ghcr.io/team/app:1" });
  assert.equal(custom.length, 1);
  assert.equal(custom[0].custom, true);
  assert.equal(custom[0].label, 'Use "ghcr.io/team/app:1"');
  assert.equal(custom[0].image, "ghcr.io/team/app:1");

  const catalogQuery = buildImageOptions({ query: "maven:3-eclipse-temurin-21" });
  assert.ok(catalogQuery.some((option) => option.label === "Java 21 + Maven"));
  assert.ok(!catalogQuery.some((option) => option.custom));

  const invalid = buildImageOptions({ query: "not an image" });
  assert.equal(invalid.length, 0);
});

test("default option can be hidden for the default image field", () => {
  const options = buildImageOptions({ allowDefault: false });
  assert.equal(options.length, IMAGE_CATALOG.length);
  assert.ok(!options.some((option) => option.defaultOption));
});

test("new workspace image display explains the effective source", () => {
  const base = {
    defaultImage: "mcr.microsoft.com/devcontainers/javascript-node:24",
    remembered: null,
    detected: null,
    repository: null,
  };
  assert.equal(
    newWorkspaceImageDisplay({ context: base, fallbackDefaultImage: base.defaultImage }).label,
    "Node 24 (default)",
  );
  assert.equal(
    newWorkspaceImageDisplay({
      context: { ...base, detected: { image: "maven:3-eclipse-temurin-21", label: "Java 21 + Maven", file: "pom.xml" } },
      fallbackDefaultImage: base.defaultImage,
    }).label,
    "Node 24 · Java found",
  );
  assert.equal(
    newWorkspaceImageDisplay({
      context: { ...base, remembered: "maven:3-eclipse-temurin-21" },
      fallbackDefaultImage: base.defaultImage,
    }).label,
    "Java 21 + Maven (last used)",
  );
  assert.equal(
    newWorkspaceImageDisplay({
      context: {
        ...base,
        remembered: "maven:3-eclipse-temurin-21",
        repository: { kind: "dockerfile" },
      },
      fallbackDefaultImage: base.defaultImage,
    }).label,
    "From repository",
  );
  assert.equal(
    newWorkspaceImageDisplay({
      chosenImage: "gradle:9-jdk21",
      context: { ...base, detected: { image: "maven:3-eclipse-temurin-21", label: "Java 21 + Maven", file: "pom.xml" } },
      fallbackDefaultImage: base.defaultImage,
    }).label,
    "Java 21 + Gradle",
  );
  assert.equal(
    newWorkspaceImageDisplay({
      explicitDefault: true,
      context: { ...base, remembered: "maven:3-eclipse-temurin-21" },
      fallbackDefaultImage: base.defaultImage,
    }).label,
    "Node 24 (default)",
  );
});

test("new workspace image patch sets, clears and marks an explicit default", () => {
  const start = {
    "container-workspaces.container": { mode: "own", memory: "2g" },
  };
  const chosen = newWorkspaceImagePatch(start, "gradle:9-jdk21");
  assert.deepEqual(chosen, {
    "container-workspaces.container": {
      mode: "own",
      memory: "2g",
      image: "gradle:9-jdk21",
    },
    "container-workspaces.image-default": null,
  });
  const metadata = { ...start, ...chosen };
  const chosenMetadata = Object.fromEntries(
    Object.entries(metadata).filter(([, value]) => value !== null),
  );
  const cleared = newWorkspaceImagePatch(chosenMetadata, null);
  assert.deepEqual(cleared, {
    "container-workspaces.container": { mode: "own", memory: "2g" },
    "container-workspaces.image-default": true,
  });
});

test("detected short labels name the language", () => {
  assert.equal(detectedShortLabel("Java 21 + Maven"), "Java");
  assert.equal(detectedShortLabel("Node 24"), "Node");
  assert.equal(detectedShortLabel(".NET 10"), ".NET");
  assert.equal(detectedShortLabel("C++"), "C++");
  assert.equal(detectedShortLabel("Rust"), "Rust");
});

test("image search matches word starts in the label, then image substrings", () => {
  assert.ok(buildImageOptions({ query: "jav" }).some((option) => option.label === "Java 21 + Maven"));
  assert.ok(buildImageOptions({ query: "pyth" }).some((option) => option.label === "Python 3.14"));
  assert.ok(buildImageOptions({ query: "grad" }).some((option) => option.label === "Java 21 + Gradle"));
  assert.deepEqual(
    buildImageOptions({ query: "java 21 mav" }).map((option) => option.label),
    ["Java 21 + Maven", 'Use "java 21 mav"'].filter((label) => !label.startsWith("Use")),
  );
  assert.ok(buildImageOptions({ query: ".net" }).some((option) => option.label === ".NET 10"));
  assert.ok(buildImageOptions({ query: "c++" }).some((option) => option.label === "C++"));
  const java = buildImageOptions({ query: "java" });
  assert.ok(java.some((option) => option.label === "Java 21 + Maven"));
  assert.ok(!java.some((option) => option.label === "Node 24"));
  const nodeByImage = buildImageOptions({ query: "javascript" });
  assert.ok(nodeByImage.some((option) => option.label === "Node 24"));
  const mavenByImage = buildImageOptions({ query: "temurin" });
  assert.ok(mavenByImage.some((option) => option.label === "Java 21 + Maven"));
  assert.ok(!mavenByImage.some((option) => option.label === "Node 24"));
});

test("Use custom stays last after label matches", () => {
  const options = buildImageOptions({ query: "java" });
  assert.equal(options[options.length - 1].label, 'Use "java"');
  assert.equal(options[options.length - 1].custom, true);
});
