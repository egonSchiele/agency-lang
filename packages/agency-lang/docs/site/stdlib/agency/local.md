---
name: "local"
description: "Download local models, manage aliases, and prepare GGUF or MLX inference."
---

# local

Manage and run local models. A GGUF model downloads by curated short name
  or Hugging Face URI and runs inside the Agency process through
  smoltalk-llama-cpp. MLX models run in a separate server. Start that server
  with `agency local serve`, or start `mlx_lm.server` yourself.

  Names and downloads also support `diffusers:` image-model targets. The
  chat registration helpers are intended for GGUF and MLX models.

  Downloading a model raises `std::downloadModel`. A GGUF model that is
  already on this computer raises nothing. Deleting one raises `std::remove`,
  and a change to an alias raises `std::write` for the `agency.json` it edits.

  ```ts
  import { registerLocalModel } from "std::agency/local"

  node main() {
    // download if needed, register the provider, and get the local path
    const model = registerLocalModel("smollm2-135m")
    print(model)
  }
  ```

## Types

### DownloadedModel

A downloaded model. GGUF entries use the filename as `name`; served
    models use a repository ID and directory path. Check `complete` before
    trying to serve a model whose download may have been interrupted.

```ts
/** A downloaded model. GGUF entries use the filename as `name`; served
    models use a repository ID and directory path. Check `complete` before
    trying to serve a model whose download may have been interrupted. */
export type DownloadedModel = {
  name: string;
  path: string;
  sizeBytes: number;
  backend: string;
  complete: boolean;
  kind?: string
}
```

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/agency/local.agency#L82))

### ModelName

A usable short name, its backend and target, and available catalog metadata.

```ts
/** A usable short name, its backend and target, and available catalog metadata. */
export type ModelName = {
  name: string;
  backend: string;
  target: string;
  source: string;
  params?: string;
  sizeBytes?: number;
  kind?: string;
  tags?: string[];
  description?: string;
  contextWindow?: number;
  license?: string
}
```

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/agency/local.agency#L92))

### SkippedAlias

A remote catalog entry skipped because a user-owned alias keeps the same name.

```ts
/** A remote catalog entry skipped because a user-owned alias keeps the same name. */
export type SkippedAlias = {
  name: string;
  keptUri: string;
  remoteUri: string
}
```

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/agency/local.agency#L299))

### RefreshResult

Catalog refresh changes, including skipped aliases and the total catalog size.

```ts
/** Catalog refresh changes, including skipped aliases and the total catalog size. */
export type RefreshResult = {
  url: string;
  file: string;
  added: string[];
  updated: string[];
  unchanged: string[];
  removed: string[];
  skipped: SkippedAlias[];
  modelCount: number
}
```

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/agency/local.agency#L306))

## Effects

### std::downloadModel

```ts
@always(model)
@alwaysUnder(dir)
effect std::downloadModel {
  model: string;
  dir: string
}
```

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/agency/local.agency#L54))

### std::remove

```ts
@alwaysUnder(target)
effect std::remove {
  target: string
}
```

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/agency/local.agency#L60))

### std::write

```ts
@alwaysUnder(dir)
effect std::write {
  dir: string;
  filename: string
}
```

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/agency/local.agency#L65))

### std::http::fetch

```ts
@always(method, baseUrl)
effect std::http::fetch {
  baseUrl: string;
  path: string;
  method: string;
  scheme: string;
  network: string
}
```

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/agency/local.agency#L71))

## Functions

### localModelsSupported

```ts
localModelsSupported(): bool
```

Check whether the smoltalk-llama-cpp provider package can be found.

Checks local and global package locations. This is a GGUF-provider check;
  it does not probe MLX or image-model servers.

**Returns:** `bool`

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/agency/local.agency#L110))

### resolveModelName

```ts
resolveModelName(value: string): string
```

Resolve a local-model short name or alias to its URI or filesystem target.

**Parameters:**

