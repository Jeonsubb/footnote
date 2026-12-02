import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { paths } from "./config.ts";

/** Tiny JSON file store. Good enough for a single-process demo service. */
export class JsonStore<T> {
  private readonly file: string;
  private value: T;

  constructor(name: string, initial: T, private readonly compact = false) {
    this.file = resolve(paths.var, name);
    mkdirSync(dirname(this.file), { recursive: true });
    this.value = existsSync(this.file) ? (JSON.parse(readFileSync(this.file, "utf8"), reviver) as T) : initial;
  }

  get(): T {
    return this.value;
  }

  /** Reads the file again, as a restarted process would. */
  reload(): T {
    if (existsSync(this.file)) this.value = JSON.parse(readFileSync(this.file, "utf8"), reviver) as T;
    return this.value;
  }

  update(fn: (v: T) => void): T {
    fn(this.value);
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.value, replacer, this.compact ? undefined : 2), { mode: 0o600 });
    renameSync(tmp, this.file);
    return this.value;
  }
}

export function replacer(_k: string, v: unknown): unknown {
  return typeof v === "bigint" ? `${v.toString()}n` : v;
}

export function reviver(_k: string, v: unknown): unknown {
  return typeof v === "string" && /^-?\d+n$/.test(v) ? BigInt(v.slice(0, -1)) : v;
}

/** JSON for HTTP responses: bigints become decimal strings. */
export function toJson(value: unknown): string {
  return JSON.stringify(value, (_k, v) => (typeof v === "bigint" ? v.toString() : v));
}
