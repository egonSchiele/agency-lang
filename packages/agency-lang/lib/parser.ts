import {
  buildLineTable,
  capture,
  eof,
  getErrorMessage,
  getRightmostFailure,
  many,
  map,
  offsetToPosition,
  or,
  Parser,
  ParserResult,
  resetMemos,
  seqC,
  set,
  setInputStr,
  success,
  TarsecError,
  getParseState,
  getInputStr,
  trace,
} from "tarsec";

import { AgencyConfig } from "./config/config.js";
import { lowerPatterns, PatternLoweringError } from "./lowering/patternLowering.js";
import { desugarComprehensionsInBody } from "./lowering/comprehensionDesugar.js";
import { LoweringError } from "./lowering/loweringError.js";
import { lowerExpectedFunctions } from "./lowering/expectedFunctionLowering.js";
import render from "./templates/backends/agency/template.js";
import { preludeImportLine } from "./prelude.js";
import {
  assignmentParser,
  binOpParser,
  booleanParser,
  commentParser,
  debuggerParser,
  forLoopParser,
  functionParser,
  gotoStatementParser,
  graphNodeParser,
  handleBlockParser,
  ifParser,
  exportFromStatementParser,
  importNodeStatmentParser,
  importStatmentParser,
  interruptStatementParser,
  raiseStatementParser,
  keywordParser,
  matchBlockParser,
  messageThreadParser,
  multiLineCommentParser,
  newLineParser,
  blankLineParser,
  BLANK_LINE_SENTINEL,
  optionalSpacesOrNewline,
  returnStatementParser,
  modifiedAssignmentParser,
  staticStatementParser,
  skillParser,
  tagParser,
  typeAliasParser,
  effectSetDeclParser,
  effectDeclParser,
  topLevelHoleParser,
  topLevelSpliceParser,
  valueAccessParser,
  whileLoopParser,
  withModifierParser,
  reservedClassParser,
  AGENCY_TEMPLATE_OFFSET,
  setTemplateOffset,
  registerProgramParserForLiterals,
  statementOnItsLine,
  declarationWithoutValueParser,
  stripSentinels,
} from "./parsers/parsers.js";
import { AgencyNode, AgencyProgram } from "./types.js";

const nodeParserInner = or(
  keywordParser,
  importNodeStatmentParser,
  importStatmentParser,
  exportFromStatementParser,
  graphNodeParser,
  reservedClassParser,
  effectSetDeclParser,
  effectDeclParser,
  typeAliasParser,
  ifParser,
  forLoopParser,
  whileLoopParser,
  matchBlockParser,
  messageThreadParser,
  handleBlockParser,
  debuggerParser,
  skillParser,
  functionParser,
  returnStatementParser,
  gotoStatementParser,
  raiseStatementParser,
  interruptStatementParser,
  // Top level only, deliberately — this is what keeps `decl` sort out of
  // block bodies (those go through statementHoleParser instead).
  topLevelHoleParser,
  // Top level only, same reasoning. The expression form is reached through
  // baseAtom; this entry exists solely to stamp `position: "decl"`.
  topLevelSpliceParser,
  tagParser,
  declarationWithoutValueParser,
  withModifierParser,
  modifiedAssignmentParser,
  staticStatementParser,
  assignmentParser,
  binOpParser,
  booleanParser,
  valueAccessParser,
  multiLineCommentParser,
  commentParser,
  blankLineParser,
  newLineParser,
);

const nodeParser = statementOnItsLine(nodeParserInner);

export const agencyNode: Parser<AgencyNode[]> = (input: string) => {
  const parser = many(trace("agencyParser", nodeParser));

  return parser(input);
};

export const agencyParser: Parser<AgencyProgram> = seqC(
  set("type", "agencyProgram"),
  capture(agencyNode, "nodes"),
  eof,
);

export const normalizeCode = (code: string) => {
  return code;
};

export { replaceBlankLines } from "./parsers/parsers.js";