| Name | Type | Default | Description |
|---|---|---|---|
| value | `string` |  | A catalog name, alias, model URI, GGUF path, or model directory. |

**Returns:** `string`

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/agency/local.agency#L117))

### downloadModel

```ts
downloadModel(
  value: string,
  cacheDir: string = "",
): string raises <std::downloadModel>
```

Download a local model or find its existing cached copy.

Reuses cached files and resumes interrupted served-model downloads.
  Returns the local GGUF file path or served-model directory. The default
  cache comes from `AGENCY_MODELS_DIR`, then `client.modelsDir`, then
  `~/.agency-agent/models`.

**Parameters:**

| Name | Type | Default | Description |
|---|---|---|---|
| value | `string` |  | A catalog name, alias, model URI, GGUF path, or model directory. |
| cacheDir | `string` | "" | The models directory, or empty to use the configured per-user cache. |

**Returns:** `string`

**Throws:** `std::downloadModel`

**Needs:** `fileRead`, `fileWrite`, `network`

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/agency/local.agency#L133))

### listDownloadedModels

```ts
listDownloadedModels(cacheDir: string = ""): DownloadedModel[]
```

List downloaded GGUF files and served-model directories.

**Parameters:**

| Name | Type | Default | Description |
|---|---|---|---|
| cacheDir | `string` | "" | The models directory, or empty to use the configured per-user cache. |

**Returns:** `DownloadedModel[]`

**Needs:** `fileRead`

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/agency/local.agency#L151))

### listModelNames

```ts
listModelNames(): ModelName[]
```

List curated model short names and configured aliases.

**Returns:** `ModelName[]`

**Needs:** `fileRead`

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/agency/local.agency#L161))

### aliasModel

```ts
aliasModel(name: string, uri: string): string raises <std::write>
```

Save a short-name alias for a model target.

Writes the alias to the selected Agency configuration and returns that
  file's path. An alias with the same name as a curated entry takes precedence.

**Parameters:**

| Name | Type | Default | Description |
|---|---|---|---|
| name | `string` |  |  |
| uri | `string` |  | A model URI, GGUF path, or model directory to associate with the alias. |

**Returns:** `string`

**Throws:** `std::write`

**Needs:** `fileRead`, `fileWrite`

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/agency/local.agency#L173))

### unaliasModel

```ts
unaliasModel(name: string): string raises <std::write>
```

Remove a configured model alias.

Removes the alias from its configuration file and returns that file's
  path. Downloaded model files remain on disk.

**Parameters:**

| Name | Type | Default |
|---|---|---|
| name | `string` |  |

**Returns:** `string`

**Throws:** `std::write`

**Needs:** `fileRead`, `fileWrite`

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/agency/local.agency#L194))

### removeModel

```ts
removeModel(name: string, cacheDir: string = ""): bool raises <std::remove>
```

Delete a downloaded model file from the models cache.

Deletes a cached file without removing its aliases. Returns false if
  the target is missing or is a directory. Use `unaliasModel` when you only
  want to remove the short name.

  If the interrupt is rejected, the call returns a failure. To use it as a
  condition, write `if (removeModel("model.gguf") == true)`.

**Parameters:**

| Name | Type | Default | Description |
|---|---|---|---|
| name | `string` |  | The model filename within the cache, rather than an alias or model directory. |
| cacheDir | `string` | "" | The models directory, or empty to use the configured per-user cache. |

**Returns:** `bool`

**Throws:** `std::remove`

**Needs:** `fileRead`, `fileWrite`

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/agency/local.agency#L216))

### localModelBackend

```ts
localModelBackend(value: string): string
```

Identify a model's backend: llama-cpp, mlx, or diffusers.

**Parameters:**

| Name | Type | Default | Description |
|---|---|---|---|
| value | `string` |  | A catalog name, alias, model URI, GGUF path, or model directory. |

**Returns:** `string`

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/agency/local.agency#L233))

### mlxServedName

```ts
mlxServedName(value: string): string
```

Resolve the model name to send to an MLX server.

