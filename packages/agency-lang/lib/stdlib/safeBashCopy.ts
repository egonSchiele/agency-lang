/** What a `cp` or `mv` in a Safe Bash line reads and where it lands, for
 *  the `std::copy` and `std::move` questions. See "cp and mv" in
 *  docs/dev/stdlib/safe-bash.md. */
import path from "#path";
import { bashGlobMayName } from "../runtime/bashGlob.js";
import { currentHost } from "../runtime/currentHost.js";
import type { Entry, FileStat, Link } from "../host/host.js";
import { isContained } from "./isContained.js";
import { resolveBashPath, type TildeMode } from "./prepareContainedPath.js";
import { _removeRefusal } from "./safeBashRemove.js";

/** The most entries the checks look through for one command. A folder with
 *  more has no rule, so planning a line stays quick. */
const MAX_ENTRIES = 5_000;

export type PathWord = { text: string; tildeMode: TildeMode };

/** One source as written, or a glob with the real folder bash expands it
 *  in. */
export type CopySource =
  ({ kind: "path" } & PathWord) | { kind: "glob"; text: string; dir: string; pattern: string };

/** What the commands before this one in the line do to the disk, by real
 *  path: the folders they make, the paths they remove or move away, and
 *  the paths they copy or move to. */
export type EarlierChanges = { made: string[]; removed: string[]; landed: string[] };

export type CopyRequest = {
  verb: "cp" | "mv";
  /** The flags as single letters. */
  flags: string[];
  sources: CopySource[];
  dest: PathWord;
  cwd: string;
  earlier: EarlierChanges;
};

/** The payload of one question. */
export type CopyPaths = { src: string; dest: string };

/** A folder things land in, or the one path the copy will have. */
type Destination = { isFolder: boolean; path: string };

/** One thing the command copies. `landing` is where it will be. */
type Item = { path: string; landing: string; kind: FileStat["kind"] | null };

type Checks = { request: CopyRequest; entriesLeft: number };

/** The question for each source, in order. Throws, saying why, for a
 *  command whose files no question could name. */
export async function _copyPaths(request: CopyRequest): Promise<CopyPaths[]> {
  const dest = await destinationOf(request);
  if (!dest.isFolder && (request.sources.length > 1 || request.sources[0].kind === "glob")) {
    throw new Error(`\`${request.verb}\` of several files needs a folder that exists`);
  }
  const checks: Checks = { request, entriesLeft: MAX_ENTRIES };
  const questions: CopyPaths[] = [];
  for (const source of request.sources) {
    if (request.verb === "mv") {
      const why = await _removeRefusal(source.text, request.cwd);
      if (why !== "") throw new Error(`\`${source.text}\` may not be moved: ${why}`);
    }
    questions.push(
      source.kind === "glob"
        ? await globQuestion(source, dest, checks)
        : await pathQuestion(source, dest, checks),
    );
  }
  return questions;
}

/** Where the command puts things. A destination that is a folder takes
 *  them by name. Any other is the new path itself. */
async function destinationOf(request: CopyRequest): Promise<Destination> {
  const { text, tildeMode } = request.dest;
  const { made, removed, landed } = request.earlier;
  const files = currentHost().files;
  const written = await resolveBashPath(text, request.cwd, tildeMode, request.verb);
  // `realDir` follows a link in the last step, as the command does when it
  // leads to a folder.
  const real = await files.realDir(written);
  // `mkdir -p a/b` makes `a` too, and so does a copy that lands in it.
  const holdsLanded = landed.some((to) => to !== real && isContained(to, real));
  if (holdsLanded || made.some((dir) => isContained(dir, real))) {
    return { isFolder: true, path: real };
  }
  // Whether that is a file or a folder is not known until it runs.
  if (landed.some((to) => isContained(real, to))) {
    throw new Error(`an earlier command puts something at \`${text}\``);
  }
  const isGone = removed.some((from) => isContained(real, from));
  if (!isGone && (await kindAt(real)) === "dir") {
    return { isFolder: true, path: real };
  }
  if (/\/\.?$/.test(text)) {
    throw new Error(`\`${text}\` ends in a \`/\` and is not a folder`);
  }
  await refuseLink(await files.realPath(written));
  return { isFolder: false, path: real };
}

async function pathQuestion(
  source: PathWord,
  dest: Destination,
  checks: Checks,
): Promise<CopyPaths> {
  const { verb, cwd } = checks.request;
  const lastStep = source.text.slice(source.text.lastIndexOf("/") + 1);
  if (lastStep === "" || lastStep === "..") {
    throw new Error(`what \`${verb}\` copies for \`${source.text}\` depends on the system`);
  }
  const files = currentHost().files;
  const written = await resolveBashPath(source.text, cwd, source.tildeMode, verb);
  // `docs/.` is what `docs` holds, put straight into the destination.
  if (lastStep === ".") {
    const folder = await files.realDir(written);
    await checkItem({ path: folder, landing: dest.path, kind: await kindAt(folder) }, checks);
    return { src: path.join(folder, "*"), dest: path.join(dest.path, "*") };
  }
  const real = await files.realPath(written);
  if (verb === "cp") {
    await refuseLink(real);
  }
  const landing = dest.isFolder ? path.join(dest.path, path.basename(real)) : dest.path;
  await checkItem({ path: real, landing, kind: await kindAt(real) }, checks);
  return { src: real, dest: landing };
}