/** Failure result enriched with the tarsec rightmost-failure position so
 *  the LSP can surface a real squiggle range instead of falling back to
 *  line 0, col 0. `pos` is a byte offset into the normalized input. */
export type ParserFailureWithPos = {
  success: false;
  message: string;
  rest: string;
  rightmostPos?: number;
};

/**
 * Raw parse entry point. Normalizes the source, primes tarsec's
 * input-string / memo state, runs the top-level `agencyParser`, and
 * returns the result with an optional `rightmostPos` so callers can
 * recover an editor-coordinate location for recoverable failures.
 *
 * Difference vs `parseAgency`:
 *   - `_parseAgency` is the **raw** parse. It does NOT wrap the source
 *     in the CLI template prelude, does NOT run the pattern-lowering
 *     pass, and does NOT catch `TarsecError` / `PatternLoweringError`
 *     — those exceptions propagate to the caller as-is.
 *   - `parseAgency` is the **user-facing** layer. It optionally renders
 *     the template (which prepends stdlib imports the CLI auto-injects),
 *     runs the lowering pass on success, and converts thrown errors
 *     into a structured `ParseAgencyResult` with `errorData` populated
 *     so the LSP / CLI can render a useful diagnostic.
 *
 * Exported because `scripts/agency.ts diagnostics` calls it directly
 * to get raw tarsec error data without the higher-level wrapping.
 */
export function _parseAgency(
  input: string,
  config: AgencyConfig = {},
): ParserResult<AgencyProgram> | ParserFailureWithPos {
  const normalized = normalizeCode(input);
  if (normalized.trim().length === 0) {
    return success(
      {
        type: "agencyProgram",
        nodes: [],
      },
      "",
    );
  }
  setInputStr(normalized);
  // Clear memo caches so loc info derived from `setInputStr` in a previous
  // parse (which may have used a different source) doesn't leak through.
  resetMemos();
  // NOTE (parse cache): the parse path reads NO field of `config`, so
  // lib/parseCache.ts can key entries without config. If you ever add
  // config-driven parse behavior here, you MUST add that field to the
  // parseCache key, or the cache will serve one config's AST to another.
  const result = agencyParser(normalized);
  if (!result.success) {
    const betterMessage = getErrorMessage();
    const rightmost = getRightmostFailure();
    // getErrorMessage prefers a committed failure; when one exists the
    // position must come from it too, or the squiggle lands away from
    // the message it accompanies.
    const committedReturned = getParseState().committedFailure;
    if (betterMessage) {
      return {
        success: false,
        message: betterMessage,
        rest: normalized,
        ...(committedReturned !== null
          ? { rightmostPos: getInputStr().length - committedReturned.rest.length }
          : rightmost
            ? { rightmostPos: rightmost.pos }
            : {}),
      };
    }
    if (rightmost) {
      return {
        success: false,
        message: result.message ?? "Parse error",
        rest: normalized,
        rightmostPos: rightmost.pos,
      };
    }
  }
  return result;
}

export type ParseAgencyErrorData = {
  line: number;
  column: number;
  length: number;
  message: string;
  prettyMessage: string;
};

export type ParseAgencyResult =
  | { success: true; result: AgencyProgram; rest: string }
  | { success: false; message?: string; rest: string; errorData?: ParseAgencyErrorData };

const LOCATION_PREFIX = /^Line \d+, col \d+: /;

/** Put the error's place at the front of its message, in the user's own line
 *  numbers. tarsec writes a prefix of its own, but it counts the template
 *  lines prepended to every file, so that prefix is replaced. */
function withLocation(message: string, data: ParseAgencyErrorData): string {
  return `Line ${data.line + 1}, col ${data.column + 1}: ${message.replace(LOCATION_PREFIX, "")}`;
}

