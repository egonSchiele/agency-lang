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
    `This command ran in a sandbox. It can write only in ${sandbox.writable[0] ?? ""} and temp folders, ` +
    `and it cannot read the rest of the home folder. ${networkLimits(sandbox)}. ` +
    certificateLimit(sandbox) +
    `If that is why it failed, ${rerun}. ` +
    "A program that makes its own sandbox, such as `swift build` or `swift test`, fails here. Pass it `--disable-sandbox`."
  );
}

/** What a sandbox with sites and without the Mac's certificate service
 *  cannot do, as a sentence, or nothing for any other sandbox. A download
 *  that waits for that service hangs without an error, so the note is the
 *  only place a model learns why. */
function certificateLimit(sandbox: ShellSandbox): string {
  if (sandboxHosts(sandbox).length === 0 || sandbox.certificateService === true) return "";
  return "It cannot use the Mac's certificate service, so a tool that checks certificates through macOS, such as pnpm 12, hangs on a download. ";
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

/** What a command is told when the sandbox's proxy refused a site. Leaving
 *  the sandbox is not the fix for a site that is simply not on the list:
 *  only the person can add one. */
export function blockedSitesNote(sites: string[]): string {
  const one = sites.length === 1;
  return (
    `The sandbox blocked ${sites.join(", ")}: ${one ? "it is" : "they are"} not on the list of sites sandboxed commands may reach. ` +
    "Do not rerun this outside the sandbox for that. Tell the person which site was blocked, so they can add it to the list."
  );
}

/** How each caller tells the model to leave the sandbox. */
export const RERUN = {
  tool: "run it with safeBash, with outsideSandbox set to the reason",
  safeBash: "run it again with outsideSandbox set to the reason",
  job: "start the job again with outsideSandbox set to the reason",
};
