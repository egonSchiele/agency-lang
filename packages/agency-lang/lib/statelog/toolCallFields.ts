// The optional fields a `toolCallStart` or `toolCall` event carries. Each
// is left out of the posted JSON when it has nothing to say.
import type { AliasCorrection } from "../utils/parameterAliases.js";

/** `argCorrections` is written only when a key was renamed, so the record
 *  of a call that needed no help is unchanged. */
export function presentCorrections(
  argCorrections: AliasCorrection[] | undefined,
): AliasCorrection[] | undefined {
  if (!argCorrections || argCorrections.length === 0) {
    return undefined;
  }
  return argCorrections;
}

/** The tool call id and the tool loop's round as fields. An empty id is
 *  left out: it would make every such call look like one call. */
export function toolCallFields(
  id: string | undefined,
  round: number | undefined,
): { toolCallId?: string; round?: number } {
  return {
    ...(id ? { toolCallId: id } : {}),
    ...(round === undefined ? {} : { round }),
  };
}
