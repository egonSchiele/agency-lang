/** The oldest @agency-lang/mcp the agent's MCP support works with. 0.0.7 is
 *  the first version that saves a login under the server's address as well as
 *  its name. Older ones send a login to any address with the right name. */
export const MIN_MCP_VERSION = "0.0.7";

/** The one command every MCP message tells the user to run. The agent is
 *  usually installed globally, so the package goes there too. */
export const MCP_INSTALL_COMMAND = "npm install -g @agency-lang/mcp";

export const MCP_NOT_INSTALLED = `@agency-lang/mcp is not installed. Run: ${MCP_INSTALL_COMMAND}`;

export const MCP_VERSION_UNREADABLE = `could not read the installed @agency-lang/mcp version. Run: ${MCP_INSTALL_COMMAND}@latest`;

/** The three dotted numbers at the start of a version, or null when it does
 *  not start with them. */
function versionNumbers(version: string): number[] | null {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version);
  return match === null ? null : match.slice(1).map(Number);
}

/** True when `found` is `wanted` or newer. Compares the three dotted numbers
 *  and ignores any suffix after them. A string that is not a version is older
 *  than everything. */
export function versionAtLeast(found: string, wanted: string): boolean {
  const have = versionNumbers(found);
  const need = versionNumbers(wanted);
  if (have === null || need === null) {
    return false;
  }
  for (let i = 0; i < need.length; i++) {
    if (have[i] !== need[i]) {
      return have[i] > need[i];
    }
  }
  return true;
}

/** The text shown to the user, or "" when `found` is new enough. */
export function packageProblem(found: string): string {
  if (versionAtLeast(found, MIN_MCP_VERSION)) {
    return "";
  }
  return `@agency-lang/mcp ${found} is too old. Run: ${MCP_INSTALL_COMMAND}@latest`;
}
