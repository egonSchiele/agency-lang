// Text handling for safeBash's `gh` rule. Each function throws an Error that
// says what is wrong, and the Agency side turns the throw into the plan's
// broad reason, so a refused line tells the model why.
import { _ghCheckNumber, GITHUB_DEFAULT_PER_PAGE, GITHUB_MAX_PER_PAGE } from "./github/args.js";
import { checkRepoCoord, type RepoCoord } from "./github/repo.js";
import { currentHost } from "../runtime/currentHost.js";

export type GhTarget = { number: number; owner: string; repo: string };

const DIGITS = /^[0-9]+$/;
const TARGET_URL = /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/(pull|issues)\/([0-9]+)$/;
const REPO_FLAG = /^(?:github\.com\/)?([^/]+)\/([^/]+)$/;

/** `1451`, or `https://github.com/OWNER/REPO/pull/1451` (also `/issues/`).
 *  An Actions run (`run`) is a number only. owner and repo are "" for a
 *  bare number. */
export function _ghParseTarget(text: string, kind: "pull" | "issues" | "run"): GhTarget {
  if (DIGITS.test(text)) {
    const number = exactNumber(text);
    _ghCheckNumber(number);
    return { number, owner: "", repo: "" };
  }
  if (kind === "run") {
    throw new Error(`Expected an Actions run number, got "${text}".`);
  }
  const url = TARGET_URL.exec(text);
  if (url === null) {
    throw new Error(
      `Expected a number or a https://github.com/OWNER/REPO/${kind}/N URL, got "${text}".`,
    );
  }
  if (url[3] !== kind) {
    throw new Error(`Expected a /${kind}/ URL, got "${text}".`);
  }
  const number = Number(url[4]);
  _ghCheckNumber(number);
  const coord = checkRepoCoord({ owner: url[1], repo: url[2] });
  return { number, owner: coord.owner, repo: coord.repo };
}

export type GhApiEndpoint =
  | "prGet"
  | "prFiles"
  | "prReviewList"
  | "prReviewCommentList"
  | "issueGet"
  | "issueCommentList"
  | "runGet"
  | "runJobs"
  | "checkRunAnnotations";

export type GhApiRead = {
  endpoint: GhApiEndpoint;
  /** "" for both when the path used {owner} and {repo}. */
  owner: string;
  repo: string;
  /** The pull request, issue, Actions run, or check run the path names. */
  number: number;
  /** GITHUB_DEFAULT_PER_PAGE and 1 when the query string does not give
   *  them. With --paginate, 0 and 1: every page. */
  perPage: number;
  page: number;
};

/** What a path names after `repos/OWNER/REPO/`, before the number. */
type ApiKind = "pulls" | "issues" | "actions/runs" | "check-runs";

/** A path after `repos/OWNER/REPO/`: its kind, the part after the number,
 *  and whether it is a list that takes paging. */
type ApiRoute = { kind: ApiKind; tail: string; endpoint: GhApiEndpoint; paged: boolean };

// The `gh api` reads with a rule. _ghParseApiPath finds a route here and
// _ghApiPath writes a path from it, so the two cannot disagree. A new
// route also needs its endpoint in GhApiRead and an arm in ghApiEffects
// (stdlib/safeBash.agency); safeBashGh.test.ts pins GH_API_ENDPOINTS.
const API_ROUTES: ApiRoute[] = [
  { kind: "pulls", tail: "", endpoint: "prGet", paged: false },
  { kind: "pulls", tail: "/files", endpoint: "prFiles", paged: true },
  { kind: "pulls", tail: "/reviews", endpoint: "prReviewList", paged: true },
  { kind: "pulls", tail: "/comments", endpoint: "prReviewCommentList", paged: true },
  { kind: "issues", tail: "", endpoint: "issueGet", paged: false },
  { kind: "issues", tail: "/comments", endpoint: "issueCommentList", paged: true },
  { kind: "actions/runs", tail: "", endpoint: "runGet", paged: false },
  { kind: "actions/runs", tail: "/jobs", endpoint: "runJobs", paged: true },
  { kind: "check-runs", tail: "/annotations", endpoint: "checkRunAnnotations", paged: true },
];

export const GH_API_ENDPOINTS: GhApiEndpoint[] = API_ROUTES.map((route) => route.endpoint);

/** Every route, as `pulls/N/files`, for the message when a path matches none. */
const ROUTE_LIST = API_ROUTES.map((route) => `${route.kind}/N${route.tail}`).join(", ");

const API_PATH =
  /^\/?repos\/([^/]+)\/([^/]+)\/(pulls|issues|actions\/runs|check-runs)\/([^/]+)(\/[^/]+)?$/;
const PAGING_KEYS = ["per_page", "page"];

function routeFor(endpoint: GhApiEndpoint): ApiRoute {
  return API_ROUTES.find((route) => route.endpoint === endpoint)!;
}

/** `{owner}` and `{repo}` together, which gh fills from its own idea of the
 *  repository, become "" for safeBash to fill. One placeholder beside a
 *  name has no rule. */
