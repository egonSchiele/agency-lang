// What a model is told about the shell sandbox a command ran in. One
// place, because three callers say it: a failed tool call, a failed Safe
// Bash line, and a failed background job, whose runner is a process of
// its own. It imports only types, so the runner stays quick to start.

import { sandboxHosts, type ShellSandbox } from "./host.js";

/** What a failed sandboxed command is told. Every failure gets it: a
 *  block often cannot be told from the output (a network failure reads
 *  like any other), so the model decides. `rerun` says how to leave. */
export function sandboxNote(sandbox: ShellSandbox, rerun: string): string {
  return (
    `This command ran in a sandbox. It can write ${writableNamed(sandbox)}, ` +
    `and it cannot read the rest of the home folder. ${networkLimits(sandbox)}. ` +
    certificateLimit(sandbox) +
    `If that is why it failed, ${rerun}. ` +
    packageAgeLimit(sandbox) +
    "A program that makes its own sandbox, such as `swift build` or `swift test`, fails here. Pass it `--disable-sandbox`." +
    refusedProgramsNote(sandbox)
  );
}

/** The most folders the note names, so it stays short. */
const MAX_FOLDERS_NAMED = 20;

/** Every folder the command may write in, temp folders and caches too, so
 *  a model knows what it can already use and does not leave the sandbox
 *  for one of them. */
function writableNamed({ writable }: ShellSandbox): string {
  if (writable.length === 0) return "in no folder";
  const named = `only in ${writable.slice(0, MAX_FOLDERS_NAMED).join(", ")}`;
  const more = writable.length - MAX_FOLDERS_NAMED;
  return more > 0 ? `${named} and ${more} more` : named;
}

/** The caller's note about the programs the sandbox refuses, after a
 *  space, or nothing when it refuses none. */
function refusedProgramsNote(sandbox: ShellSandbox): string {
  const refused = sandbox.refusedPrograms;
  if (refused === undefined || refused.paths.length === 0 || refused.note === "") return "";
  return ` ${refused.note}`;
}

/** What a sandbox with sites and without the Mac's certificate service
 *  cannot do, as a sentence, or nothing for any other sandbox. The error
 *  such a tool prints blames the site's certificate, so the note is the
 *  only place a model learns it is the sandbox. pnpm is the exception:
 *  it is sent to npm's registry over plain http, which the sandbox's
 *  proxy turns into https (`pnpmRegistryVariables`). */
function certificateLimit(sandbox: ShellSandbox): string {
  if (sandboxHosts(sandbox).length === 0 || sandbox.certificateService === true) return "";
  // Only where pnpm really is sent that way: in a sandbox that cannot
  // reach the registry, the sentence would tell a model to ignore the
  // error when the thing to do is ask the person to list the site.
  const pnpm =
    sandbox.environment.pnpm_config_userconfig === undefined
      ? ""
      : "pnpm reaches the npm registry another way and prints that error as a warning only. ";
  return `It cannot use the Mac's certificate service, so a tool that checks certificates through macOS fails on https with a certificate error. ${pnpm}`;
}

/** What a sandbox with a minimum package age says about it, or nothing
 *  for one without. It comes after the way out, and says the way out is
 *  not for this: a tool's own refusal names two ways past the rule, and a
 *  model that takes one installs the version the rule is there to stop. */
function packageAgeLimit(sandbox: ShellSandbox): string {
  const days = sandbox.packageAgeDays ?? 0;
  if (days === 0) return "";
  return (
    `A new package version must be ${days} ${days === 1 ? "day" : "days"} old to be installed here. ` +
    "If a version was refused as too new, do not install it another way: not outside the sandbox, " +
    "not by adding it to `minimumReleaseAgeExclude`, and not by rewriting the lockfile. " +
    "Use an older version, or tell the person. "
  );
}

/** What a sandbox's sites and local ports allow, as one sentence without
 *  its full stop. */
function networkLimits(sandbox: ShellSandbox): string {
  const hosts = sandboxHosts(sandbox);
  const sites =
    hosts.length === 0 ? "It has no network" : `It reaches only these sites: ${hosts.join(", ")}`;
  const ports =
    sandbox.localPorts === true
      ? "it can use local ports"
      : "it cannot open or reach local ports (the person can turn that on)";
  return `${sites}, and ${ports}`;
}

/** How the line about a refused site starts. */
const SITE_BLOCKED = "The sandbox blocked";

/** What stderr holds when the sandbox refused something, in lower case:
 *  what macOS prints for a file, and the line about a site. */
const REFUSALS = ["operation not permitted", SITE_BLOCKED.toLowerCase()];

/** The note for a line that exited 0 though the sandbox refused part of
 *  it, as in `git commit -m x; git log`, or "" when stderr shows no
 *  refusal. It asks for that part alone: the rest of the line worked, and
 *  would run twice. */
export function hiddenRefusalNote(stderr: string, canLeave: boolean = true): string {
  const printed = stderr.toLowerCase();
  if (!REFUSALS.some((refusal) => printed.includes(refusal))) return "";
  const advice = canLeave
    ? "If that part matters, run only that part again, with outsideSandbox set to the reason."
    : "This program can't leave the sandbox, so running that part again won't help.";
  return (
    "This line exited 0, but the sandbox refused part of it (see above). " +
    `${advice} It may have been partly done.`
  );
}

/** What a command is told when the sandbox's proxy refused a site: which
 *  one, and that the person can add it.
 *
 *  It does not say whether to leave the sandbox. It once said not to,
 *  while the note a failed command also gets says how to leave, so a
 *  model read two opposite instructions. And a sandbox with no site at
 *  all was told to leave where one with a single unrelated site was told
 *  not to. Leaving is the same judged step in both: the sandbox is what
 *  runs without a question, and the list widens that, never narrows what
 *  a command may ask to do outside. */
export function blockedSitesNote(sites: string[]): string {
  const one = sites.length === 1;
  return (
    `${SITE_BLOCKED} ${sites.join(", ")}: ${one ? "it is" : "they are"} not on the list of sites sandboxed commands may reach. ` +
    "The person can add a site to the list, so tell them which was blocked."
  );
}

/** How each caller tells the model to leave the sandbox. */
export const RERUN = {
  tool: "run it with safeBash, with outsideSandbox set to the reason",
  safeBash: "run it again with outsideSandbox set to the reason",
  job: "start the job again with outsideSandbox set to the reason",
  /** For a command of a program that is itself in the sandbox. */
  cannotLeave: "don't run it again, because this program can't leave the sandbox",
};
