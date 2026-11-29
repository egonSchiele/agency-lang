import { currentHost } from "../runtime/currentHost.js";
import { _agentPromptsDir } from "./skills.js";

/** One module of `learnable-tools.md`: its `std::` id and the list's line
 *  about it. */
export type LearnableModule = { module: string; note: string };

const LIST_LINE = /^(\S+\.agency): (.*)$/;

/** The modules a `learnable-tools.md` text lists, in its order. Lines that
 *  aren't `<file>.agency: <note>` are skipped. */
export function learnableModulesIn(text: string): LearnableModule[] {
  return text.split("\n").flatMap((line) => {
    const match = LIST_LINE.exec(line);
    if (match === null) {
      return [];
    }
    const [, file = "", note = ""] = match;
    // A listed file is a path inside the stdlib folder, so its module is
    // the path without `.agency` (`learnableIndex.test.ts` checks each one
    // against the stdlib's modules).
    return [{ module: `std::${file.slice(0, -".agency".length)}`, note }];
  });
}

/** Agency's list of the stdlib modules worth learning as tools
 *  (`stdlib/agents/prompts/learnable-tools.md`), so a front-end can offer
 *  them first. */
export async function _learnableModules(): Promise<LearnableModule[]> {
  const host = currentHost();
  const prompts = await host.files.fixedRoot(_agentPromptsDir());
  return learnableModulesIn(await host.files.readText(prompts, "learnable-tools.md"));
}
