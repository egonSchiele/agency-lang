import * as fs from "node:fs";
import * as path from "node:path";
import { vadFile, whisperFile, type ModelFile } from "../src/modelManager.js";
import type { ModelName } from "../src/types.js";

/** Writes a file of zeros at its pinned size, which the file system stores
 *  without using the disk space. This is all that version 0.0.5 leaves on
 *  disk: two files, and no record of a download. */
export function plantFile(file: ModelFile, sizeBytes: number = file.entry.sizeBytes): void {
  fs.mkdirSync(path.dirname(file.path), { recursive: true });
  fs.writeFileSync(file.path, "");
  fs.truncateSync(file.path, sizeBytes);
}

export function plantModel(model: ModelName, modelsDir: string): void {
  plantFile(whisperFile(model, modelsDir));
  plantFile(vadFile(modelsDir));
}
