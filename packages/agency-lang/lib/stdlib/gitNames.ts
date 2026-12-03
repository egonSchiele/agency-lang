// Name checks for the git commands safeBash describes with a payload that
// names a branch or a remote (`git worktree add -b`, `git push`, `git
// fetch`, `gh pr create --head`). A rule that matches on the name must see
// what git acts on, so only a plain spelling has a rule: no refspec, no
// revision syntax, no URL or path.

/** Characters that make a word a revision expression or a glob, not a
 *  branch name. */
const NOT_IN_BRANCH = /[~^?*[\\\s]/;

/** A remote's name as `git remote add` makes one. A URL or a path has a
 *  `/` or `:`, and `.` (the local repository) starts with a dot. */
const REMOTE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** "" when `name` is a plain branch name, else why it has no rule. */
export function _plainBranchNameProblem(name: string): string {
  const plain =
    name !== "" &&
    name !== "HEAD" &&
    !name.startsWith("-") &&
    !name.startsWith("+") &&
    !name.startsWith("refs/") &&
    !name.includes(":") &&
    !name.includes("..") &&
    !NOT_IN_BRANCH.test(name) &&
    !name.endsWith("/") &&
    !name.endsWith(".lock");
  return plain ? "" : `\`${name}\` is not a plain branch name`;
}

/** "" when `name` is a plain remote name, else why it has no rule. */
export function _plainRemoteNameProblem(name: string): string {
  return REMOTE_NAME.test(name) ? "" : `\`${name}\` is not a plain remote name`;
}