/**
 * Build a structured `ParseAgencyErrorData` from a tarsec
 * rightmost-failure offset (or a fallback `{line, column, length}` if
 * one isn't available). When `rightmostPos` is provided we recompute
 * line/col from the absolute offset via `offsetToPosition` —
 * deliberately ignoring any line/col tarsec might have computed
 * itself, because tarsec's `getDiagnostics` undercounts `\n`
 * separators when walking its line table and that drifts columns
 * right by the number of preceding newlines once the template wrapper
 * is applied. Used by both the recoverable-failure branch and the
 * `TarsecError` branch in `parseAgency`.
 */
function buildErrorData(
  input: string,
  rightmostPos: number | null,
  offset: number,
  fallback: { line: number; column: number; length: number },
  message: string,
  prettyMessage: string,
): ParseAgencyErrorData {
  if (rightmostPos != null) {
    // Callers that keep blank lines (`replaceBlankLines`) hand in text where a
    // blank line's newline is a sentinel. Same length, so the offset holds,
    // but the lines only count right with the newlines back.
    const pos = offsetToPosition(buildLineTable(stripSentinels(input)), rightmostPos);
    return {
      line: pos.line - offset,
      column: pos.column,
      length: fallback.length,
      message,
      prettyMessage,
    };
  }
  return { ...fallback, message, prettyMessage };
}

