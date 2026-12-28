export interface ImageCatalogEntry {
  id: string;
  label: string;
  image: string;
  /** Project root file names or "*.ext" globs that suggest this image. */
  detect: readonly string[];
}

export const IMAGE_CATALOG: readonly ImageCatalogEntry[] = [
  {
    id: "node-24",
    label: "Node 24",
    image: "mcr.microsoft.com/devcontainers/javascript-node:24",
    detect: ["package.json"],
  },
  {
    id: "java-maven-25",
    label: "Java 25 + Maven",
    image: "maven:3-eclipse-temurin-25",
    detect: [],
  },
  {
    id: "java-maven-21",
    label: "Java 21 + Maven",
    image: "maven:3-eclipse-temurin-21",
    detect: ["pom.xml", "mvnw"],
  },
  {
    id: "java-maven-17",
    label: "Java 17 + Maven",
    image: "maven:3-eclipse-temurin-17",
    detect: [],
  },
  {
    id: "java-gradle-25",
    label: "Java 25 + Gradle",
    image: "gradle:9-jdk25",
    detect: [],
  },
  {
    id: "java-gradle-21",
    label: "Java 21 + Gradle",
    image: "gradle:9-jdk21",
    detect: ["build.gradle", "build.gradle.kts", "settings.gradle", "settings.gradle.kts", "gradlew"],
  },
  {
    id: "java-gradle-17",
    label: "Java 17 + Gradle",
    image: "gradle:8-jdk17",
    detect: [],
  },
  {
    id: "python-3.14",
    label: "Python 3.14",
    image: "mcr.microsoft.com/devcontainers/python:3.14",
    detect: ["pyproject.toml", "requirements.txt", "setup.py"],
  },
  {
    id: "go-1.27",
    label: "Go 1.27",
    image: "mcr.microsoft.com/devcontainers/go:1.27",
    detect: ["go.mod"],
  },
  {
    id: "rust",
    label: "Rust",
    image: "mcr.microsoft.com/devcontainers/rust:1",
    detect: ["Cargo.toml"],
  },
  {
    id: "dotnet-10",
    label: ".NET 10",
    image: "mcr.microsoft.com/devcontainers/dotnet:10.0",
    detect: ["*.sln", "*.slnx", "*.csproj"],
  },
  {
    id: "php-8.5",
    label: "PHP 8.5",
    image: "mcr.microsoft.com/devcontainers/php:8.5",
    detect: ["composer.json"],
  },
  {
    id: "ruby-4.0",
    label: "Ruby 4.0",
    image: "mcr.microsoft.com/devcontainers/ruby:4.0",
    detect: ["Gemfile"],
  },
  {
    id: "cpp",
    label: "C++",
    image: "mcr.microsoft.com/devcontainers/cpp:trixie",
    detect: ["CMakeLists.txt"],
  },
  {
    id: "debian",
    label: "Debian",
    image: "mcr.microsoft.com/devcontainers/base:trixie",
    detect: [],
  },
];

/** Detection priority: package.json is last because many projects have one only for tooling. */
const DETECTION_ORDER = [
  "java-maven-21",
  "java-gradle-21",
  "go-1.27",
  "rust",
  "dotnet-10",
  "php-8.5",
  "ruby-4.0",
  "python-3.14",
  "cpp",
  "node-24",
] as const;

export function catalogEntryById(id: string): ImageCatalogEntry | null {
  return IMAGE_CATALOG.find((entry) => entry.id === id) ?? null;
}

export function catalogEntryForImage(image: string): ImageCatalogEntry | null {
  const trimmed = image.trim();
  return IMAGE_CATALOG.find((entry) => entry.image === trimmed) ?? null;
}

export function imageLabel(image: string): string {
  return catalogEntryForImage(image)?.label ?? image.trim();
}

export interface ImageSuggestion {
  entry: ImageCatalogEntry;
  file: string;
}

function matchesDetect(fileName: string, pattern: string): boolean {
  if (pattern.startsWith("*.")) return fileName.endsWith(pattern.slice(1));
  return fileName === pattern;
}

/** Detect the suggested image from project root file names only, never file contents. */
export function detectImage(fileNames: readonly string[]): ImageSuggestion | null {
  for (const id of DETECTION_ORDER) {
    const entry = catalogEntryById(id);
    if (!entry) continue;
    for (const pattern of entry.detect) {
      const file = fileNames.find((name) => matchesDetect(name, pattern));
      if (file) return { entry, file };
    }
  }
  return null;
}

const DOMAIN_COMPONENT = "[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?";
const DOMAIN = `(?:localhost(?::[0-9]+)?|(?:${DOMAIN_COMPONENT}\\.)+${DOMAIN_COMPONENT}(?::[0-9]+)?|${DOMAIN_COMPONENT}:[0-9]+)`;
const PATH_COMPONENT = "[a-z0-9]+(?:(?:[._]|__|[-]+)[a-z0-9]+)*";
const TAG = "[\\w][\\w.-]{0,127}";
const DIGEST = "[A-Za-z][A-Za-z0-9]*(?:[-_+.][A-Za-z][A-Za-z0-9]*)*:[0-9a-fA-F]{32,}";
const IMAGE_REFERENCE = new RegExp(
  `^(?:${DOMAIN}/)?${PATH_COMPONENT}(?:/${PATH_COMPONENT})*(?::${TAG})?(?:@${DIGEST})?$`,
);

export function isValidImageReference(value: string): boolean {
  if (!value || value !== value.trim() || /\s/.test(value)) return false;
  if (value.length > 512) return false;
  return IMAGE_REFERENCE.test(value);
}


/** The registry host for a Docker image reference, or Docker Hub when none is named. */
export function imageRegistryHost(image: string): string {
  const trimmed = image.trim();
  const slash = trimmed.indexOf("/");
  if (slash > 0) {
    const first = trimmed.slice(0, slash);
    if (first.includes(".") || first.includes(":") || first === "localhost") {
      return first;
    }
  }
  return "Docker Hub";
}
