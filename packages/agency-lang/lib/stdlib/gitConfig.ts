// What the git tools do about the settings in a repository's own config
// that name a program for git to run. PROGRAM_SETTINGS below is the whole
// policy: one row per setting. Everything here is pure; `readGitConfig` in
// git.ts runs git to get the entries.

/** One entry of `git config --show-scope --list`. `key` is spelled as git
 *  prints it: lower case, except the name in the middle (`filter.<name>.clean`). */
export type GitConfigEntry = { scope: string; key: string; value: string };

/** The scopes a person writes themselves, and the one Apple's git gives the
 *  config built into it (`unknown`), which sets `credential.helper` to the
 *  macOS keychain. Every other scope counts as the repository's. */
const USER_SCOPES: string[] = ["system", "global", "unknown"];

/** Parse `git config --show-scope --null --list`: a scope, a NUL, then the
 *  key and its value split by a newline, and a NUL. A key written with no
 *  value has no newline. */
export function parseGitConfig(output: string): GitConfigEntry[] {
  const fields = output.split("\0");
  const entries: GitConfigEntry[] = [];
  for (let index = 0; index + 1 < fields.length; index += 2) {
    const setting = fields[index + 1];
    const newline = setting.indexOf("\n");
    const keyEnd = newline === -1 ? setting.length : newline;
    entries.push({
      scope: fields[index],
      key: setting.slice(0, keyEnd),
      value: setting.slice(keyEnd + 1),
    });
  }
  return entries;
}

/** The value git would use for a setting with one value: the last one. */
export function lastConfigValue(entries: GitConfigEntry[], key: string): string {
  return entries.filter((entry) => entry.key === key).at(-1)?.value ?? "";
}

/** Pass the user's own value with `-c`, or `fallback` when they have none. */
type UseUserValue = {
  action: "useUserValue";
  key: RegExp;
  writeAs: string;
  fallback: string;
  /** Set when GIT_HARDENING_FLAGS already replaces the setting, so the
   *  user's value must be passed even when the repository sets nothing. */
  always?: boolean;
};

/** Clear a setting that is a list, then pass each of the user's entries. */
type UseUserList = { action: "useUserList"; key: RegExp; writeAs: string };

/** One `-c key=value`. */
type ConfigFlag = { key: string; value: string };

/** Pass a setting that keeps git from running the program: the same one
 *  with an empty value, or another one where the repository's value still
 *  counts beside a `-c` value. */
type TurnOff = { action: "turnOff"; key: RegExp; flagFor: (key: string) => ConfigFlag };

/** Don't run the command. `except` lists the commands that still run, and
 *  `only` lists the ones that don't. */
type Refuse = {
  action: "refuse";
  key: RegExp;
  except?: string[];
  only?: string[];
  /** Refuse even when the user's own config has the same entry. */
  evenIfUsers?: boolean;
  problem: (keys: string) => string;
};

type ProgramSetting = UseUserValue | UseUserList | TurnOff | Refuse;

/** Commands that never read or write a file in the work tree, so git runs no
 *  filter for them. */
const NO_WORK_TREE_FILES: string[] = [
  "rev-parse",
  "for-each-ref",
  "remote",
  "branch",
  "log",
  "show",
  "stash list",
  "ls-remote",
  "fetch",
  "push",
];

/** Commands that never merge file contents, so git runs no merge driver for
 *  them. `checkout -m` and `switch -m` do merge, and the git tools don't
 *  pass `-m`. */
const NO_MERGE: string[] = [
  ...NO_WORK_TREE_FILES,
  "status",
  "diff",
  "blame",
  "add",
  "commit",
  "restore",
  "checkout",
  "switch",
  "stash push",
  "worktree add",
];

const REMOTE_SIDE_PROGRAM = /^remote\..*\.(uploadpack|receivepack)$/;

const notInUserConfig = (keys: string) =>
  `this repository's config sets ${keys}, which names a program your own git config doesn't have. ` +
  "If you trust it, add the same settings to your ~/.gitconfig (for git-lfs, run `git lfs install`)";