export function parseAgency(
  input: string,
  config: AgencyConfig = {},
  applyTemplate: boolean = true,
  lower: boolean = true,
): ParseAgencyResult {
  if (applyTemplate) {
    input = render({ preludeImport: preludeImportLine(), body: input });
  }
  // The parser adds locs by subtracting `currentTemplateOffset` from
  // tarsec spans. When the template was applied, spans are shifted by
  // AGENCY_TEMPLATE_OFFSET (the prelude lines); when not, no shift. Net
  // effect: loc.line is always 0-indexed in the user's source.
  const offset = applyTemplate ? AGENCY_TEMPLATE_OFFSET : 0;
  setTemplateOffset(offset);
  try {
    const result = _parseAgency(input, config);
    if (result.success) {
      if (lower) {
        // Comprehensions desugar FIRST, so a destructuring binder
        // (`[f(name) for {name} in people]`) becomes an ordinary
        // pattern assignment that lowerPatterns then handles with its
        // existing machinery. Running after would leave a pattern no
        // later stage knows how to read.
        result.result.nodes = desugarComprehensionsInBody(
          result.result.nodes,
        ) as typeof result.result.nodes;

        // Apply pattern lowering pass: transforms destructuring/pattern syntax
        // into existing AST constructs. The format path opts out by passing
        // `lower: false` so it can print patterns back as patterns.
        result.result.nodes = lowerPatterns(result.result.nodes);

        // Last, so a fallback body is already lowered when it moves into
        // the else branch.
        result.result.nodes = lowerExpectedFunctions(result.result.nodes);
      }
      return result;
    }
    // Recoverable parse failure (no TarsecError thrown). Convert the
    // tarsec rightmost-failure offset into editor-coordinate line/col
    // so the LSP can anchor its squiggle on the actual error site
    // instead of falling back to line 0, col 0. Without this, the
    // diagnostics layer only has the message string to go on, and the
    // location info embedded in that string ("Line X, col Y: ...") is
    // never extracted.
    const rightmostPos =
      "rightmostPos" in result && typeof result.rightmostPos === "number"
        ? result.rightmostPos
        : null;
    if (rightmostPos != null) {
      // Strip the "Line X, col Y: " prefix that getErrorMessage prepends
      // so the LSP / CLI can render the location separately without
      // duplicating it inside the message body.
      const cleanMessage = result.message.replace(LOCATION_PREFIX, "");
      const errorData = buildErrorData(
        input,
        rightmostPos,
        offset,
        { line: 0, column: 0, length: 1 },
        cleanMessage,
        result.message,
      );
      const message = withLocation(result.message, errorData);
      return {
        success: false,
        message,
        rest: input,
        errorData: { ...errorData, prettyMessage: message },
      };
    }
    return { success: false, message: result.message, rest: result.rest };
  } catch (error) {
    if (error instanceof TarsecError) {
      // A committed failure (tarsec `committed`, e.g. a malformed code
      // literal body) may have been swallowed by a later parseError
      // throw with a generic message — but it survives in the parse
      // state, and getErrorMessage() prefers it, position-mapped. Only
      // when one exists: for ordinary TarsecErrors the thrown message
      // is the targeted one and stays authoritative.
      const committedCaught = getParseState().committedFailure;
      if (committedCaught !== null) {
        const committedMessage = getErrorMessage();
        if (committedMessage !== null) {
          // Position from the COMMITTED failure, not the rightmost
          // record — the record is the misleading one here, and the LSP
          // squiggle must land where the message points (review finding).
          const errorData = buildErrorData(
            input,
            getInputStr().length - committedCaught.rest.length,
            offset,
            { line: 0, column: 0, length: 1 },
            committedMessage.replace(LOCATION_PREFIX, ""),
            committedMessage,
          );
          const message = withLocation(committedMessage, errorData);
          return {
            success: false,
            message,
            rest: input,
            errorData: { ...errorData, prettyMessage: message },
          };
        }
      }
      const rightmost = getRightmostFailure();
      const errorData = buildErrorData(
        input,
        rightmost ? rightmost.pos : null,
        offset,
        // Fallback line is already in templated coordinates; subtract
        // the template offset here so the user sees user-source lines
        // either way (the rightmost-offset path subtracts inside the
        // helper).
        { line: error.data.line - offset, column: error.data.column, length: error.data.length },
        error.data.message,
        error.data.prettyMessage,
      );
      // A thrown message carries no place of its own, and the text is all an
      // agent sees.
      return {
        success: false,
        message: withLocation(error.message, errorData),
        rest: input,
        errorData,
      };
    } else if (error instanceof PatternLoweringError) {
      // Compile-time error from the lowering pass (e.g. shorthand binder in
      // pure-boolean `is` context). Surface as a normal failed parse so the
      // CLI / LSP show it as a diagnostic instead of a stack trace.
      return {
        success: false,
        message: error.message,
        rest: input,
        errorData: {
          line: error.loc ? error.loc.line : 0,
          column: error.loc ? error.loc.col : 0,
          length: error.loc ? Math.max(1, error.loc.end - error.loc.start) : 1,
          message: error.message,
          prettyMessage: error.message,
        },
      };
    } else if (error instanceof LoweringError) {
      // Compile-time error from expression-position `match` lowering (all-paths
      // yield, bare return, concurrency-boundary return, module-level match
      // expression, `is`-form in expression position). Surface as a normal
      // failed parse, same as PatternLoweringError above.
      return {
        success: false,
        message: error.message,
        rest: input,
        errorData: {
          line: error.loc ? error.loc.line : 0,
          column: error.loc ? error.loc.col : 0,
          length: error.loc ? Math.max(1, error.loc.end - error.loc.start) : 1,
          message: error.message,
          prettyMessage: error.message,
        },
      };
    } else {
      throw error;
    }
  } finally {
    setTemplateOffset(0);
  }
}

// Code literals ([| ... |]) sometimes hold whole programs. The literal
// parser lives in parsers.ts, which cannot import the program grammar
// entry point from this file (cycle), so it is injected here at module
// init. Unlowered on purpose: literal bodies are template-mode code.
registerProgramParserForLiterals((source: string) => {
  // Raw grammar, not _parseAgency: this runs INSIDE runNested, which
  // already owns input-string/rightmost/memo state (and offsets every
  // position by basePosition) — so getErrorMessage here formats the
  // failure in enclosing-file coordinates for free.
  const result = agencyParser(source);
  if (result.success) {
    return { ok: true as const, nodes: result.result.nodes };
  }
  return {
    ok: false as const,
    error: getErrorMessage() ?? result.message ?? "failed to parse code literal body",
  };
});