For an MLX URI, returns the repository ID. For a model directory, returns
  its absolute path. Configure the server with the same model name.

**Parameters:**

| Name | Type | Default | Description |
|---|---|---|---|
| value | `string` |  | An MLX model name, alias, URI, or model directory. |

**Returns:** `string`

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/agency/local.agency#L246))

### registerLocalProvider

```ts
registerLocalProvider()
```

Register the llama-cpp provider so local models can be used for LLM calls.

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/agency/local.agency#L255))

### registerLocalModel

```ts
registerLocalModel(
  value: string,
  cacheDir: string = "",
): string raises <std::downloadModel>
```

Prepare a GGUF model for local inference, or resolve an MLX server model name.

For GGUF, registers llama-cpp and downloads the model if needed, then
  returns its local path. For MLX, returns the server model name without
  downloading or starting a server. Start the server before calling the
  model through the mlx provider.

**Parameters:**

| Name | Type | Default | Description |
|---|---|---|---|
| value | `string` |  | A GGUF or MLX catalog name, alias, URI, file path, or model directory. |
| cacheDir | `string` | "" | The GGUF download directory, or empty to use the configured per-user cache. |

**Returns:** `string`

**Throws:** `std::downloadModel`

**Needs:** `fileRead`, `fileWrite`, `network`

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/agency/local.agency#L269))

### printLocalCatalog

```ts
printLocalCatalog()
```

Print curated model names and aliases as an aligned terminal table.

Displays the same catalog as `agency local alias list`.

**Needs:** `fileRead`, `terminal`

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/agency/local.agency#L291))

### mlxServerModels

```ts
mlxServerModels(baseUrl: string = ""): string[] | null raises <std::http::fetch>
```

List the model IDs an MLX server reports, or null when the probe fails.

Use this to check the server before selecting a model. A `baseUrl` raises
  `std::http::fetch`, and a request that is not approved also gives null.
  Null also covers
  an unsuccessful or unreadable response, so it does not prove the server
  process is absent. URL precedence is the explicit argument,
  `client.baseUrl.mlx`, `MLX_BASE_URL`, then `http://127.0.0.1:8080/v1`.

**Parameters:**

| Name | Type | Default | Description |
|---|---|---|---|
| baseUrl | `string` | "" | The server's OpenAI-compatible base URL, or empty for the configured mlx endpoint. |

**Returns:** `string[] | null`

**Throws:** `std::http::fetch`

**Needs:** `network`

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/agency/local.agency#L343))

### mlxServerRunning

```ts
mlxServerRunning(baseUrl: string = ""): boolean raises <std::http::fetch>
```

Check whether the configured MLX endpoint answers the model-list probe.

**Parameters:**

| Name | Type | Default | Description |
|---|---|---|---|
| baseUrl | `string` | "" | The server's OpenAI-compatible base URL, or empty for the configured mlx endpoint. |

**Returns:** `boolean`

**Throws:** `std::http::fetch`

**Needs:** `network`

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/agency/local.agency#L357))

### refreshCatalog

```ts
refreshCatalog(
  url: string = "",
): RefreshResult raises <std::write, std::http::fetch>
```

Refresh remote-managed model aliases from the model catalog, preserving user-owned aliases.

Performs the same refresh as `agency local refresh`. It updates aliases
  marked `source: "remote"`, adds new catalog entries, and removes entries
  the remote catalog dropped. User-owned aliases win name collisions.
  A fetch, parse, or validation failure throws and leaves the configuration
  untouched.

**Parameters:**

| Name | Type | Default | Description |
|---|---|---|---|
| url | `string` | "" | Leave empty to use AGENCY_MODEL_CATALOG_URL, then client.modelCatalogUrl, then the built-in catalog URL. |

**Returns:** [RefreshResult](#refreshresult)

**Throws:** `std::http::fetch`, `std::write`

**Needs:** `fileRead`, `fileWrite`, `network`

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/agency/local.agency#L374))