function apiRepo(owner: string, repo: string): RepoCoord {
  if (owner === "{owner}" && repo === "{repo}") {
    return { owner: "", repo: "" };
  }
  if (owner === "{owner}" || repo === "{repo}") {
    throw new Error("A gh api path uses {owner} and {repo} together, or names both.");
  }
  return checkRepoCoord({ owner, repo });
}

/** The number the digits name, or 0 past Number.MAX_SAFE_INTEGER, where
 *  `9999999999999999999999` reads as 1e+22. */
function exactNumber(text: string): number {
  const value = DIGITS.test(text) ? Number(text) : 0;
  return Number.isSafeInteger(value) ? value : 0;
}

/** A paging value: digits, at least 1, and at most `most` when one is given. */
function pagingValue(key: string, text: string, most: number | null): number {
  const value = exactNumber(text);
  if (value < 1 || (most !== null && value > most)) {
    const range = most === null ? "a number of 1 or more" : `a number from 1 to ${most}`;
    throw new Error(`gh api's ${key} takes ${range}, got "${text}".`);
  }
  return value;
}

/** One of the read paths, with its paging. With `paginate` (gh api's
 *  --paginate), the path must be a list and give no query string, and the
 *  read is every page: perPage 0. */
export function _ghParseApiPath(text: string, paginate: boolean = false): GhApiRead {
  const [path, query, extra] = text.split("?");
  if (extra !== undefined) {
    throw new Error(`A gh api path has one query string, got "${text}".`);
  }
  const match = API_PATH.exec(path);
  const route =
    match === null
      ? undefined
      : API_ROUTES.find((each) => each.kind === match[3] && each.tail === (match[5] ?? ""));
  if (match === null || route === undefined) {
    throw new Error(
      `gh api has a rule for these paths after repos/OWNER/REPO/: ${ROUTE_LIST}. Got "${path}".`,
    );
  }
  if (!DIGITS.test(match[4])) {
    throw new Error(`"${match[4]}" is not a number.`);
  }
  const number = exactNumber(match[4]);
  _ghCheckNumber(number);
  const coord = apiRepo(match[1], match[2]);
  if (paginate) {
    checkPaginated(route, path, query);
    return {
      endpoint: route.endpoint,
      owner: coord.owner,
      repo: coord.repo,
      number,
      perPage: EVERY_PAGE,
      page: 1,
    };
  }
  const params = new URLSearchParams(query ?? "");
  const keys = Array.from(params.keys());
  if (keys.length > 0 && !route.paged) {
    throw new Error(`gh api's ${path} reads one item, and takes no query string.`);
  }
  for (const key of keys) {
    if (!PAGING_KEYS.includes(key)) {
      throw new Error(`gh api takes per_page and page in a query string, got "${key}".`);
    }
    if (params.getAll(key).length > 1) {
      throw new Error(`gh api takes ${key} only once.`);
    }
  }
  const perPage = params.has("per_page")
    ? pagingValue("per_page", params.get("per_page")!, GITHUB_MAX_PER_PAGE)
    : GITHUB_DEFAULT_PER_PAGE;
  const page = params.has("page") ? pagingValue("page", params.get("page")!, null) : 1;
  return { endpoint: route.endpoint, owner: coord.owner, repo: coord.repo, number, perPage, page };
}

/** perPage 0: every page, as the payloads of a `gh pr view` say. */
const EVERY_PAGE = 0;

/* --paginate follows each page's link to the next, so every page of the
 * list is read. That is bounded: each list belongs to one pull request,
 * issue, run, or check run. A query string would only change where it
 * starts and how big each page is, so it has no rule. */
function checkPaginated(route: ApiRoute, path: string, query: string | undefined): void {
  if (!route.paged) {
    throw new Error(`gh api's --paginate reads every page of a list, and ${path} reads one item.`);
  }
  if (query !== undefined) {
    throw new Error("With --paginate, a gh api path takes no query string.");
  }
}

/** The path safeBash runs for a read, with the names written out and, for a
 *  list, both paging values. A read of every page (--paginate) has none. */
export function _ghApiPath(read: GhApiRead, owner: string, repo: string): string {
  const route = routeFor(read.endpoint);
  const path = `repos/${owner}/${repo}/${route.kind}/${read.number}${route.tail}`;
  if (!route.paged || read.perPage === EVERY_PAGE) {
    return path;
  }
  return `${path}?per_page=${read.perPage}&page=${read.page}`;
}

/** The most bytes one character takes in UTF-8. */
const MAX_UTF8_BYTES = 4;

/** The start of a body file's text, and whether the file holds more. */
export type GhBodyPreview = { text: string; more: boolean };

/** The first `characters` characters of a gh post's body file, for its
 *  question. It reads one chunk of the file at most (64 KiB on Node), and
 *  keeps only the bytes those characters can take, so a large file is not
 *  read whole. null for a file that is not text: one with a NUL byte, or
 *  bytes that are not UTF-8. Throws when the file can't be read. */
