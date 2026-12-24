import { isGgufDownloadUri } from "./ggufModelDir.js";
import { downloadedGgufFile } from "./ggufModelFiles.js";
import {
  _catalogKind,
  _modelsCacheDir,
  _resolveModel,
  configuredControlnetsDir,
} from "./localModels.js";
import { isServedUri } from "./modelBackend.js";

/** What `_downloadModel` (localModels.ts) would download and where to, for the question asked
 *  first. Null when it would only hand back a file or folder that is already
 *  here. An MLX or diffusers model is checked against the hub every time,
 *  and a newer copy is downloaded, so a URI of one is never null. */
export function _modelToDownload(
  value: string,
  cacheDir: string = "",
): { model: string; dir: string } | null {
  const { target } = _resolveModel(value);
  const dir = _modelsCacheDir(cacheDir);
  if (isServedUri(target)) {
    const controlnets = _catalogKind(value) === "controlnet" ? configuredControlnetsDir() : null;
    return { model: target, dir: controlnets ?? dir };
  }
  if (!isGgufDownloadUri(target) || downloadedGgufFile(dir, target) !== null) {
    return null;
  }
  return { model: target, dir };
}