/** One question for a glob, as `cat *.md` asks one read of `*.md`. Each
 *  file it matches now is checked. */
async function globQuestion(
  source: { dir: string; pattern: string },
  dest: Destination,
  checks: Checks,
): Promise<CopyPaths> {
  const { entries, links } = await folderEntries(source.dir, checks);
  const matching = <T extends { name: string }>(all: T[]): T[] =>
    all.filter(({ name }) => bashGlobMayName(source.pattern, name));
  const matchedLinks = matching(links);
  if (checks.request.verb === "cp" && matchedLinks.length > 0) {
    throw new Error(`\`${source.pattern}\` matches the link \`${matchedLinks[0].name}\``);
  }
  const matched = [
    ...matching(entries).map(({ name, type }) => ({ name, kind: type })),
    ...matchedLinks.map(({ name }) => ({ name, kind: null })),
  ];
  for (const { name, kind } of matched) {
    const item = { path: path.join(source.dir, name), landing: path.join(dest.path, name), kind };
    await checkItem(item, checks);
  }
  return {
    src: path.join(source.dir, source.pattern),
    dest: path.join(dest.path, source.pattern),
  };
}

/** Throws for a file or folder that would put something where the question
 *  does not say, or put a repository in place. A missing source passes: an
 *  earlier command may make it, and the step is planned again just before
 *  it runs. */
async function checkItem(item: Item, checks: Checks): Promise<void> {
  refuseGitFolder(item.path);
  refuseGitFolder(item.landing);
  await refuseLink(item.landing);
  if (item.kind === "other") {
    throw new Error(`\`${item.path}\` is not a file or a folder`);
  }
  if (item.kind === "dir" && takesFolders(checks.request)) {
    await checkFolder(item.path, item.landing, checks);
  }
}

/** The same for all a folder holds. */
async function checkFolder(folder: string, landing: string, checks: Checks): Promise<void> {
  const { entries, links } = await folderEntries(folder, checks);
  [...entries, ...links].forEach(({ name }) => refuseGitFolder(name));
  if (links.length > 0 && mayFollowCopiedLinks(checks.request)) {
    throw new Error(`\`${folder}\` holds the link \`${links[0].name}\`, which \`cp\` may follow`);
  }
  if ((await kindAt(landing)) === "dir") {
    const inLanding = (await folderEntries(landing, checks)).links;
    if (inLanding.length > 0) {
      throw new Error(`\`${landing}\` holds the link \`${inLanding[0].name}\``);
    }
  }
  for (const { name, type } of entries) {
    if (type === "dir") {
      await checkFolder(path.join(folder, name), path.join(landing, name), checks);
    }
  }
}

/** Whether the command may read or write through a link in a folder it
 *  copies. `cp -r` on macOS copies the file a link points at, where `-R`
 *  and `-a` copy the link. With several sources, `cp` on Linux writes one
 *  source's file through a link an earlier source just put there:
 *  `cp -R a/x b/x dest`, where `a/x/l` is a link and `b/x/l` is a file.
 *  `mv` replaces a link and never follows one. */
function mayFollowCopiedLinks({ verb, flags, sources }: CopyRequest): boolean {
  return verb === "cp" && (flags.includes("r") || sources.length > 1);
}

function takesFolders(request: CopyRequest): boolean {
  return request.verb === "mv" || request.flags.some((flag) => ["r", "R", "a"].includes(flag));
}

async function folderEntries(
  folder: string,
  checks: Checks,
): Promise<{ entries: Entry[]; links: Link[] }> {
  const files = currentHost().files;
  const root = await files.fixedRoot(folder);
  const entries = await files.list(root, ".");
  const links = await files.links(root, ".");
  checks.entriesLeft -= entries.length + links.length;
  if (checks.entriesLeft < 0) {
    throw new Error(`\`${folder}\` holds too much to check`);
  }
  return { entries, links };
}

/** A repository put in place brings hooks and settings that git runs. In
 *  any letter case, because macOS ignores case. */
function refuseGitFolder(target: string): void {
  if (path.basename(target).toLowerCase() === ".git") {
    throw new Error(`\`${target}\` is git's own folder`);
  }
}

/** Throws when `target`, whose folders are real already, is a link: the
 *  command would read or write the place it leads to. A name in another
 *  letter case than the disk's is refused too. */
async function refuseLink(target: string): Promise<void> {
  const leadsTo = await currentHost().files.realDir(target);
  if (leadsTo !== target) {
    throw new Error(`\`${target}\` leads to \`${leadsTo}\``);
  }
}

/** What is at a real path, or null when nothing is, or a link. */
async function kindAt(real: string): Promise<FileStat["kind"] | null> {
  const files = currentHost().files;
  const { root, target } = await files.wholePath(real);
  return (await files.stat(root, target))?.kind ?? null;
}
