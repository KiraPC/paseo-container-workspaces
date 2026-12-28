import test from "node:test";
import assert from "node:assert/strict";
import {
  catalogEntryById,
  catalogEntryForImage,
  detectImage,
  IMAGE_CATALOG,
  imageLabel,
  imageRegistryHost,
  isValidImageReference,
} from "../shared/images";

test("image catalog lists every supported image with a unique id and label", () => {
  const ids = new Set(IMAGE_CATALOG.map((entry) => entry.id));
  assert.equal(ids.size, IMAGE_CATALOG.length);
  const images = new Set(IMAGE_CATALOG.map((entry) => entry.image));
  assert.equal(images.size, IMAGE_CATALOG.length);
  assert.equal(catalogEntryById("java-maven-21")?.image, "maven:3-eclipse-temurin-21");
  assert.equal(catalogEntryById("java-gradle-21")?.image, "gradle:9-jdk21");
  assert.equal(catalogEntryById("java-gradle-17")?.image, "gradle:8-jdk17");
  assert.equal(catalogEntryById("debian")?.image, "mcr.microsoft.com/devcontainers/base:trixie");
  assert.equal(IMAGE_CATALOG.length, 15);
  assert.equal(imageLabel("maven:3-eclipse-temurin-21"), "Java 21 + Maven");
  assert.equal(imageLabel("example/custom:1"), "example/custom:1");
  assert.equal(catalogEntryForImage(" gradle:9-jdk21 ")?.id, "java-gradle-21");
});

test("detection picks the first matching file name and reports the causing file", () => {
  assert.deepEqual(detectImage(["README.md", "package.json", "pom.xml"]), {
    entry: catalogEntryById("java-maven-21"),
    file: "pom.xml",
  });
  assert.equal(detectImage(["mvnw", "package.json"])?.entry.id, "java-maven-21");
  assert.equal(detectImage(["mvnw"])?.file, "mvnw");
  assert.equal(detectImage(["build.gradle.kts", "package.json"])?.entry.id, "java-gradle-21");
  assert.equal(detectImage(["settings.gradle"])?.entry.id, "java-gradle-21");
  assert.equal(detectImage(["go.mod", "package.json"])?.entry.id, "go-1.27");
  assert.equal(detectImage(["Cargo.toml"])?.entry.id, "rust");
  assert.equal(detectImage(["App.sln"])?.entry.id, "dotnet-10");
  assert.equal(detectImage(["App.slnx"])?.entry.id, "dotnet-10");
  assert.equal(detectImage(["App.csproj"])?.entry.id, "dotnet-10");
  assert.equal(detectImage(["composer.json"])?.entry.id, "php-8.5");
  assert.equal(detectImage(["Gemfile"])?.entry.id, "ruby-4.0");
  assert.equal(detectImage(["pyproject.toml"])?.entry.id, "python-3.14");
  assert.equal(detectImage(["requirements.txt"])?.entry.id, "python-3.14");
  assert.equal(detectImage(["setup.py"])?.entry.id, "python-3.14");
  assert.equal(detectImage(["CMakeLists.txt"])?.entry.id, "cpp");
  assert.equal(detectImage(["package.json"])?.entry.id, "node-24");
  assert.equal(detectImage(["README.md"]), null);
  assert.equal(detectImage([]), null);
});

test("detection never looks inside subfolders or matches partial file names", () => {
  assert.equal(detectImage(["sub/pom.xml"]), null);
  assert.equal(detectImage(["my-pom.xml"]), null);
  assert.equal(detectImage(["package.json.bak"]), null);
  assert.equal(detectImage(["not.Cargo.toml"]), null);
});

test("image reference validation accepts Docker references and rejects invalid ones", () => {
  for (const valid of [
    "ubuntu",
    "ubuntu:24.04",
    "maven:3-eclipse-temurin-21",
    "ghcr.io/owner/repo:1.2.3",
    "registry.example.com:5000/team/app:latest",
    "localhost:5000/app",
    "localhost/app",
    "repo_name/app-test:v1",
    "example/app@sha256:" + "a".repeat(64),
  ]) {
    assert.equal(isValidImageReference(valid), true, valid);
  }
  for (const invalid of [
    "",
    " ",
    " ubuntu",
    "ubuntu ",
    "Ubuntu",
    "example/app:",
    "example/app:-bad",
    "example/app:tag with space",
    ":tag",
    "example//app",
    "example/App",
    "-bad",
    "example/app@sha256:short",
    "http://registry/app",
  ]) {
    assert.equal(isValidImageReference(invalid), false, invalid);
  }
});

test("image registry host is read from the reference or defaults to Docker Hub", () => {
  assert.equal(imageRegistryHost("maven:3-eclipse-temurin-21"), "Docker Hub");
  assert.equal(imageRegistryHost("owner/app:1"), "Docker Hub");
  assert.equal(imageRegistryHost("ghcr.io/owner/app:1"), "ghcr.io");
  assert.equal(imageRegistryHost("registry.example.com:5000/app"), "registry.example.com:5000");
  assert.equal(imageRegistryHost("localhost:5000/app"), "localhost:5000");
  assert.equal(imageRegistryHost("localhost/app"), "localhost");
});
