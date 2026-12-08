import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { HookAnalysis } from "./hook-cutter";

export function validSourceId(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}

const directory = () => resolve(".hook-testing-cache");
type SavedAnalysis = { duration: number; analysis: HookAnalysis };

function cachePath(id: string) {
  if (!validSourceId(id)) throw new Error("Invalid source ID.");
  return resolve(directory(), id + ".json");
}

export async function loadAnalysis(id: string): Promise<SavedAnalysis | null> {
  try {
    return JSON.parse(await readFile(cachePath(id), "utf8")) as SavedAnalysis;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

export async function saveAnalysis(id: string, data: SavedAnalysis) {
  const file = cachePath(id);
  const temp = file + "." + randomUUID() + ".tmp";
  await mkdir(directory(), { recursive: true, mode: 0o700 });
  try {
    await writeFile(temp, JSON.stringify(data), { flag: "wx", mode: 0o600 });
    await rename(temp, file);
  } finally {
    await rm(temp, { force: true });
  }
}
