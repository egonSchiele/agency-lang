// Name checks for the git commands safeBash describes with a payload that
// names a branch or a remote (`git worktree add -b`, `git push`, `git
// fetch`, `gh pr create --head`). A rule that matches on the name must see
// what git acts on, so only a plain spelling has a rule: no refspec, no
// revision syntax, no URL or path.

/** A branch name's characters, as an allowlist. safeBash writes the name
 *  back into the command it runs (a push's refspec), so it holds nothing
 *  bash would read: no `$`, quote, glob, or revision syntax (`~^`). */
const BRANCH_NAME = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;

/** A remote's name as `git remote add` makes one. A URL or a path has a
 *  `/` or `:`, and `.` (the local repository) starts with a dot. */
const REMOTE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** "" when `name` is a plain branch name, else why it has no rule. */
export function _plainBranchNameProblem(name: string): string {
  const plain =
    BRANCH_NAME.test(name) &&
    name !== "HEAD" &&
    !name.startsWith("refs/") &&
    !name.includes("..") &&
    !name.endsWith("/") &&
    !name.endsWith(".lock");
  return plain ? "" : `\`${name}\` is not a plain branch name`;
}

/** "" when `name` is a plain remote name, else why it has no rule. */
export function _plainRemoteNameProblem(name: string): string {
  return REMOTE_NAME.test(name) ? "" : `\`${name}\` is not a plain remote name`;
}

/** One step of a clone URL's path: a name, never `.` or `..`, and never
 *  one that starts with `-`, which ssh would read as an option. */
const URL_STEP = "[A-Za-z0-9_][A-Za-z0-9._-]*";
/** A host name. It starts with a letter or digit, so it is never an ssh
 *  option (`-oProxyCommand=…`). */
const URL_HOST = "[A-Za-z0-9][A-Za-z0-9.-]*";

/** `https://host[:port]/owner/repo[.git]`, with at least one step. */
const HTTPS_URL = new RegExp(`^https://${URL_HOST}(:[0-9]+)?(/${URL_STEP})+/?$`);
/** `git@host:owner/repo[.git]`, the form GitHub shows for ssh. */
const SCP_URL = new RegExp(`^git@${URL_HOST}:${URL_STEP}(/${URL_STEP})*/?$`);

/**
 * "" when `url` is one `git clone` may fetch, else why it has no rule.
 * Only https and `git@host:path`: a local path or `file://` copies a
 * repository the sandbox could have written, and a transport such as
 * `ext::` runs a program.
 */
export function _cloneUrlProblem(url: string): string {
  const plain = (HTTPS_URL.test(url) || SCP_URL.test(url)) && !url.split("/").includes("..");
  return plain ? "" : `\`${url}\` is not an https or git@ URL \`git clone\` has a rule for`;
}

/** The host a clone URL `_cloneUrlProblem` passed reaches, in lower case:
 *  `github.com` for `https://GitHub.com/o/r` and for `git@github.com:o/r`.
 *  A port stays (`example.com:8443`), so a rule for a host doesn't cover
 *  another server on it. */
export function _cloneHost(url: string): string {
  const https = /^https:\/\/([^/]+)/.exec(url);
  if (https !== null) {
    return https[1].toLowerCase();
  }
  const scp = /^git@([^:]+):/.exec(url);
  return scp === null ? "" : scp[1].toLowerCase();
}

/** The folder `git clone <url>` makes when none is named: the URL's last
 *  step without `.git`, as git names it. */
export function _cloneDefaultFolder(url: string): string {
  const steps = url.replace(/\/+$/, "").split(/[/:]/);
  const last = steps[steps.length - 1] ?? "";
  return last.endsWith(".git") ? last.slice(0, -".git".length) : last;
}
