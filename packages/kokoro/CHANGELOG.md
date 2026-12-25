## Dec 24 2026 — v0.1.3

You don't need to change anything to upgrade, and models you have already downloaded still work.

### Downloads

- You can now download a model from TypeScript with `downloadModel`, and check whether it is on disk with `modelStatus`. `downloadModel` reports progress, can be cancelled, and rejects with a `ModelDownloadError` if it fails.
- Two downloads of the same model at the same time no longer damage each other.
- After a cancelled download, the next one fetches at most 32 MB again. A download left half finished by an earlier version starts over.
- If the disk fills up during a download, the partial file is deleted.

### Speech

- A closing quotation mark or bracket now stays with its sentence, which removes a pause and a stray sound.
- Lines with no letters or digits, such as `* * *`, are skipped instead of spoken.

## Dec 4 2026 — v0.1.2

update to work with Agency version 0.52.0
