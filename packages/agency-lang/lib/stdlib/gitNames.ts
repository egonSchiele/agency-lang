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