/** Every setting that makes git run a program and that GIT_HARDENING_FLAGS
 *  can't switch off for everyone. A row applies when the repository's config
 *  has a value that the user's own config doesn't have for the same key. */
const PROGRAM_SETTINGS: ProgramSetting[] = [
  {
    key: /^core\.sshcommand$/,
    action: "useUserValue",
    writeAs: "core.sshCommand",
    fallback: "ssh",
    always: true,
  },
  // gpg.program and gpg.openpgp.program are two names for one setting.
  {
    key: /^gpg\.(openpgp\.)?program$/,
    action: "useUserValue",
    writeAs: "gpg.program",
    fallback: "gpg",
  },
  {
    key: /^gpg\.ssh\.program$/,
    action: "useUserValue",
    writeAs: "gpg.ssh.program",
    fallback: "ssh-keygen",
  },
  {
    key: /^gpg\.x509\.program$/,
    action: "useUserValue",
    writeAs: "gpg.x509.program",
    fallback: "gpgsm",
  },
  {
    key: /^gpg\.ssh\.defaultkeycommand$/,
    action: "useUserValue",
    writeAs: "gpg.ssh.defaultKeyCommand",
    fallback: "",
  },
  { key: /^core\.askpass$/, action: "useUserValue", writeAs: "core.askPass", fallback: "" },
  {
    key: /^core\.alternaterefscommand$/,
    action: "useUserValue",
    writeAs: "core.alternateRefsCommand",
    fallback: "true",
  },
  { key: /^credential\.(.*\.)?helper$/, action: "useUserList", writeAs: "credential.helper" },
  {
    key: /^hook\..*\.command$/,
    action: "turnOff",
    flagFor: (key) => ({ key: key.replace(/\.command$/, ".enabled"), value: "false" }),
  },
  // Git uses the first core.gitProxy it reads, so a `-c` value comes too
  // late. Only a git:// remote uses it.
  {
    key: /^core\.gitproxy$/,
    action: "turnOff",
    flagFor: () => ({ key: "protocol.git.allow", value: "never" }),
  },
  // Git runs every gc.recentObjectsHook. The git tools only start a gc
  // through the automatic maintenance after a commit or a fetch. Every git
  // with this hook (2.42 and later) knows maintenance.auto (2.30).
  {
    key: /^gc\.recentobjectshook$/,
    action: "turnOff",
    flagFor: () => ({ key: "maintenance.auto", value: "false" }),
  },
  // Git starts a remote helper as `git remote-<name>` and a credential helper
  // as `git credential-<name>`. When no program has that name, it runs an
  // alias of that name. These tools only run git's built-in commands, which
  // an alias can't replace, so an empty alias takes nothing from them.
  {
    key: /^alias\./,
    action: "turnOff",
    flagFor: (key) => ({ key, value: "" }),
  },
  // Git uses the first uploadpack and receivepack it reads, so a `-c` value
  // comes too late. It hands the text to the shell on an ssh remote's host.
  // No other remote runs it: a local path is already off, and an http or
  // git:// server runs only its own services. A fetch or push is refused
  // with the reason. Any other command can fetch too, when an object is
  // missing from a partial clone, so ssh is off for all of them.
  {
    key: REMOTE_SIDE_PROGRAM,
    action: "refuse",
    only: ["fetch", "push", "ls-remote"],
    problem: notInUserConfig,
  },
  {
    key: REMOTE_SIDE_PROGRAM,
    action: "turnOff",
    flagFor: () => ({ key: "protocol.ssh.allow", value: "never" }),
  },
  {
    key: /^filter\..*\.(clean|smudge|process)$/,
    action: "refuse",
    except: NO_WORK_TREE_FILES,
    problem: notInUserConfig,
  },
  {
    key: /^merge\..*\.driver$/,
    action: "refuse",
    except: NO_MERGE,
    problem: notInUserConfig,
  },
  // Git lists the include but not what it would add in the new folder.
  {
    key: /^includeif\./,
    action: "refuse",
    only: ["worktree add"],
    evenIfUsers: true,
    problem: (keys) =>
      `this repository's config has a conditional include (${keys}), which can add settings that apply only in the new folder`,
  },
];