export async function _ghBodyPreview(
  dir: string,
  filename: string,
  characters: number,
): Promise<GhBodyPreview | null> {
  const files = currentHost().files;
  const root = await files.fixedRoot(dir);
  const wanted = characters * MAX_UTF8_BYTES;
  const kept: Uint8Array[] = [];
  let keptSize = 0;
  let readSize = 0;
  for await (const chunk of files.readChunks(root, filename)) {
    readSize += chunk.length;
    const piece = chunk.subarray(0, wanted - keptSize);
    kept.push(piece);
    keptSize += piece.length;
    if (keptSize >= wanted) {
      break;
    }
  }
  const decoded = decodeText(concatBytes(kept, keptSize));
  if (decoded === null) {
    return null;
  }
  const shown = Array.from(decoded);
  return {
    text: shown.slice(0, characters).join(""),
    more: shown.length > characters || readSize > keptSize,
  };
}

function concatBytes(pieces: Uint8Array[], size: number): Uint8Array {
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const piece of pieces) {
    bytes.set(piece, offset);
    offset += piece.length;
  }
  return bytes;
}

/** The bytes as UTF-8 text, or null when they are not text. A character
 *  cut off at the end of the bytes kept is left out, not refused. */
function decodeText(bytes: Uint8Array): string | null {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes, { stream: true });
  } catch (error) {
    if (error instanceof TypeError) {
      return null;
    }
    throw error;
  }
  return text.includes("\u0000") ? null : text;
}

/** `OWNER/REPO` or `github.com/OWNER/REPO`, the value of `--repo` or `-R`. */
export function _ghParseRepoFlag(text: string): RepoCoord {
  const match = REPO_FLAG.exec(text);
  if (match === null) {
    throw new Error(`--repo takes OWNER/REPO or github.com/OWNER/REPO, got "${text}".`);
  }
  return checkRepoCoord({ owner: match[1], repo: match[2] });
}

/** The qualifiers `gh search issues` puts in its query, by name. An empty
 *  list leaves the qualifier out. */
export type GhSearchQualifiers = Record<string, string[]>;

// The qualifiers gh joins with OR: several `--match` fields, and several
// `--repo` values (safeBash passes one).
const OR_QUALIFIERS = ["in", "repo"];

// gh quotes a word or value that holds one of these.
const NEEDS_QUOTES = /[ "\t\r\n]/;

// Parentheses would close the group gh wraps the words in, so
// `a) OR (b` could put an OR outside the repository filter. The other
// characters are quoted differently by gh (Go's %q) than by plain double
// quotes: a quote, a backslash, a control or format character, and any
// space character but a plain space.
const REFUSED = /[()"\\]|\p{C}|(?! )\p{Z}/u;

function quote(text: string): string {
  return NEEDS_QUOTES.test(text) ? `"${text}"` : text;
}

function checkSearchText(text: string): void {
  if (text === "") {
    throw new Error("A gh search word or filter value is empty.");
  }
  if (REFUSED.test(text)) {
    throw new Error(
      `"${text}" holds a parenthesis, a quote, a backslash, or a special space or control character.`,
    );
  }
}

/** `key:value`, quoting only the value, as gh does for a word with a colon. */
function keyword(text: string): string {
  const colon = text.indexOf(":");
  if (colon < 0) {
    return quote(text);
  }
  return `${text.slice(0, colon)}:${quote(text.slice(colon + 1))}`;
}

/** Go sorts strings by their UTF-8 bytes, which is Unicode code point
 *  order. JavaScript's default sort compares UTF-16 units, which puts an
 *  emoji before `Ａ` (U+FF21) where Go puts it after. */
function compareCodePoints(a: string, b: string): number {
  const left = Array.from(a);
  const right = Array.from(b);
  for (let index = 0; index < Math.min(left.length, right.length); index++) {
    const difference = left[index].codePointAt(0)! - right[index].codePointAt(0)!;
    if (difference !== 0) {
      return difference;
    }
  }
  return left.length - right.length;
}

function qualifierTerms(name: string, values: string[]): string[] {
  const terms = values.map((value) => `${name}:${quote(value)}`).sort(compareCodePoints);
  if (OR_QUALIFIERS.includes(name) && terms.length > 1) {
    return [`(${terms.join(" OR ")})`];
  }
  return terms;
}

/** The query `gh search issues` sends to github.com, as gh 2.88.1 builds it
 *  (`AdvancedIssueSearchString` in pkg/search/query.go): the words in
 *  parentheses, then the qualifiers sorted by name. Throws on a word or
 *  value this function cannot write the way gh does. */
export function _ghSearchQuery(words: string[], qualifiers: GhSearchQualifiers): string {
  const names = Object.keys(qualifiers)
    .filter((name) => qualifiers[name].length > 0)
    .sort();
  for (const text of [...words, ...names.flatMap((name) => qualifiers[name])]) {
    checkSearchText(text);
  }
  const terms = names.flatMap((name) => qualifierTerms(name, qualifiers[name])).join(" ");
  const text = words.map(keyword).join(" ");
  if (text === "" || terms === "") {
    return text + terms;
  }
  return `( ${text} ) ${terms}`;
}
