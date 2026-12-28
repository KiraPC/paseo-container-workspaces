import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

export interface JsonFileStoreOptions<T> {
  filePath: string;
  label: string;
  fallback: () => T;
  parse: (parsed: unknown) => T;
  log?: (message: string) => void;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * A JSON file with serialized updates and atomic writes. A missing file is the fallback value.
 * Unreadable or invalid files are logged and treated as the fallback without being rewritten;
 * the next change moves the invalid file aside as `.bak` before writing.
 */
export class JsonFileStore<T> {
  private readonly filePath: string;
  private readonly label: string;
  private readonly fallback: () => T;
  private readonly parse: (parsed: unknown) => T;
  private readonly log: (message: string) => void;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(options: JsonFileStoreOptions<T>) {
    this.filePath = options.filePath;
    this.label = options.label;
    this.fallback = options.fallback;
    this.parse = options.parse;
    this.log = options.log ?? ((message) => console.error(message));
  }

  private enqueue<TResult>(task: () => Promise<TResult>): Promise<TResult> {
    const run = this.queue.then(task, task);
    this.queue = run.then(
      () => {},
      () => {},
    );
    return run;
  }

  private async read(): Promise<{ value: T; corrupt: boolean }> {
    let text: string;
    try {
      text = await readFile(this.filePath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return { value: this.fallback(), corrupt: false };
      }
      this.log(
        `Could not read ${this.label} from ${this.filePath}: ${errorMessage(error)}`,
      );
      return { value: this.fallback(), corrupt: true };
    }
    try {
      const parsed: unknown = JSON.parse(text);
      return { value: this.parse(parsed), corrupt: false };
    } catch (error) {
      this.log(
        `Could not parse ${this.label} in ${this.filePath}: ${errorMessage(error)}`,
      );
      return { value: this.fallback(), corrupt: true };
    }
  }

  list(): Promise<T> {
    return this.enqueue(async () => (await this.read()).value);
  }

  update(mutate: (current: T) => T | Promise<T>): Promise<T> {
    return this.enqueue(async () => {
      const state = await this.read();
      const next = await mutate(state.value);
      await mkdir(dirname(this.filePath), { recursive: true });
      if (state.corrupt) {
        try {
          await rename(this.filePath, `${this.filePath}.bak`);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
            this.log(
              `Could not back up the invalid ${this.label} file ${this.filePath}: ${errorMessage(error)}`,
            );
          }
        }
      }
      const temp = `${this.filePath}.${process.pid}.${randomUUID()}.tmp`;
      try {
        await writeFile(temp, `${JSON.stringify(next, null, 2)}\n`, "utf8");
        await rename(temp, this.filePath);
      } catch (error) {
        await rm(temp, { force: true }).catch(() => {});
        throw error;
      }
      return next;
    });
  }
}