const isUsers = (entry: GitConfigEntry) => USER_SCOPES.includes(entry.scope);

/** The entries git reads when it runs `command` in the folder they were
 *  listed in. A clone doesn't read the config of the repository it runs in,
 *  so only the user's own entries count for it. */
export function entriesReadBy(entries: GitConfigEntry[], command: string): GitConfigEntry[] {
  return command === "clone" ? entries.filter(isUsers) : entries;
}

/** The repository's entries for `key` that name a program the user's own
 *  config doesn't. An empty value runs nothing. */
function repoOnlyEntries(entries: GitConfigEntry[], key: RegExp): GitConfigEntry[] {
  const users = entries.filter(isUsers);
  return entries.filter(
    (entry) =>
      !isUsers(entry) &&
      key.test(entry.key) &&
      entry.value !== "" &&
      !users.some((own) => own.key === entry.key && own.value === entry.value),
  );
}

function flagsForRow(row: ProgramSetting, entries: GitConfigEntry[]): ConfigFlag[] {
  if (row.action === "refuse") {
    return [];
  }
  const repoOnly = repoOnlyEntries(entries, row.key);
  if (row.action === "turnOff") {
    return repoOnly.map((entry) => row.flagFor(entry.key));
  }
  const users = entries.filter((entry) => isUsers(entry) && row.key.test(entry.key));
  if (row.action === "useUserList") {
    // An empty value clears the list. The user's own empty entries are kept,
    // since they clear the ones before them (`gh auth setup-git` writes one).
    return repoOnly.length === 0 ? [] : [{ key: row.writeAs, value: "" }, ...users];
  }
  if (repoOnly.length === 0 && !(row.always && users.length > 0)) {
    return [];
  }
  return [{ key: row.writeAs, value: users.at(-1)?.value || row.fallback }];
}

/** Git reads `-c a=b.c=d` as the key `a`, so a key with a `=` in it can't be
 *  passed. */
function configFlag({ key, value }: ConfigFlag): string[] {
  if (key.includes("=")) {
    throw new Error(`git: can't override ${key}, because its name contains "="`);
  }
  return ["-c", `${key}=${value}`];
}

/** The `-c` flags that keep a repository's config from choosing a program,
 *  while the user's own programs still run. They go after
 *  GIT_HARDENING_FLAGS, since git uses the last value it reads. Throws when
 *  a setting can't be overridden. */
export function configFlagsFor(entries: GitConfigEntry[]): string[] {
  return PROGRAM_SETTINGS.flatMap((row) => flagsForRow(row, entries)).flatMap(configFlag);
}

/** The subcommands whose second word decides what they do. */
const TWO_WORD_COMMANDS: string[] = ["stash", "worktree"];

/** The name the table uses for a git command: `status`, or `stash pop`. */
export function gitCommandName(args: string[]): string {
  return args.slice(0, TWO_WORD_COMMANDS.includes(args[0]) ? 2 : 1).join(" ");
}

function refuses(row: Refuse, command: string): boolean {
  if (row.only !== undefined) {
    return row.only.includes(command);
  }
  return !(row.except ?? []).includes(command);
}

/** Why `command` must not run with this config, or "" when it may. The text
 *  names settings and never their values, which can hold secrets. */
export function configProblem(entries: GitConfigEntry[], command: string): string {
  for (const row of PROGRAM_SETTINGS) {
    if (row.action !== "refuse" || !refuses(row, command)) {
      continue;
    }
    const found = row.evenIfUsers
      ? entries.filter((entry) => !isUsers(entry) && row.key.test(entry.key))
      : repoOnlyEntries(entries, row.key);
    if (found.length > 0) {
      const keys = found.map((entry) => entry.key);
      return row.problem(keys.filter((key, index) => keys.indexOf(key) === index).join(", "));
    }
  }
  return "";
}
