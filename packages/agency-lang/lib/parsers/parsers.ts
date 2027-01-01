/* eslint-disable max-lines -- intentionally combined into one file to eliminate circular dependencies */
// =============================================================================
// Combined parser file — all parsers from lib/parsers/ merged into one file
// to eliminate circular dependencies. Uses lazy() for forward references.
// =============================================================================

// --- tarsec imports (combined from all parser files) ---
import { TarsecError, getDiagnostics } from "tarsec";
import {
  ASYNC_BLOCK_MESSAGE,
  BLOCK_AS_VALUE_MESSAGE,
  BODY_DECLARATION_MESSAGE,
  BODY_RESERVED_MODIFIER_MESSAGE,
  C_STYLE_FOR_MESSAGE,
  DECLARATION_WITHOUT_VALUE_MESSAGE,
  CATCH_ALL_NOT_LAST,
  DECL_NAME_SPACES_MESSAGE,
  DUPLICATE_ON_CLAUSE,
  IF_IN_INTERPOLATION_MESSAGE,
  EMPTY_HANDLER_BLOCK,
  MALFORMED_ON_CLAUSE,
  HANDLER_BODY_MESSAGE,
  IF_EXPRESSION_MESSAGE,
  INTERFACE_EXTENDS_MESSAGE,
  JS_REGEX_MESSAGE,
  MATCH_CASES_MESSAGE,
  MODIFIER_AFTER_KEYWORD_MESSAGE,
  REMOVED_ASYNC_PREFIX_MESSAGE,
  RESERVED_CLASS_MESSAGE,
  STATIC_ASSIGN_MESSAGE,
  STATIC_INNER_MESSAGE,
  STATIC_LET_MESSAGE,
  SWITCH_MESSAGE,
  NON_NULL_ASSERTION_MESSAGE,
  TERNARY_MESSAGE,
  NAME_BEFORE_STATEMENT_MESSAGE,
  TEXT_AFTER_STATEMENT_MESSAGE,
  WITH_NOT_ALLOWED_HERE_MESSAGE,
  WITH_AFTER_VALUE_MESSAGE,
  VALUES_REFUSED_UNDER_WITH,
  INTERRUPT_KEYWORD_ALONE_MESSAGE,
  INTERRUPT_KEYWORD_AS_NAME_MESSAGE,
  UNREADABLE_STATEMENT_MESSAGE,
  HANDLER_LIST_MESSAGE,
  HANDLER_ONE_PARAMETER_MESSAGE,
} from "./messages.js";
import {
  buildOnClauseHandler,
  findDuplicateEffect,
  type ParsedOnClause,
} from "./onClauseHandler.js";
import {
  anyChar,
  between,
  buildExpressionParser,
  capture,
  captureCaptures,
  char,
  count,
  digit,
  eof,
  exactly,
  fail,
  failure,
  istr,
  label,
  lazy,
  letter,
  many,
  many1,
  many1Till,
  many1WithJoin,
  manyTill,
  manyWithJoin,
  map,
  memo,
  newline,
  noneOf,
  not,
  oneOf,
  optional,
  or,
  parseError,
  peek,
  Parser,
  ParserResult,
  ParserFailure,
  quotedString,
  regexParser,
  sepBy,
  sepBy1,
  seq,
  seqC,
  seqR,
  set,
  space,
  spaces,
  str,
  succeed,
  success,
  trace,
  withSpan,
  runNested,
  saveRightmostFailure,
  restoreRightmostFailure,
  committed,
  committedFailure,
  repeatTill,
  matchedText,
  many1TillOneOf,
  isCommittedFailure,
  getPosition,
  getInputStr,
  getParseState,
  type Position,
} from "tarsec";

// --- Type imports (combined from all parser files) ---
import { LineComment, SourceLocation } from "../types/base.js";
import {
  AccessChainElement,
  AgencyNode,
  Assignment,
  BooleanLiteral,
  CastExpression,
  Expression,
  FunctionCall,
  FunctionDefinition,
  FunctionMarkers,
  FUNCTION_MARKER_KEYWORDS,
  markersFromKeywords,
  FunctionParameter,
  InterpolationSegment,
  Literal,
  MultiLineStringLiteral,
  NamedArgument,
  NewLine,
  NullLiteral,
  NumberLiteral,
  UnitLiteral,
  TimeUnitLiteral,
  ByteUnitLiteral,
  PromptSegment,
  RegexLiteral,
  StringLiteral,
  TextSegment,
  VariableNameLiteral,
  VariableType,
  AgencyComment,
  AgencyMultiLineComment,
  ArrayType,
  KeyofType,
  BlockType,
  BooleanLiteralType,
  NumberLiteralType,
  ObjectProperty,
  ObjectType,
  GenericType,
  PrimitiveType,
  ResultType,
  StringLiteralType,
  TypeAlias,
  TypeAliasVariable,
  TypeParam,
  UnionType,
  Tag,
  ValueParam,
} from "../types.js";
import { isReservedTagName } from "../types/tag.js";
import { orderCheckedParameters, requiredParameterAfterDefault } from "../types/function.js";
import { EffectDeclaration } from "../types/effectDeclaration.js";
import { Hole } from "../types/hole.js";
import { CodeLiteral } from "../types/codeLiteral.js";
import { Splice } from "../types/splice.js";
import { GraphNodeDefinition } from "../types/graphNode.js";
import { ForLoop } from "../types/forLoop.js";
import { Comprehension, COMPREHENSION_PREFIXES, SEQ_PREFIX } from "../types/comprehension.js";
import { WhileLoop } from "../types/whileLoop.js";
import { ParallelBlock, SeqBlock } from "../types/parallelBlock.js";
import { IfElse } from "../types/ifElse.js";
import { ValueAccess, isUnwrapElement } from "../types/access.js";
import { BlockArgument } from "../types/blockArgument.js";
import { BinOpExpression, Operator } from "../types/binop.js";
import { TryExpression } from "../types/tryExpression.js";
import { NewExpression } from "../types/newExpression.js";
import { SchemaExpression } from "../types/schemaExpression.js";
import { InterruptStatement } from "../types/interruptStatement.js";
import { ReturnStatement } from "../types/returnStatement.js";
import { GotoStatement } from "../types/gotoStatement.js";
import { DebuggerStatement } from "../types/debuggerStatement.js";
import { isAgencyImport } from "../importPaths.js";
import { isReservedInternalName, reservedInternalNameMessage } from "../reservedNames.js";
import { Keyword, keywords, createKeyword } from "@/types/keyword.js";
import { Skill } from "@/types/skill.js";
import {
  AgencyArray,
  AgencyObject,
  AgencyObjectKV,
  SplatExpression,
  ListTrivia,
  ParsedList,
  TriviaNode,
  isTrailingListTrivia,
} from "../types/dataStructures.js";
import {
  DefaultImport,
  ImportNameType,
  ImportNodeStatement,
  ImportStatement,
  NamedImport,
  NamespaceImport,
} from "../types/importStatement.js";
import { ExportFromStatement, NamedExportBody } from "../types/exportFromStatement.js";
import { DefaultCase, MatchBlock, MatchBlockCase } from "../types/matchBlock.js";
import { MessageThread } from "@/types/messageThread.js";
import {
  type HandleBlock,
  nestedHandleBlocks,
  type WrittenHandleBlock,
} from "@/types/handleBlock.js";
import { FinalizeBlock } from "@/types/finalizeBlock.js";
import { GuardBlock } from "@/types/guardBlock.js";
import { WithModifier } from "@/types/withModifier.js";
import { StaticStatement } from "@/types/staticStatement.js";
import {
  ArrayPattern,
  BindingPattern,
  EffectPattern,
  IsExpression,
  MatchPattern,
  ObjectPattern,
  ObjectPatternProperty,
  ObjectPatternShorthand,
  RestPattern,
  ResultPattern,
  TypePattern,
  WildcardPattern,
} from "../types/pattern.js";

// =============================================================================
// utils.ts
// =============================================================================

export const optionalSpacesOrNewline = many(space);
export const optionalSpaces = many(oneOf(" \t"));
/** One or more spaces or tabs. Unlike `spaces`, it does not cross a line
 *  break, so a keyword and what follows it must share a line. */
const sameLineSpaces = many1(oneOf(" \t"));
export const backtick = char("`");
export const comma = seqR(optionalSpaces, char(","), optionalSpaces);
export const plusSign = seqR(optionalSpaces, char("+"), optionalSpaces);

export const commaWithNewline = seqR(optionalSpacesOrNewline, char(","), optionalSpacesOrNewline);
export const varNameChar: Parser<string> = oneOf(
  "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_",
);

export { LEGAL_IDENTIFIER } from "@/utils/identifier.js";

/** The language's keywords: the names an identifier hole may not be filled
 *  with — `fill(t, { name: "if" })` must be rejected here, not explode at
 *  re-parse far from its cause. Mirrors the keyword strings this grammar
 *  consumes (`def`, `node`, statement keywords, modifiers, literal words);
 *  extend it when a new keyword lands. A few are claimed only in one shape
 *  and are ordinary names elsewhere: `guard(...) {` is the guard block, but
 *  `guard` is an ordinary name in any other position. The stdlib decorator
 *  is named `guarded` so it never meets this rule. */
export const RESERVED_WORDS: readonly string[] = [
  "def",
  "function",
  "node",
  "return",
  "goto",
  "raise",
  "interrupt",
  "import",
  "export",
  "type",
  "interface",
  "effect",
  "effectSet",
  "if",
  "else",
  "elif",
  "for",
  "while",
  "in",
  "match",
  "thread",
  "subthread",
  "handle",
  "finalize",
  "guard",
  "debugger",
  "skills",
  "skill",
  "static",
  "const",
  "let",
  "async",
  "await",
  "fork",
  "race",
  "try",
  "catch",
  "is",
  "as",
  "from",
  "with",
  "destructive",
  "idempotent",
  "handoff",
  "optimize",
  "class",
  "true",
  "false",
  "null",
  "new",
  "typeof",
  "void",
  "instanceof",
  "test",
];

// =============================================================================
// loc.ts
// =============================================================================

/* withLoc appends accurate line and column numbers to different symbols in the agency code.
parseAgency sets the per-parse offset (AGENCY_TEMPLATE_OFFSET when the template
wrapper was applied, else 0) so loc.line is always 0-indexed in the user's
source regardless of parse mode.
*/
export const AGENCY_TEMPLATE_OFFSET = 2;

let currentTemplateOffset = 0;

export function setTemplateOffset(n: number): void {
  currentTemplateOffset = n;
}

/**
 * Wraps a parser to add a `loc` field from tarsec's withSpan.
 * Converts Span { start: Position, end: Position } to SourceLocation { line, col, start, end }.
 */
export function withLoc<T>(parser: Parser<T>): Parser<T & { loc: SourceLocation }> {
  const spanned = withSpan(parser);
  return (input: string) => {
    const result = spanned(input);
    if (!result.success) return result;
    const { value, span } = result.result;
    const loc: SourceLocation = {
      line: span.start.line - currentTemplateOffset,
      col: span.start.column,
      start: span.start.offset,
      end: span.end.offset,
    };
    return {
      success: true as const,
      result: { ...value, loc } as T & { loc: SourceLocation },
      rest: result.rest,
    };
  };
}

// =============================================================================
// parserUtils.ts
// =============================================================================

export const optionalSemicolon = optional(char(";"));

export function removeQuotes(s: string): string {
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1);
  }
  return s;
}

export const oneOfStr = <T extends string>(strs: readonly T[]): Parser<T> => {
  return or(...strs.map((s) => str(s)));
};

// =============================================================================
// newline.ts
// =============================================================================

export const newLineParser: Parser<NewLine> = seqC(
  set("type", "newLine"),
  or(str("\r\n"), str("\n")),
);

export const BLANK_LINE_SENTINEL = "\uE000";

/** Text that ends with a line break or a `;`, with only spaces after it. */
const STATEMENT_END = /[\n;\uE000][ \t]*$/;

/** Blank lines become sentinel characters before parsing (statement
 *  boundaries depend on it). Lives here, next to the sentinel it emits;
 *  lib/parser.ts re-exports it for existing importers. Idempotent: a
 *  sentinel line is not blank, so already-processed input passes through. */
export function replaceBlankLines(input: string): string {
  return input.replace(
    /(\r?\n)(\r?\n)+/g,
    (match) => BLANK_LINE_SENTINEL.repeat(match.length - 1) + "\n",
  );
}

export const stripSentinels = (s: string) => s.replaceAll(BLANK_LINE_SENTINEL, "\n");

export const blankLineParser: Parser<NewLine> = map(many1(char(BLANK_LINE_SENTINEL)), () => ({
  type: "newLine" as const,
}));

// =============================================================================
// comment.ts
// =============================================================================

/** A comment starting exactly at `//`, stopping before its line ending.
 *  Callers that own the following layout (trailing-comment attachment)
 *  need those two properties; `commentParser` adds the surrounding
 *  whitespace policy standalone comments have always had. */
export const lineCommentCore: Parser<AgencyComment> = seqC(
  set("type", "comment"),
  str("//"),
  capture(manyTill(or(newline, blankLineParser)), "content"),
);

export const commentParser: Parser<AgencyComment> = (input: string) => {
  const parser = map(
    seqC(optionalSpaces, capture(lineCommentCore, "comment"), optionalSpacesOrNewline),
    (result: { comment: AgencyComment }) => result.comment,
  );
  return parser(input);
};

// =============================================================================
// trailingComment.ts
// =============================================================================

type TrailingCommentOwner = {
  type: string;
  trailingComment?: LineComment;
};

/** Trivia nodes describe the layout around a construct rather than a
 *  construct of their own, so nothing attaches to them. */
const NON_TRAILING_OWNER_TYPES = ["comment", "multiLineComment", "newLine"];

const LINE_ENDING_PATTERN = new RegExp(`[\\r\\n${BLANK_LINE_SENTINEL}]`);
const TRAILING_WHITESPACE_PATTERN = new RegExp(`[ \\t\\r\\n${BLANK_LINE_SENTINEL}]*$`);

/** Whether ANY line ending was crossed going from `from` to `to`. Use this
 *  for a span that should sit entirely on one line, such as the delimiter
 *  between two list items. Do not use it across an item, whose own text may
 *  legitimately span lines. */
function spanCrossesLine(from: string, to: string): boolean {
  return LINE_ENDING_PATTERN.test(from.slice(0, from.length - to.length));
}

/** A construct's own parser may or may not swallow the line ending after
 *  it. If it did, any `//` that follows starts a later line and belongs to
 *  whatever comes next. Only the TRAILING whitespace is examined, so an item
 *  that spans lines internally still counts as ending on its last line.
 *  Blank lines are sentinels by this point (replaceBlankLines), so they
 *  count as line endings too. */
function consumedLineEnding(input: string, rest: string): boolean {
  const consumed = input.slice(0, input.length - rest.length);
  const trailingWhitespace = consumed.match(TRAILING_WHITESPACE_PATTERN)?.[0] ?? "";
  return LINE_ENDING_PATTERN.test(trailingWhitespace);
}

const sameLineComment: Parser<LineComment> = map(
  seqC(optionalSpaces, capture(lineCommentCore, "comment")),
  (result: { comment: LineComment }) => result.comment,
);

/** Attach a same-line `//` comment to whatever `parser` produced, without
 *  consuming the line ending after it. Owns the same-line decision. */
export function withTrailingLineComment<T extends TrailingCommentOwner>(
  parser: Parser<T>,
): Parser<T> {
  return (input: string) => {
    const parsed = parser(input);
    if (!parsed.success) {
      return parsed;
    }

    if (NON_TRAILING_OWNER_TYPES.includes(parsed.result.type)) {
      return parsed;
    }

    if (consumedLineEnding(input, parsed.rest)) {
      return parsed;
    }

    const comment = sameLineComment(parsed.rest);
    if (!comment.success) {
      return parsed;
    }

    return success({ ...parsed.result, trailingComment: comment.result }, comment.rest);
  };
}

/** One entry in a stream of complete constructs: the construct, its
 *  trailing comment, and the layout that ends the line. Sole owner of that
 *  boundary — callers must not consume the line ending separately, or a
 *  comment-terminated entry would strand the newline `lineCommentCore`
 *  deliberately leaves behind. */
export function completeConstructEntry<T extends TrailingCommentOwner>(
  parser: Parser<T>,
): Parser<T> {
  return map(
    seqC(capture(withTrailingLineComment(parser), "value"), optionalSpacesOrNewline),
    (result: { value: T }) => result.value,
  );
}

// =============================================================================
// multiLineComment.ts
// =============================================================================

const joinChars = (chars: string[]) => chars.join("");

export const multiLineCommentParser: Parser<AgencyMultiLineComment> = (input: string) => {
  const parser = seqC(
    set("type", "multiLineComment"),
    set("isDoc", false as boolean),
    set("isModuleDoc", false as boolean),
    optionalSpaces,
    capture(map(between(str("/*"), str("*/"), anyChar), joinChars), "content"),
  );
  const result = parser(input);
  if (result.success) {
    result.result.content = stripSentinels(result.result.content);
    if (result.result.content.startsWith("*")) {
      result.result.isDoc = true;
      result.result.content = result.result.content.slice(1);
      // Detect /** @module ... */ syntax for file-level doc comments
      const trimmed = result.result.content.trimStart();
      if (trimmed.startsWith("@module")) {
        result.result.isModuleDoc = true;
        // Strip the @module tag from content
        result.result.content = trimmed.slice("@module".length);
      }
    }
  }
  return result;
};

// =============================================================================
// literals.ts
// =============================================================================

export const stringTextSegmentParser: Parser<TextSegment> = map(
  many1Till(or(char('"'), char("`"), str("${"))),
  (text) => ({
    type: "text",
    value: text,
  }),
);

// Delimiter-aware text segment: stops only on the matching closing quote
// (the one that opened the string) or `${`. Lets the *other two* quote
// characters appear unescaped inside — e.g. a double-quoted string can
// contain backticks and single quotes, and so on.
//
// Supports the following backslash escapes:
//   \\ → \    \n → newline   \t → tab    \r → carriage return
//   \" → "    \' → '         \` → `      \0 → null
//   \${ → ${ (the only `\$` escape — writes a literal `${` without
//   starting interpolation; bare `\$` is preserved verbatim so existing
//   strings like regex patterns are not silently changed).
//
// An unrecognized escape (`\x`, where `x` isn't in the list above) is
// preserved verbatim — both the backslash and the character — so existing
// strings containing literal `\` followed by non-escape characters are
// unaffected. This is the same behavior as Python's regular strings.
/** Map the char after a `\` to its unescaped form. Unknown escapes are
 *  preserved verbatim (`\` + char) so e.g. regex source keeps working. */
export function unescapeStringChar(next: string): string {
  switch (next) {
    case "\\":
      return "\\";
    case '"':
      return '"';
    case "'":
      return "'";
    case "`":
      return "`";
    case "n":
      return "\n";
    case "t":
      return "\t";
    case "r":
      return "\r";
    case "0":
      return "\0";
    default:
      return "\\" + next;
  }
}

// One backslash escape, decoded to the character(s) it stands for. The parser
// interprets these itself rather than leaning on the JS template literal the
// code compiles to: the printer escapes backslashes, so an uninterpreted
// `\u0000` would reach runtime as six literal characters instead of a NUL.
const hexDigit = oneOf("0123456789abcdefABCDEF");
const codeUnitFrom = (digits: string[]): string =>
  String.fromCharCode(parseInt(digits.join(""), 16));

// `\${` -> `${` (the only `\$` escape; bare `\$` is preserved verbatim below).
const dollarBraceEscape: Parser<string> = map(str("\\${"), () => "${");
// `\xHH` / `\uHHHH` -- a fixed run of hex digits naming one UTF-16 code unit.
const hexByteEscape: Parser<string> = map(
  seqC(str("\\x"), capture(exactly(2, hexDigit), "d")),
  (c) => codeUnitFrom(c.d),
);
const unicodeEscape: Parser<string> = map(
  seqC(str("\\u"), capture(exactly(4, hexDigit), "d")),
  (c) => codeUnitFrom(c.d),
);
// `\u{H...}` -- 1-6 hex digits in braces naming a code point. Fails when the
// value is not a legal code point so the single-char arm preserves `\u`
// verbatim, matching how unknown escapes are handled.
const codePointEscape: Parser<string> = (input) => {
  const shape = seqC(str("\\u{"), capture(many1WithJoin(hexDigit), "hex"), char("}"))(input);
  if (!shape.success) return failure("expected \\u{...}", input);
  const code = parseInt(shape.result.hex, 16);
  if (shape.result.hex.length > 6 || code > 0x10ffff)
    return failure("code point out of range", input);
  return success(String.fromCodePoint(code), shape.rest);
};
// Single-char escapes (`\\`, `\n`, `\t`, `\0`, `\"`, ...) plus the catch-all:
// an unknown escape like `\z` decodes to `\z` (the backslash is preserved).
const singleCharEscape: Parser<string> = map(seqC(char("\\"), capture(anyChar, "c")), (c) =>
  unescapeStringChar(c.c),
);

/** Parse one backslash escape and yield its decoded text. Ordered most-specific
 *  first; `singleCharEscape` is the catch-all (and preserves unknown escapes
 *  verbatim). Shared by the string-body parser and `unescapeStringLiteralValue`
 *  so both interpret escapes identically. */
export const escapeSequence: Parser<string> = or(
  dollarBraceEscape,
  hexByteEscape,
  codePointEscape,
  unicodeEscape,
  singleCharEscape,
);

/** Unescape a raw string-literal body using the same escape table the string
 *  expression parser applies. A string in *type* position (e.g. a discriminant
 *  tag `{ kind: "a\tb" }`) is captured raw, while the same literal in
 *  *expression* position is unescaped -- normalize the raw form through this to
 *  compare them. Mirrors `stringTextSegmentParserFor` (`\${` -> `${`; unknown
 *  escapes preserved). */
export function unescapeStringLiteralValue(raw: string): string {
  const result = manyWithJoin(or(escapeSequence, anyChar))(raw);
  return result.success ? result.result : raw;
}

const stringTextSegmentParserFor =
  (delim: '"' | "'" | "`"): Parser<TextSegment> =>
  (input: string): ParserResult<TextSegment> => {
    let i = 0;
    let value = "";
    while (i < input.length) {
      const c = input[i];
      if (c === delim) break;
      if (c === "$" && input[i + 1] === "{") break;
      if (c === "\\" && i + 1 < input.length) {
        // Decode the escape declaratively. Only a small window is sliced: the
        // longest escape is a braced code point (10 chars), so 12 always holds
        // a full escape — slicing the whole tail here would be O(n^2) on
        // escape-heavy strings. `escapeSequence` always succeeds because a
        // character follows the backslash (its single-char arm is a catch-all).
        const window = input.slice(i, i + 12);
        const esc = escapeSequence(window);
        if (esc.success) {
          value += esc.result;
          i += window.length - esc.rest.length;
          continue;
        }
      }
      value += c;
      i++;
    }
    if (i === 0) return failure("expected string text", input);
    return success({ type: "text" as const, value }, input.slice(i));
  };

// One character of raw multi-line text: any char that does not begin the close
// delimiter (`"""`) or an interpolation (`${`). `not(...)` is a zero-width
// negative lookahead; `capture(anyChar)` then consumes the single char.
const multiLineRawCharFor = (delim: string): Parser<string> =>
  map(seqC(not(or(str(delim), str("${"))), capture(anyChar, "c")), (r: { c: string }) => r.c);

const multiLineRawChar: Parser<string> = multiLineRawCharFor('"""');

// `\"""` -> `"""` (and `\'''` -> `'''` under that spelling): the closing
// delimiter written as text, so a triple-quoted string can quote one.
const delimiterEscapeFor = (delim: string): Parser<string> => map(str(`\\${delim}`), () => delim);

// Text segment inside a triple-quoted string. Raw by design — backslash escapes
// like `\n` are NOT interpreted (a literal backslash then `n`) — with TWO
// exceptions: `\${` decodes to a literal `${` (via `dollarBraceEscape`) so a raw
// string can contain literal interpolation syntax (e.g. embedded Agency/shell/JS
// source) without opening an interpolation, and `\"""` decodes to a literal
// `"""`. Both are tried first so their text is consumed as an escape rather
// than starting an interpolation or closing the string; a lone backslash and
// every other `\x` stays verbatim. Ends at the closing `"""` or an unescaped `${`.
export const multiLineStringTextSegmentParserFor = (delim: string): Parser<TextSegment> =>
  map(
    many1WithJoin(or(delimiterEscapeFor(delim), dollarBraceEscape, multiLineRawCharFor(delim))),
    (value: string) => ({
      type: "text" as const,
      value,
    }),
  );

export const multiLineStringTextSegmentParser: Parser<TextSegment> =
  multiLineStringTextSegmentParserFor('"""');

const ifInInterpolationParser: Parser<never> = (input: string) => {
  const probe = seqC(
    str("${"),
    optionalSpaces,
    optional(seqC(char("("), optionalSpaces)),
    str("if"),
    not(varNameChar),
  );
  const probed = probe(input);
  if (!probed.success) {
    return failure("", input);
  }
  const declined = committedFailure(IF_IN_INTERPOLATION_MESSAGE, input);
  // See bodyDeclarationParser for why the parse state is set by hand.
  getParseState().committedFailure = declined;
  return declined as ParserResult<never>;
};

export const interpolationSegmentParser: Parser<InterpolationSegment> = withLoc((input: string) => {
  const declined = ifInInterpolationParser(input);
  if (isCommittedFailure(declined)) {
    return declined;
  }

  const parser = seqC(
    char("$"),
    char("{"),
    capture(
      lazy(() => exprParser),
      "expression",
    ),
    char("}"),
  );

  const result = parser(input);
  if (!result.success) {
    return result;
  }

  return success(
    {
      type: "interpolation" as const,
      expression: result.result.expression,
    },
    result.rest,
  );
});

const objectParser = (input: string): ParserResult<Record<string, any>> => {
  const kvParser = trace(
    "objectKVParser",
    seqC(
      optionalSpaces,
      optional(char('"')),
      capture(manyWithJoin(noneOf('":\n\t ')), "key"),
      optional(char('"')),
      optionalSpaces,
      char(":"),
      optionalSpaces,
      capture(or(literalParser, objectParser), "value"),
    ),
  );

  const arrayToObj = (arr: { key: string; value: any }[]) => {
    const obj: Record<string, any> = {};
    arr.forEach(({ key, value }) => {
      obj[key] = value;
    });
    return obj;
  };

  const parser = seq(
    [
      char("{"),
      optionalSpacesOrNewline,
      capture(map(sepBy(commaWithNewline, kvParser), arrayToObj), "entries"),
      optionalSpacesOrNewline,
      char("}"),
    ],
    (_, captures) => {
      return captures.entries;
    },
  );

  return parser(input);
};

/** Digits with `_` as a separator, e.g. `1_000`. Every `_` must sit between two
 *  digits, so neither a bare run of underscores nor a trailing one (`1_`) is a
 *  number. */
const digitRun: Parser<string> = map(
  seqC(
    capture(digit, "first"),
    capture(
      manyWithJoin(map(seqC(optional(char("_")), capture(digit, "d")), (g: { d: string }) => g.d)),
      "rest",
    ),
  ),
  (r: { first: string; rest: string }) => `${r.first}${r.rest}`,
);

/** `.5` — the dot must be followed by digits, which is what stops `1.2.3` after
 *  `1.2` instead of swallowing the whole run. */
const fractionPart: Parser<string> = map(
  seqC(char("."), capture(digitRun, "digits")),
  (r: { digits: string }) => `.${r.digits}`,
);

/** Digits with an optional fraction (`3`, `3.5`), or a bare fraction (`.5`). */
const numberMagnitude: Parser<string> = or(
  map(
    seqC(capture(digitRun, "whole"), capture(optional(fractionPart), "fraction")),
    (r: { whole: string; fraction: string | null }) => `${r.whole}${r.fraction ?? ""}`,
  ),
  fractionPart,
);

export const numberParser: Parser<NumberLiteral> = label(
  "a number",
  map(
    seqC(capture(optional(char("-")), "sign"), capture(numberMagnitude, "magnitude")),
    (r: { sign: string | null; magnitude: string }) => ({
      type: "number" as const,
      value: `${r.sign ?? ""}${r.magnitude}`.replace(/_/g, ""),
    }),
  ),
);

// --- Unit literal parser ---
const TIME_MULTIPLIERS: Record<TimeUnitLiteral["unit"], number> = {
  ms: 1,
  s: 1000,
  m: 60000,
  h: 3600000,
  d: 86400000,
  w: 604800000,
};

const timeSuffix = or(str("ms"), str("s"), str("m"), str("h"), str("d"), str("w"));

const timeUnitParser: Parser<UnitLiteral> = label(
  "a time unit literal",
  (input: string): ParserResult<UnitLiteral> => {
    const parser = seqC(
      set("type", "unitLiteral"),
      set("dimension", "time"),
      capture(numberMagnitude, "value"),
      capture(timeSuffix, "unit"),
    );
    const result = parser(input);
    if (!result.success) return result;
    const { value, unit } = result.result;
    return success(
      {
        ...result.result,
        canonicalValue: Math.round(
          parseFloat(value) * TIME_MULTIPLIERS[unit as TimeUnitLiteral["unit"]],
        ),
      } as UnitLiteral,
      result.rest,
    );
  },
);

const costUnitParser: Parser<UnitLiteral> = label(
  "a cost unit literal",
  (input: string): ParserResult<UnitLiteral> => {
    const parser = seqC(
      set("type", "unitLiteral"),
      set("dimension", "cost"),
      set("unit", "$"),
      char("$"),
      capture(numberMagnitude, "value"),
    );
    const result = parser(input);
    if (!result.success) return result;
    return success(
      {
        ...result.result,
        canonicalValue: parseFloat(result.result.value),
      } as UnitLiteral,
      result.rest,
    );
  },
);

const BYTE_MULTIPLIERS: Record<ByteUnitLiteral["unit"], number> = {
  b: 1,
  kb: 1024,
  mb: 1024 * 1024,
  gb: 1024 * 1024 * 1024,
};

// Order matters — longest match first so "mb" matches before "b"
const byteSuffix = or(istr("kb"), istr("mb"), istr("gb"), istr("b"));

const byteUnitParser: Parser<UnitLiteral> = label(
  "a byte unit literal",
  (input: string): ParserResult<UnitLiteral> => {
    const parser = seqC(
      set("type", "unitLiteral"),
      set("dimension", "bytes"),
      capture(numberMagnitude, "value"),
      capture(byteSuffix, "unit"),
    );
    const result = parser(input);
    if (!result.success) return result;
    const { value, unit } = result.result;
    const normalizedUnit = unit.toLowerCase() as ByteUnitLiteral["unit"];
    return success(
      {
        ...result.result,
        canonicalValue: Math.round(parseFloat(value) * BYTE_MULTIPLIERS[normalizedUnit]),
      } as UnitLiteral,
      result.rest,
    );
  },
);

export const unitLiteralParser: Parser<UnitLiteral> = label(
  "a unit literal",
  // Order matters: byteUnitParser before timeUnitParser so "1kb" doesn't match
  // as time "1k" (which would fail anyway, but more importantly "5mb" matches
  // as bytes rather than as time "5m" with leftover "b").
  or(costUnitParser, byteUnitParser, timeUnitParser),
);

export const regexLiteralParser: Parser<RegexLiteral> = label(
  "a regex",
  (input: string): ParserResult<RegexLiteral> => {
    const parser = seqC(
      set("type", "regex"),
      str("re/"),
      capture(many1WithJoin(or(str("\\/"), noneOf("/\n"))), "pattern"),
      char("/"),
      capture(manyWithJoin(oneOf("dgimsuy")), "flags"),
    );
    return parser(input);
  },
);

// `_stringParser` is written as a plain function (rather than `seqC`) so it
// can capture the opening delimiter and require the *same* character to
// close. This is what allows the other quote characters to appear unescaped
// inside the string — e.g. backticks and single quotes inside `"…"`, etc.
//
// `simpleStringParser` (no interpolation) just reuses tarsec's `quotedString`
// (which already enforces matching open/close delimiters and supports `"`,
// `'`, and `` ` `` natively). We capture the opening char before delegating
// so the returned node remembers which delimiter the user wrote.
export const simpleStringParser: Parser<StringLiteral> = (input: string) => {
  const first = input[0];
  if (first !== '"' && first !== "'" && first !== "`") {
    return failure(`expected '"', "'", or '\`'`, input);
  }
  const delim = first as '"' | "'" | "`";
  return map(quotedString, (s) => ({
    type: "string" as const,
    segments: [{ type: "text" as const, value: s.slice(1, -1) }],
    delimiter: delim,
  }))(input);
};

// Identifier-only interpolation segment: accepts `${name}` where `name`
// is a plain identifier. Used in static tag-arg strings so users can
// embed a value-param identifier (e.g. `${divisor}`) without opening
// the door to arbitrary runtime expressions. Note: only value-param
// identifiers are actually supported end-to-end — top-level static
// consts are rejected later by `validateStringLiteral` and would crash
// at codegen, since tag strings are emitted where module-level Agency
// consts are not bound as plain JS names.
const staticInterpolationSegmentParser: Parser<InterpolationSegment> = withLoc((input: string) => {
  const parser = seqC(
    char("$"),
    char("{"),
    optionalSpaces,
    capture(variableNameParser, "expression"),
    optionalSpaces,
    char("}"),
  );
  const result = parser(input);
  if (!result.success) return result;
  return success(
    {
      type: "interpolation" as const,
      expression: result.result.expression,
    },
    result.rest,
  );
});

// String literal that allows identifier-only `${name}` interpolation but
// nothing else. Used by `staticTagArgParser` so e.g.
// `@jsonSchema({ description: "divisible by ${divisor}" })` is accepted
// when `divisor` is a value-param name on the surrounding alias, while
// `"${a + b}"`, `"${foo()}"`, `"${obj.field}"` are rejected by the
// parser before reaching the type checker / generator. Static const
// names are not supported here — see the comment on
// `staticInterpolationSegmentParser`.
export const staticInterpolatedStringParser: Parser<StringLiteral> = makeInterpolatedStringParser(
  staticInterpolationSegmentParser,
);

// Multi-line variant of `staticInterpolatedStringParser`. Same
// identifier-only interpolation rule for `${...}` slots, used inside
// `staticTagArgParser` so a tag arg can be a `"""..."""` literal.
export const staticMultiLineStringParser: Parser<MultiLineStringLiteral> = (input: string) => {
  const parser = seqC(
    set("type", "multiLineString"),
    str('"""'),
    capture(
      many(or(multiLineStringTextSegmentParser, staticInterpolationSegmentParser)),
      "segments",
    ),
    str('"""'),
  );
  const result = parser(input);
  if (result.success) {
    for (const seg of result.result.segments) {
      if (seg.type === "text") seg.value = stripSentinels(seg.value);
    }
  }
  return result;
};

// Build a string-literal parser that supports `"..."` / `` `...` ``
// delimiters, requires matching open/close delimiters, and accepts
// the given interpolation-segment parser inside `${...}` slots.
// Shared between the full `_stringParser` (any expression inside
// `${...}`) and `staticInterpolatedStringParser` (identifier-only).
function makeInterpolatedStringParser(
  segmentParser: Parser<InterpolationSegment>,
): Parser<StringLiteral> {
  return (input: string) => {
    const open = oneOf("\"'`")(input);
    if (!open.success) return open as ParserResult<StringLiteral>;
    const delim = open.result as '"' | "'" | "`";
    const segments = many(or(stringTextSegmentParserFor(delim), segmentParser))(open.rest);
    if (!segments.success) return segments as ParserResult<StringLiteral>;
    const close = char(delim)(segments.rest);
    if (!close.success) return failure(`expected closing ${delim}`, input);
    return success(
      { type: "string" as const, segments: segments.result, delimiter: delim },
      close.rest,
    );
  };
}

export const _stringParser: Parser<StringLiteral> = makeInterpolatedStringParser(
  interpolationSegmentParser,
);

export const stringParser: Parser<StringLiteral> = label("a string", (input: string) => {
  // Allow `_valueAccessParser` on the right of `+` so function calls and
  // chained accesses (`foo()`, `foo.bar`, `foo.bar()`, `foo[0]`) interpolate
  // correctly. Without this, `"hi" + foo()` would parse `"hi" + foo` as a
  // string with `foo` interpolated and leave `()` unparsed.
  //
  // `valueAccessParser`, not `_valueAccessParser`, so an `async` prefix is
  // read as part of the call. Otherwise `"got " + async f()` read `async`
  // as a variable and `f()` as a separate statement, and compiled. Read
  // this way, the flagged call is refused (AG1026), like `async` in any
  // other expression.
  const parser = sepBy1(
    plusSign,
    or(
      _stringParser,
      lazy(() => valueAccessParser),
    ),
  );
  const result = parser(input);
  if (!result.success) {
    return result;
  }

  const parsed = result.result;
  if (parsed.length === 1 && parsed[0].type !== "string") {
    return failure("Expected string literal", input);
  }

  const segments: (TextSegment | InterpolationSegment)[] = [];
  let delimiter: '"' | "'" | "`" | undefined;
  parsed.forEach((part) => {
    if (part.type === "string") {
      segments.push(...part.segments);
      // For `"a" + 'b' + ...`-style concatenation, keep the delimiter
      // of the first string piece. The formatter sees one merged
      // StringLiteral anyway, so we have to pick one.
      if (delimiter === undefined && part.delimiter !== undefined) {
        delimiter = part.delimiter;
      }
    } else {
      segments.push({
        type: "interpolation",
        expression: part as Expression,
      });
    }
  });
  for (const seg of segments) {
    if (seg.type === "text") seg.value = stripSentinels(seg.value);
  }
  return success(
    {
      type: "string" as const,
      segments,
      ...(delimiter !== undefined ? { delimiter } : {}),
    },
    result.rest,
  );
});

const multiLineStringParserFor =
  (delim: string): Parser<MultiLineStringLiteral> =>
  (input: string) => {
    const parser = seqC(
      set("type", "multiLineString"),
      str(delim),
      capture(
        many(or(multiLineStringTextSegmentParserFor(delim), interpolationSegmentParser)),
        "segments",
      ),
      str(delim),
    );
    const result = parser(input);
    if (result.success) {
      for (const seg of result.result.segments) {
        if (seg.type === "text") seg.value = stripSentinels(seg.value);
      }
    }
    return result;
  };

// Triple single-quotes are a second spelling of `"""`. Both build the same
// `multiLineString` node — the delimiter is not recorded — so `agency fmt`
// prints the canonical `"""`. Without this, a triple-single-quoted string
// parsed as an empty single-quoted string followed by stray statements, losing
// its contents silently.
export const multiLineStringParser: Parser<MultiLineStringLiteral> = or(
  multiLineStringParserFor('"""'),
  multiLineStringParserFor("'''"),
);

/** `undefined` written as a value, rewritten to `null`. See `nullParser` for
 *  why they are one value with two spellings. Used only from the expression
 *  atom, so binders and property names keep their own name. */
const undefinedAliasParser: Parser<VariableNameLiteral> = map(
  seqC(str("undefined"), not(varNameChar)),
  () => ({ type: "variableName" as const, value: "null" }),
);

/**
 * Refuses a name reserved for the compiler (`lib/reservedNames.ts`), and
 * returns null for any other name.
 *
 * It throws, because the expression builder discards a failure returned while
 * reading a right operand, and `1 + f(__ctx)` then reports "expected node
 * body". So do not try a parser that calls this at a position where a `__` name
 * is legal. `parseAgency` takes the message and position from the slot.
 */
function refuseReservedName(name: string, input: string): null {
  if (!isReservedInternalName(name)) {
    return null;
  }
  return refuseName(reservedInternalNameMessage(name), input);
}

function refuseName(message: string, input: string): never {
  const declined = committedFailure(message, input);
  getParseState().committedFailure = declined;
  throw new TarsecError(getDiagnostics(declined, input, declined.message));
}

/**
 * Refuses `raise` or `interrupt` as the name of something that is called,
 * and returns null for any other name. `raise(...)` and `interrupt(...)` are
 * always interrupts, so a function with either name would be declared and
 * never called.
 */
function refuseInterruptKeywordName(name: string, input: string): null {
  if (!RESERVED_EFFECT_WORDS.includes(name)) {
    return null;
  }
  return refuseName(INTERRUPT_KEYWORD_AS_NAME_MESSAGE(name), input);
}

/**
 * The name a `def`, a `node`, an import, or a re-export gives to something
 * that is called.
 *
 * A variable or a parameter is not checked, because handlers are written
 * `with (interrupt) { ... }`. That leaves one case open: a variable or a
 * parameter named `raise` that holds a function. `raise("hi")` raises an
 * interrupt and does not call it.
 */
const callableNameParser: Parser<string> = (input: string) => {
  const result = identifierParser(input);
  if (!result.success) {
    return result;
  }
  return refuseInterruptKeywordName(result.result, input) ?? result;
};

/**
 * A name other than a variable in an expression: a function, type, parameter,
 * import, or loop variable. Use this, not a bare `many1WithJoin(varNameChar)`.
 * Object keys and property names after a dot are not variables and stay
 * unchecked.
 */
export const identifierParser: Parser<string> = (input: string) => {
  const result = many1WithJoin(varNameChar)(input);
  if (!result.success) {
    return result;
  }
  return refuseReservedName(result.result, input) ?? result;
};

/** An identifier with no reserved-name check: a property name after a dot, or
 *  a hole name. Everything else reads a name through `variableNameParser`. */
export const anyVariableNameParser: Parser<VariableNameLiteral> = label(
  "an identifier",
  memo("anyVariableNameParser", (input: string) => {
    const parser = seq(
      [
        set("type", "variableName"),
        capture(or(letter, char("_")), "init"),
        capture(manyWithJoin(varNameChar), "value"),
      ],
      (_, captures) => {
        return {
          type: "variableName" as const,
          value: `${captures.init}${captures.value}`,
        };
      },
    );

    return parser(input);
  }),
);

export const variableNameParser: Parser<VariableNameLiteral> = (input: string) => {
  const result = anyVariableNameParser(input);
  if (!result.success) {
    return result;
  }
  return refuseReservedName(result.result.value, input) ?? result;
};

/** A quoted hole name (`#"field-name"`): any characters except whitespace
 *  and the quote. The quotes are around the NAME only — quoting changes
 *  neither the sort nor what may fill the hole. */
const quotedHoleNameParser: Parser<string> = map(
  seqC(char('"'), capture(many1WithJoin(noneOf(' \t\n\r"')), "quoted"), char('"')),
  (r: unknown) => (r as { quoted: string }).quoted,
);

/** A template hole: `#name`, `#...name` (splice), `#"quoted name"`, each
 *  optionally `: type`. No whitespace is allowed between `#` and the name —
 *  that is what makes `# prompt` fail. Produces sort "expr";
 *  position-specific wrappers override the sort. */
export const holeParser: Parser<Hole> = label(
  "a hole",
  memo(
    "holeParser",
    withLoc((input: string) => {
      const parser = seqC(
        char("#"),
        capture(optional(str("...")), "splice"),
        capture(
          or(
            quotedHoleNameParser,
            map(anyVariableNameParser, (name) => name.value),
          ),
          "name",
        ),
        optional(
          captureCaptures(
            seqC(
              optionalSpaces,
              char(":"),
              optionalSpaces,
              capture(
                lazy(() => variableTypeParser),
                "typeAnnotation",
              ),
            ),
          ),
        ),
      );
      const result = parser(input);
      if (!result.success) return result;
      const captures = result.result as unknown as {
        name: string;
        splice: string | null;
        typeAnnotation?: VariableType;
      };
      return success(
        {
          type: "hole" as const,
          name: captures.name,
          sort: "expr" as const,
          splice: !!captures.splice,
          ...(captures.typeAnnotation !== undefined
            ? { typeAnnotation: captures.typeAnnotation }
            : {}),
        } as Hole,
        result.rest,
      );
    }),
  ),
);

/** An expression-position hole: splices are rejected here because a splice
 *  expands to a sequence, which is meaningless where one value is needed.
 *  Argument lists, statements, and top level get their own wiring. */
export const exprHoleParser: Parser<Hole> = (input: string) => {
  const result = holeParser(input);
  if (!result.success) return result;
  if (result.result.splice) {
    return failure("a splice cannot appear in expression position", input);
  }
  return result;
};

/** An argument-list splice (`f(#...args)`). Non-splice holes reach argument
 *  lists through the expression parser; this alternative exists because the
 *  expression path deliberately rejects splices. */
export const spliceHoleParser: Parser<Hole> = (input: string) => {
  const result = holeParser(input);
  if (!result.success) return result;
  if (!result.result.splice) {
    return failure("expected a splice hole", input);
  }
  return result;
};

/** The tie-break rule: a bare hole occupying an entire statement has sort
 *  "statements"; a hole inside a larger expression keeps sort "expr". The
 *  boundary check is what stops this parser from eating the `#a` prefix of
 *  an expression statement like `#a + 1`. */
export const statementHoleParser: Parser<Hole> = memo("statementHoleParser", (input: string) => {
  const result = holeParser(input);
  if (!result.success) return result;
  const ws = optionalSpaces(result.rest);
  const after = ws.success ? ws.rest : result.rest;
  const atStatementEnd =
    after === "" ||
    after.startsWith("\n") ||
    after.startsWith("\r") ||
    after.startsWith("}") ||
    after.startsWith("//") ||
    // A blank line following the hole arrives as the sentinel, not "\n"
    // (replaceBlankLines runs before parsing).
    after.startsWith(BLANK_LINE_SENTINEL);
  if (!atStatementEnd) {
    return failure("a statement hole must occupy the whole statement", input);
  }
  return success({ ...result.result, sort: "statements" as const }, result.rest);
});

export const identifierHoleParser: Parser<Hole> = memo("identifierHoleParser", (input: string) => {
  const result = holeParser(input);
  if (!result.success) return result;
  // A name position holds exactly one name; a splice has no meaning
  // here. Rejecting at parse time keeps fill's identifier branch total
  // (a splice flag reaching it would otherwise be silently dropped).
  if (result.result.splice) {
    return failure("a splice cannot appear in a name position", input);
  }
  return success({ ...result.result, sort: "identifier" as const }, result.rest);
});

export const declHoleParser: Parser<Hole> = memo(
  "declHoleParser",
  map(
    lazy(() => holeParser),
    (hole) => ({ ...hole, sort: "decl" as const }),
  ),
);

/** A top-level hole is a decl hole: it stands for whole declarations
 *  (functions, nodes, types, imports). Reuses statementHoleParser's
 *  whole-statement boundary check so `#a + 1` at top level stays an
 *  expression statement. */
export const topLevelHoleParser: Parser<Hole> = memo("topLevelHoleParser", (input: string) => {
  const result = statementHoleParser(input);
  if (!result.success) return result;
  return success({ ...result.result, sort: "decl" as const }, result.rest);
});

/** A declaration-name position (`def #name(`, `node #name(`): the hole plus
 *  any trailing spaces before the paren the surrounding parser expects. */
const declNameHoleParser: Parser<Hole> = map(
  seqC(
    capture(
      lazy(() => identifierHoleParser),
      "hole",
    ),
    optionalSpaces,
  ),
  (r: unknown) => (r as { hole: Hole }).hole,
);

// The modifiers that may precede `def`, in any order, each at most once.
// A table looped to fixpoint keeps this order-independent and makes a new
// modifier a one-word addition to FUNCTION_MARKER_KEYWORDS.
const FUNCTION_MODIFIER_KEYWORDS = ["export", ...FUNCTION_MARKER_KEYWORDS] as const;
type FunctionModifierKeyword = (typeof FUNCTION_MODIFIER_KEYWORDS)[number];

// The modifiers that may precede `node`.
const NODE_MODIFIER_KEYWORDS = ["export", "public"] as const;
type NodeModifierKeyword = (typeof NODE_MODIFIER_KEYWORDS)[number];

/** A declaration name: an identifier hole or a raw name. When the input
 *  starts with `#` there is NO raw-name fallback — otherwise a rejected
 *  hole form (`def #...name`) would be swallowed as the literal string
 *  "#...name" instead of failing the parse.
 *
 *  A raw name runs up to `(`, so it is checked for whitespace here. Once
 *  `def NAME` has been read the construct is unambiguous, so the failure
 *  is committed: an enclosing `or(...)` would otherwise report something
 *  unrelated. `modifiers` lists the words that may precede `keyword`, so
 *  `def handoff foo(` gets the message that names the right order. */
const declNameParserFor = (
  keyword: "def" | "node",
  modifiers: readonly string[],
): Parser<string | Hole> => {
  return (input: string) => {
    if (input.startsWith("#")) {
      return declNameHoleParser(input) as ParserResult<string | Hole>;
    }
    const raw = many1Till(char("("))(input);
    if (!raw.success) {
      return raw as ParserResult<string | Hole>;
    }
    const name = raw.result.trimEnd();
    const words = name.split(/\s+/);
    if (words.length === 1) {
      return (
        refuseReservedName(name, input) ??
        refuseInterruptKeywordName(name, input) ?? { ...raw, result: name }
      );
    }
    // Only `def handoff foo(` earns the reorder hint. With three or more
    // words the suggested line would itself still hold a spaced name.
    const isMisplacedModifier = words.length === 2 && modifiers.includes(words[0]);
    const message = isMisplacedModifier
      ? MODIFIER_AFTER_KEYWORD_MESSAGE(words[0], keyword, words[1])
      : DECL_NAME_SPACES_MESSAGE(keyword, name);
    const declined = committedFailure(message, input);
    getParseState().committedFailure = declined;
    return declined as ParserResult<string | Hole>;
  };
};

const defNameParser = declNameParserFor("def", FUNCTION_MODIFIER_KEYWORDS);
const nodeNameParser = declNameParserFor("node", NODE_MODIFIER_KEYWORDS);

export const booleanParser: Parser<BooleanLiteral> = label(
  "a boolean",
  (input: string): ParserResult<BooleanLiteral> => {
    const parser = seqC(
      set("type", "boolean"),
      capture(
        or(
          map(str("true"), () => true),
          map(str("false"), () => false),
        ),
        "value",
      ),
    );
    return parser(input);
  },
);

// `undefined` is a second spelling of `null`, not a second value. Agency has
// exactly one nothing-value (docs/dev/language/null-and-undefined.md); the *type*
// `undefined` has always normalized to `null`, and accepting the literal makes
// the value side agree. `agency fmt` prints `null`.
//
// Both spellings need the word boundary: without it `nullThing` is consumed as
// `null` with `Thing` stranded, the same hazard the primitive types have.
export const nullParser: Parser<NullLiteral> = label(
  "null",
  seqC(set("type", "null"), or(str("null"), str("undefined")), not(varNameChar)),
);

export const literalParser: Parser<Literal> = memo(
  "literalParser",
  or(
    nullParser,
    booleanParser,
    unitLiteralParser,
    numberParser,
    multiLineStringParser,
    stringParser,
    variableNameParser,
  ),
);

export const literalParserNoVarName: Parser<Literal> = or(
  nullParser,
  booleanParser,
  unitLiteralParser,
  numberParser,
  multiLineStringParser,
  stringParser,
);

// no string concat, no prompt strings
export function simpleLiteralParser(input: string): ParserResult<Literal> {
  const parser = or(
    booleanParser,
    unitLiteralParser,
    numberParser,
    _stringParser,
    variableNameParser,
  );
  return parser(input);
}

// =============================================================================
// typeHints.ts
// =============================================================================

export const primitiveTypeParser: Parser<PrimitiveType> = memo(
  "primitiveTypeParser",
  map(
    seqC(
      set("type", "primitiveType"),
      capture(
        or(
          str("number"),
          str("string"),
          str("boolean"),
          // TypeScript's boxed-object spellings. Accepted because models reach
          // for them; normalized below so the AST only ever holds the
          // lowercase primitive.
          str("Number"),
          str("String"),
          str("Boolean"),
          str("undefined"),
          str("void"),
          str("null"),
          str("any"),
          str("unknown"),
          str("object"),
          str("function"),
          str("regex"),
          str("never"),
        ),
        "value",
      ),
      // A primitive name must be a whole word. Without this, `str("Number")`
      // matches the front of a type reference like `NumberInRange` and strands
      // the rest. The lowercase names have the same hazard (`stringify`); the
      // capitalized ones just make it far likelier, since PascalCase type names
      // routinely start with these words.
      not(varNameChar),
    ),
    // Nullish unification: `undefined` is accepted (e.g. from imported TS type
    // annotations) but normalized to `null` at parse time, so the stored AST
    // never contains an `undefined` primitive. The *value* `undefined` is
    // likewise a spelling of `null` — see `nullParser`. The capitalized
    // TypeScript spellings normalize the same way.
    // See docs/dev/language/null-and-undefined.md.
    (r: PrimitiveType) => {
      const normalized: Record<string, string> = {
        undefined: "null",
        Number: "number",
        String: "string",
        Boolean: "boolean",
      };
      const value = normalized[r.value];
      return value ? { ...r, value } : r;
    },
  ),
);

/**
 * Shared `(arg1, arg2, ...)` value-arg suffix parser. Used by both
 * `typeAliasVariableParser` (e.g. `Age(18)`) and `genericTypeParser`
 * (e.g. `BoundedList<string>(3)`). Each arg is restricted to the
 * statically-known subset enforced by `staticTagArgParser`.
 *
 * Defined as a lazy reference so it can be used by parsers that appear
 * earlier in the file than `staticTagArgParser` itself.
 */
const optionalValueArgsParser = optional(
  captureCaptures(
    seqC(
      char("("),
      optionalSpaces,
      capture(
        sepBy(
          seqR(optionalSpaces, char(","), optionalSpaces),
          lazy(() => staticTagArgParser),
        ),
        "valueArgs",
      ),
      optionalSpaces,
      char(")"),
    ),
  ),
);

export const typeAliasVariableParser: Parser<TypeAliasVariable> = memo(
  "typeAliasVariableParser",
  (input: string): ParserResult<TypeAliasVariable> => {
    const parser = seqC(
      set("type", "typeAliasVariable"),
      capture(identifierParser, "aliasName"),
      optionalValueArgsParser,
    );
    return parser(input);
  },
);

/**
 * `(T)` — a parenthesized type expression. Lets users write things like
 * `(name | serving_size)[]` or `(string | number)[]` where the union
 * needs to be grouped before the array suffix can apply.
 */
export const parenthesizedTypeParser: Parser<VariableType> = memo(
  "parenthesizedTypeParser",
  map(
    seqC(
      char("("),
      optionalSpaces,
      capture(
        lazy(() => variableTypeParser),
        "inner",
      ),
      optionalSpaces,
      char(")"),
    ),
    (result) => result.inner,
  ),
);

// The shared base for postfix type expressions (`T[]` arrays and
// `T["key"]` indexed access). Extracted from arrayTypeParser so keyof can
// reuse it with a different suffix arity — see postfixOperandParser.
// Constructed per call (not at module scope): several members are
// declared later in this file, exactly like the original arrayTypeParser
// which built its or() inside the function body.
const typePostfixBase: Parser<VariableType> = (input: string) =>
  or(
    parenthesizedTypeParser,
    objectTypeParser,
    lazy(() => resultTypeParser),
    lazy(() => angleBracketsArrayTypeParser),
    lazy(() => genericTypeParser),
    primitiveTypeParser,
    typeAliasVariableParser,
  )(input);

/**
 * A postfix type suffix: `[]` wraps an array, `[<type>]` wraps an
 * indexed access. Index brackets tolerate inner whitespace
 * (`User[ "name" ]`), matching TypeScript; the bare `[]` array suffix
 * stays space-intolerant, matching its old behavior.
 */
type TypeSuffix = { suffix: "array" } | { suffix: "index"; index: VariableType };

const typeSuffixParser: Parser<TypeSuffix> = or(
  map(str("[]"), (): TypeSuffix => ({ suffix: "array" })),
  map(
    seqC(
      char("["),
      optionalSpaces,
      capture(
        lazy(() => variableTypeParser),
        "index",
      ),
      optionalSpaces,
      char("]"),
    ),
    ({ index }): TypeSuffix => ({ suffix: "index", index }),
  ),
);

/** Fold suffixes onto a base type, left to right. */
function applyTypeSuffixes(base: VariableType, suffixes: TypeSuffix[]): VariableType {
  return suffixes.reduce<VariableType>(
    (current, s) =>
      s.suffix === "array"
        ? { type: "arrayType", elementType: current }
        : { type: "indexedAccessType", objectType: current, index: s.index },
    base,
  );
}

/**
 * Base + AT LEAST ONE suffix. As an or-chain member this parser must
 * FAIL on a bare base (exactly like the old `count(str("[]"))`, which
 * failed on zero matches), so bare types fall through to later
 * alternatives. A zero-suffix variant in the or-chain would greedily
 * match `keyof` as a plain identifier and break every keyof annotation,
 * because or() commits to the first success.
 *
 * The name is historical: with index suffixes in the grammar, the
 * top-level result may be an IndexedAccessType (`User["name"]`), so the
 * declared type is Parser<VariableType>.
 */
export const arrayTypeParser: Parser<VariableType> = trace(
  "arrayTypeParser",
  map(
    seqC(capture(typePostfixBase, "base"), capture(many1(typeSuffixParser), "suffixes")),
    ({ base, suffixes }) => applyTypeSuffixes(base, suffixes),
  ),
);

/**
 * Base + ZERO OR MORE suffixes. Only keyofTypeParser consumes this, so
 * its bare-match greediness leaks nowhere: `keyof User`, `keyof User[]`,
 * and `keyof User["a"]` all bind the full postfix expression.
 */
const postfixOperandParser: Parser<VariableType> = map(
  seqC(capture(typePostfixBase, "base"), capture(many(typeSuffixParser), "suffixes")),
  ({ base, suffixes }) => applyTypeSuffixes(base, suffixes),
);

/**
 * `keyof T` — prefix operator producing a KeyofType node. Binds to the
 * full postfix expression that follows: `keyof User["address"]` means
 * keyof (User["address"]) and `keyof User[]` means keyof (User[]).
 * Union binds looser (the union parser splits on `|` before items
 * parse), so `keyof A | keyof B` is a union of two keyofs.
 *
 * The whitespace after the keyword is REQUIRED and load-bearing: it is
 * the keyword boundary that lets `keyofish` parse as a plain
 * identifier. Do not make it optional.
 */
export const keyofTypeParser: Parser<KeyofType> = memo(
  "keyofTypeParser",
  seqC(
    set("type", "keyofType"),
    str("keyof"),
    spaces,
    capture(
      lazy(() => postfixOperandParser),
      "operand",
    ),
  ),
);
export const angleBracketsArrayTypeParser: Parser<ArrayType> = memo(
  "angleBracketsArrayTypeParser",
  seqC(
    set("type", "arrayType"),
    str("array"),
    char("<"),
    captureCaptures(
      parseError(
        "expected a type name followed by `>`, e.g. `array<string>`",
        capture(or(primitiveTypeParser, typeAliasVariableParser), "elementType"),
        char(">"),
      ),
    ),
  ),
);

export const stringLiteralTypeParser: Parser<StringLiteralType> = memo(
  "stringLiteralTypeParser",
  seqC(
    set("type", "stringLiteralType"),
    char('"'),
    capture(many1Till(char('"')), "value"),
    char('"'),
  ),
);

export const numberLiteralTypeParser: Parser<NumberLiteralType> = memo(
  "numberLiteralTypeParser",
  seqC(
    set("type", "numberLiteralType"),
    capture(
      map(many1WithJoin(or(char("-"), char("."), char("_"), digit)), (v) => v.replace(/_/g, "")),
      "value",
    ),
  ),
);

export const booleanLiteralTypeParser: Parser<BooleanLiteralType> = memo(
  "booleanLiteralTypeParser",
  seqC(set("type", "booleanLiteralType"), capture(or(str("true"), str("false")), "value")),
);

export const objectPropertyDelimiter = seqR(optionalSpaces, oneOf(",;\n"), optionalSpacesOrNewline);

export const objectPropertyParser: Parser<ObjectProperty> = memo(
  "objectPropertyParser",
  (input: string): ParserResult<ObjectProperty> => {
    const parser = seqC(
      capture(many1WithJoin(varNameChar), "key"),
      optionalSpaces,
      capture(optional(char("?")), "isOptional"),
      char(":"),
      optionalSpaces,
      capture(variableTypeParser, "value"),
    );
    const result = parser(input);
    if (!result.success) {
      return result;
    }
    const { key, isOptional, value } = result.result;
    if (!isOptional) {
      return success(
        {
          key,
          value,
        },
        result.rest,
      );
    }

    if (value.type === "unionType") {
      // If it's already a union, just add null to the list of types
      return success(
        {
          key,
          value: {
            type: "unionType",
            types: [...value.types, { type: "primitiveType", value: "null" }],
          },
        },
        result.rest,
      );
    }

    // If it's not a union, create a new union with the original type and null
    return success(
      {
        key,
        value: {
          type: "unionType",
          types: [value, { type: "primitiveType", value: "null" }],
        },
      },
      result.rest,
    );
  },
);

/**
 * Parses one or more `@tag(...)` lines, then a property, attaching the
 * tags to that property's `tags` field. Used inside `objectTypeParser`
 * so users can write:
 *
 *     type User = {
 *       @validate(isEmail)
 *       @jsonSchema({ format: "email" })
 *       email: string
 *     }
 */
export const taggedObjectPropertyParser: Parser<ObjectProperty> = memo(
  "taggedObjectPropertyParser",
  (input: string): ParserResult<ObjectProperty> => {
    const parser = seqC(
      capture(
        many1(seqC(captureCaptures(lazy(() => tagParser)), optionalSpacesOrNewline)),
        "tagWrappers",
      ),
      capture(
        lazy(() => objectPropertyParser),
        "prop",
      ),
    );
    const result = parser(input);
    if (!result.success) return result;
    const tags = (result.result.tagWrappers as Array<any>).map((w) => ({
      type: "tag",
      name: w.name,
      arguments: w.arguments,
      loc: w.loc,
    })) as Tag[];
    return success({ ...(result.result.prop as ObjectProperty), tags }, result.rest);
  },
);

// -----------------------------------------------------------------------------
// Shared trivia handling for `{ ... }` / `[ ... ]` bodies.
//
// Object types, object literals, and array literals all allow blank lines and
// `//` / `/* */` comments interleaved between their members. Each body is
// parsed as `many(or(triviaEntry, itemEntry(...)))`, producing a flat list of
// tagged entries that `partitionTrivia` folds into the item array plus
// anchor-indexed trivia. These are parse-time tagging types, not AST nodes.
// -----------------------------------------------------------------------------

type ItemEntry<T> = {
  kind: "item";
  item: T;
  trailingComment?: LineComment;
};
type TriviaEntry = { kind: "trivia"; node: TriviaNode };
type InterleavedEntry<T> = ItemEntry<T> | TriviaEntry;

// One trivia entry (blank line / line comment / block comment) plus any
// trailing whitespace so the cursor lands on the next member. `set` tags it
// so `partitionTrivia` can distinguish it — no manual result unwrapping.
// `multiLineCommentParser` does NOT eat its trailing newline, which the
// trailing `optionalSpacesOrNewline` handles so `many(...)` keeps progressing.
/** One comment/blank-line unit, shared between triviaEntry (which
 *  captures it) and literalDelimiter's trailing-position lookahead
 *  (which only scans past it). */
const literalTrivia = or(blankLineParser, commentParser, multiLineCommentParser);

const triviaEntry: Parser<TriviaEntry> = seqC(
  set("kind", "trivia"),
  capture(literalTrivia, "node"),
  optionalSpacesOrNewline,
) as Parser<TriviaEntry>;

/** A `//` comment plus the layout that ends its line, for the list item it
 *  follows. Unlike the complete-construct case, the list's own `many(...)`
 *  loop does not consume that layout, so the entry must. */
const trailingLineCommentEntry: Parser<LineComment> = map(
  seqC(optionalSpaces, capture(lineCommentCore, "comment"), optionalSpacesOrNewline),
  (result: { comment: LineComment }) => result.comment,
);

// Wrap an item parser as a tagged `{ kind: "item", item }` entry, consuming
// the trailing delimiter (`delimiter`) after it. A `//` comment is attached
// only when the item AND its delimiter stayed on one line, so
// `first, \n // about second` still belongs to `second`.
const itemEntryAfterDelimiter =
  <T>(itemParser: Parser<T>, delimiter: Parser<unknown>): Parser<ItemEntry<T>> =>
  (input: string): ParserResult<ItemEntry<T>> => {
    const item = itemParser(input);
    if (!item.success) {
      return item as ParserResult<ItemEntry<T>>;
    }

    const separated = delimiter(item.rest);
    if (!separated.success) {
      return separated as ParserResult<ItemEntry<T>>;
    }

    if (spanCrossesLine(item.rest, separated.rest)) {
      return success({ kind: "item", item: item.result }, separated.rest);
    }

    const comment = trailingLineCommentEntry(separated.rest);
    if (!comment.success) {
      return success({ kind: "item", item: item.result }, separated.rest);
    }

    return success(
      { kind: "item", item: item.result, trailingComment: comment.result },
      comment.rest,
    );
  };

/** Object-TYPE members, where a newline is itself a legal delimiter. Both
 *  `property // comment` (comment before the newline delimiter) and
 *  `property, // comment` (comment after a punctuation delimiter) are
 *  legal, so this policy tries the comment on both sides. */
const objectMemberEntry =
  <T>(itemParser: Parser<T>, delimiter: Parser<unknown>): Parser<ItemEntry<T>> =>
  (input: string): ParserResult<ItemEntry<T>> => {
    const item = itemParser(input);
    if (!item.success) {
      return item as ParserResult<ItemEntry<T>>;
    }

    const beforeDelimiter = consumedLineEnding(input, item.rest)
      ? failure("item ended on a later line", item.rest)
      : trailingLineCommentEntry(item.rest);
    if (beforeDelimiter.success) {
      const separated = delimiter(beforeDelimiter.rest);
      if (!separated.success) {
        return separated as ParserResult<ItemEntry<T>>;
      }
      return success(
        {
          kind: "item",
          item: item.result,
          trailingComment: beforeDelimiter.result,
        },
        separated.rest,
      );
    }

    const separated = delimiter(item.rest);
    if (!separated.success) {
      return separated as ParserResult<ItemEntry<T>>;
    }

    if (consumedLineEnding(input, item.rest) || spanCrossesLine(item.rest, separated.rest)) {
      return success({ kind: "item", item: item.result }, separated.rest);
    }

    const afterDelimiter = trailingLineCommentEntry(separated.rest);
    if (!afterDelimiter.success) {
      return success({ kind: "item", item: item.result }, separated.rest);
    }

    return success(
      {
        kind: "item",
        item: item.result,
        trailingComment: afterDelimiter.result,
      },
      afterDelimiter.rest,
    );
  };

// Fold an interleaved item/trivia list into the item array plus anchor-indexed
// trivia. Before-trivia is anchored to the index of the item it precedes, and
// trivia after the last item is anchored at `items.length`; a trailing comment
// is anchored to the item it follows. The one place these rules live.
function partitionTrivia<T>(entries: InterleavedEntry<T>[]): ParsedList<T> {
  const items: T[] = [];
  const trivia: ListTrivia[] = [];
  let pending: TriviaNode[] = [];

  for (const entry of entries) {
    if (entry.kind === "trivia") {
      pending.push(entry.node);
      continue;
    }

    if (pending.length > 0) {
      trivia.push({ anchorIndex: items.length, comments: pending });
      pending = [];
    }

    items.push(entry.item);
    if (entry.trailingComment) {
      trivia.push({
        anchorIndex: items.length - 1,
        placement: "trailing",
        comments: [entry.trailingComment],
      });
    }
  }

  if (pending.length > 0) {
    trivia.push({ anchorIndex: items.length, comments: pending });
  }

  return trivia.length > 0 ? { items, trivia } : { items };
}

/** What a particular comma list allows. Stated per call site rather than
 *  inferred, because these differ across the grammar and getting one wrong
 *  silently widens what the language accepts: `import { a, b }` permits a
 *  trailing comma while `import node { a, b }` and every destructuring
 *  pattern reject one. */
type CommaListPolicy = {
  closer: string;
  cardinality: "zero-or-more" | "one-or-more";
  trailingComma: "allow" | "reject";
};

/** Look ahead past trivia to the closer, without consuming anything. */
const closerAhead = (closer: string) =>
  peek(
    seqR(optionalSpacesOrNewline, many(seqR(literalTrivia, optionalSpacesOrNewline)), char(closer)),
  );

/** The separator between two items. In `reject` mode a comma must be
 *  followed by another item, so `[a, b,]` fails rather than quietly
 *  dropping the empty slot. */
function commaListDelimiter(policy: CommaListPolicy): Parser<unknown> {
  const ahead = closerAhead(policy.closer);
  const comma = policy.trailingComma === "allow" ? char(",") : seqR(char(","), not(ahead));
  return seqR(optionalSpacesOrNewline, or(comma, ahead), optionalSpacesOrNewline);
}

/** A comma-separated list that may span lines, with trivia between items.
 *  `policy.closer` is only looked at, never consumed: that is what lets the
 *  last item go without a comma while still requiring commas between items
 *  (#602). */
function commaDelimitedList<T>(
  itemParser: Parser<T>,
  policy: CommaListPolicy,
): Parser<ParsedList<T>> {
  const entries = many(
    or(triviaEntry, itemEntryAfterDelimiter(itemParser, commaListDelimiter(policy))),
  );
  return (input: string) => {
    const parsed = entries(input);
    if (!parsed.success) {
      return parsed as ParserResult<ParsedList<T>>;
    }
    const list = partitionTrivia(parsed.result as InterleavedEntry<T>[]);
    if (policy.cardinality === "one-or-more" && list.items.length === 0) {
      return failure("expected at least one item", input);
    }
    return success(list, parsed.rest);
  };
}

/** Every comma list's policy, named so a call site reads as a rule rather
 *  than as three anonymous arguments. Each one mirrors the grammar that
 *  site accepted before it moved onto the shared parser. */
const CALL_ARGUMENT_LIST: CommaListPolicy = {
  closer: ")",
  cardinality: "zero-or-more",
  trailingComma: "allow",
};

const NAMED_ARGUMENT_LIST: CommaListPolicy = {
  closer: ")",
  cardinality: "zero-or-more",
  trailingComma: "allow",
};

const IMPORT_NAME_LIST: CommaListPolicy = {
  closer: "}",
  cardinality: "one-or-more",
  trailingComma: "allow",
};

/** `import node { a, b }` never accepted a trailing comma, unlike the
 *  value-import list above. */
const IMPORT_NODE_LIST: CommaListPolicy = {
  closer: "}",
  cardinality: "one-or-more",
  trailingComma: "reject",
};

const EXPORT_NAME_LIST: CommaListPolicy = {
  closer: "}",
  cardinality: "one-or-more",
  trailingComma: "allow",
};

/** `with (first, second)`. */
const HANDLER_NAME_LIST: CommaListPolicy = {
  closer: ")",
  cardinality: "one-or-more",
  trailingComma: "allow",
};

const ARRAY_PATTERN_LIST: CommaListPolicy = {
  closer: "]",
  cardinality: "zero-or-more",
  trailingComma: "reject",
};

const OBJECT_PATTERN_LIST: CommaListPolicy = {
  closer: "}",
  cardinality: "zero-or-more",
  trailingComma: "reject",
};

/** `commaDelimitedList` shaped for `captureCaptures`: lifts the items and
 *  their trivia into the parent under the two given field names. */
function commaDelimitedListCaptures<T, ItemsKey extends string, TriviaKey extends string>(
  itemParser: Parser<T>,
  policy: CommaListPolicy,
  itemsKey: ItemsKey,
  triviaKey: TriviaKey,
): Parser<{ [K in ItemsKey]: T[] } & { [K in TriviaKey]?: ListTrivia[] }> {
  return map(
    commaDelimitedList(itemParser, policy),
    (parsed: ParsedList<T>) =>
      ({
        [itemsKey]: parsed.items,
        ...(parsed.trivia && { [triviaKey]: parsed.trivia }),
      }) as { [K in ItemsKey]: T[] } & { [K in TriviaKey]?: ListTrivia[] },
  );
}

/** Move trivia anchors from source order to the order a list will print in.
 *  `canonicalSourceIndexes[c]` is the source index of the item that ends up
 *  at canonical position `c`. A before-comment stays with the item it
 *  preceded and a trailing comment stays with the item it followed, so both
 *  travel when the formatter reorders (an inline block moving last, thread
 *  arguments taking canonical order). */
export function remapListTrivia(
  trivia: ListTrivia[] | undefined,
  canonicalSourceIndexes: number[],
): ListTrivia[] | undefined {
  if (!trivia) {
    return undefined;
  }

  const sourceItemCount = canonicalSourceIndexes.length;
  const sortedIndexes = [...canonicalSourceIndexes].sort((left, right) => left - right);
  const isPermutation = sortedIndexes.every(
    (sourceIndex, expectedIndex) => sourceIndex === expectedIndex,
  );
  if (!isPermutation) {
    throw new Error("canonical list order must contain every source item once");
  }

  const sourceToCanonical: (number | undefined)[] = [];
  canonicalSourceIndexes.forEach((sourceIndex, canonicalIndex) => {
    sourceToCanonical[sourceIndex] = canonicalIndex;
  });

  return trivia.map((entry) => {
    // The after-the-last-item anchor is not an item, so it does not move.
    if (!isTrailingListTrivia(entry) && entry.anchorIndex === sourceItemCount) {
      return entry;
    }
    const anchorIndex = sourceToCanonical[entry.anchorIndex];
    if (anchorIndex === undefined) {
      throw new Error(`list trivia has invalid source anchor ${entry.anchorIndex}`);
    }
    return { ...entry, anchorIndex };
  });
}

const objectMember = objectMemberEntry(
  or(taggedObjectPropertyParser, objectPropertyParser),
  optional(objectPropertyDelimiter),
);

export const objectTypeParser: Parser<ObjectType> = memo(
  "objectTypeParser",
  map(
    seqC(
      char("{"),
      optionalSpacesOrNewline,
      capture(many(or(triviaEntry, objectMember)), "entries"),
      optionalSpacesOrNewline,
      parseError(
        "Expected `}`. Did you forget to add a comma between object properties?",
        char("}"),
      ),
      optionalSpacesOrNewline,
    ),
    (r) => {
      const { items, trivia } = partitionTrivia(r.entries as InterleavedEntry<ObjectProperty>[]);
      const objectType: ObjectType = { type: "objectType", properties: items };
      if (trivia) {
        objectType.trivia = trivia;
      }
      return objectType;
    },
  ),
);

// The alternatives an intersection operand can be — the old
// unionItemParser members, with ONE deliberate reorder: arrayTypeParser
// (base + postfix suffixes) must run BEFORE objectTypeParser. The old
// object-first order was only safe because the union parser's >=2-member
// gate threw away single-member matches and fell through to
// variableTypeParser (which orders arrayType first); the intersection
// passthrough SUCCEEDS on single members, so an object-first chain would
// commit to a bare `{ n: string }` and strand the `[]` suffix of
// `{ n: string }[]` (found via stdlib/memory.agency failing to compile).
export const intersectionItemParser: Parser<VariableType> = memo(
  "intersectionItemParser",
  or(
    lazy(() => blockTypeParser),
    lazy(() => keyofTypeParser),
    arrayTypeParser,
    objectTypeParser,
    angleBracketsArrayTypeParser,
    lazy(() => resultTypeParser),
    lazy(() => genericTypeParser),
    stringLiteralTypeParser,
    numberLiteralTypeParser,
    booleanLiteralTypeParser,
    primitiveTypeParser,
    typeAliasVariableParser,
    parenthesizedTypeParser,
  ),
);

const ampersand = seqR(optionalSpacesOrNewline, str("&"), optionalSpacesOrNewline);

/**
 * One precedence level below union items: `&` binds tighter than `|`
 * and looser than postfix and keyof (all TS parity). A single member
 * passes through unchanged — no node — so this parser is safe as a
 * general alternative in variableTypeParser.
 */
export const intersectionTypeParser: Parser<VariableType> = map(
  sepBy1(ampersand, intersectionItemParser),
  (members): VariableType =>
    members.length === 1 ? members[0] : { type: "intersectionType", types: members },
);

// Union items are intersection EXPRESSIONS: this is what makes
// `A & B | C` parse as (A & B) | C.
export const unionItemParser: Parser<VariableType> = memo(
  "unionItemParser",
  intersectionTypeParser,
);

const pipe = seqR(optionalSpacesOrNewline, str("|"), optionalSpacesOrNewline);

export const _unionTypeParser: Parser<UnionType> = (input: string): ParserResult<UnionType> => {
  const parser = seqC(
    set("type", "unionType"),
    optional(pipe),
    capture(sepBy(pipe, unionItemParser), "types"),
  );
  const result = parser(input);

  // Union types must have at least 2 types (i.e., at least one "|")
  if (result.success && result.result.types.length < 2) {
    return {
      success: false,
      rest: input,
      message: "Union type must have at least 2 types",
    };
  }

  return result;
};

export const unionTypeParser: Parser<UnionType> = memo("unionTypeParser", _unionTypeParser);

// An item inside an effect-set literal `<...>`: a namespaced label
// (`std::read`) is unambiguously a literal effect → StringLiteralType. A
// bare identifier (`FsKinds`, `deploy`) is ambiguous at parse time — it may
// name an effect set (to spread) OR be a bare literal effect — so it is
// stored as a TypeAliasVariable and disambiguated later by
// `resolveEffectSet` (known set → spread; otherwise → literal effect).
// Effects are NOT required to be namespaced.
const effectSetItemParser: Parser<VariableType> = (input: string) => {
  const label = namespaceIdentifier(input);
  if (label.success) {
    return success(
      { type: "stringLiteralType", value: label.result } as StringLiteralType,
      label.rest,
    );
  }
  const bare = many1WithJoin(varNameChar)(input);
  if (!bare.success) return bare as ParserResult<VariableType>;
  return success(
    { type: "typeAliasVariable", aliasName: bare.result } as TypeAliasVariable,
    bare.rest,
  );
};

// Effect-set literal: `<std::read, std::write>`, `<>` (empty), `<*>` (any).
// `<*>` lowers to the `any` primitive; everything else to a flagged
// UnionType (possibly empty). Used by `effectSet` declarations and `raises`
// clauses, NOT added to the general type grammar.
export const effectSetLiteralParser: Parser<VariableType> = memo(
  "effectSetLiteralParser",
  (input: string): ParserResult<VariableType> => {
    const star = seqC(char("<"), optionalSpaces, char("*"), optionalSpaces, char(">"))(input);
    if (star.success) {
      return success({ type: "primitiveType", value: "any" } as PrimitiveType, star.rest);
    }
    const parser = seqC(
      char("<"),
      optionalSpaces,
      capture(sepBy(seqR(optionalSpaces, char(","), optionalSpaces), effectSetItemParser), "types"),
      optionalSpaces,
      char(">"),
    );
    const r = parser(input);
    if (!r.success) return r as ParserResult<VariableType>;
    return success(
      {
        type: "unionType",
        types: (r.result as any).types,
        isEffectSet: true,
      } as UnionType,
      r.rest,
    );
  },
);

// Block type: () -> string, (number) -> any, (string, number) -> boolean
// Params may be named or unnamed: (userMsg: string) -> string, (string) -> string.
// Both `->` (preferred, matches inline-block lambda syntax) and `=>` (legacy)
// are accepted; the formatter rewrites `=>` to `->` on next save.
const blockTypeParam: Parser<{ name: string; typeAnnotation: VariableType }> = or(
  // Named param: `ident : type`. Try this alternative first — once we
  // see `ident :` we're committed (no other grammar produces that shape
  // inside a block-type param list). `seqC` + `capture` already yields
  // `{ name, typeAnnotation }`, no `map` wrapper needed.
  seqC(
    capture(many1WithJoin(varNameChar), "name"),
    optionalSpaces,
    char(":"),
    optionalSpaces,
    capture(
      lazy(() => variableTypeParser),
      "typeAnnotation",
    ),
  ) as Parser<{ name: string; typeAnnotation: VariableType }>,
  // Unnamed (legacy): bare type. The AST keeps `name: ""` as a marker.
  map(
    lazy(() => variableTypeParser),
    (t) => ({ name: "", typeAnnotation: t }),
  ),
);

export const blockTypeParser: Parser<BlockType> = memo(
  "blockTypeParser",
  (input: string): ParserResult<BlockType> => {
    const parser = seqC(
      set("type", "blockType"),
      char("("),
      optionalSpaces,
      capture(sepBy(seqR(optionalSpaces, char(","), optionalSpaces), blockTypeParam), "params"),
      optionalSpaces,
      char(")"),
      optionalSpaces,
      or(str("->"), str("=>")),
      optionalSpaces,
      capture(
        lazy(() => variableTypeParser),
        "returnType",
      ),
      optionalSpaces,
      capture(optional(lazy(() => raisesClauseParser)), "raises"),
    );
    const result = parser(input);
    if (!result.success) return result;
    return success(
      {
        type: "blockType" as const,
        params: result.result.params as {
          name: string;
          typeAnnotation: VariableType;
        }[],
        returnType: result.result.returnType,
        ...((result.result as any).raises ? { raises: (result.result as any).raises } : {}),
      },
      result.rest,
    );
  },
);

export const resultTypeParser: Parser<ResultType> = memo(
  "resultTypeParser",
  or(
    // Result<SuccessType, FailureType> — two type params
    seqC(
      set("type", "resultType"),
      str("Result"),
      char("<"),
      captureCaptures(
        seqC(
          capture(
            lazy(() => variableTypeParser),
            "successType",
          ),
          optionalSpaces,
          char(","),
          optionalSpaces,
          capture(
            lazy(() => variableTypeParser),
            "dataType",
          ),
          char(">"),
        ),
      ),
    ),
    // Result<SuccessType> — single type param (sugar for Result<SuccessType, any>)
    seqC(
      set("type", "resultType"),
      str("Result"),
      char("<"),
      captureCaptures(
        seqC(
          capture(
            lazy(() => variableTypeParser),
            "successType",
          ),
          char(">"),
        ),
      ),
      set("dataType", { type: "primitiveType", value: "any" }),
    ),
    // Bare Result (sugar for Result<any, any>)
    // Use not(varNameChar) to avoid matching "ResultFoo" as bare Result
    seqC(
      set("type", "resultType"),
      str("Result"),
      not(varNameChar),
      set("successType", { type: "primitiveType", value: "any" }),
      set("dataType", { type: "primitiveType", value: "any" }),
    ),
    // Success<T> — sugar for Result<T, any>
    seqC(
      set("type", "resultType"),
      str("Success"),
      char("<"),
      captureCaptures(
        seqC(
          capture(
            lazy(() => variableTypeParser),
            "successType",
          ),
          char(">"),
        ),
      ),
      set("dataType", { type: "primitiveType", value: "any" }),
    ),
    // Bare Success (sugar for Result<any, any>)
    seqC(
      set("type", "resultType"),
      str("Success"),
      not(varNameChar),
      set("successType", { type: "primitiveType", value: "any" }),
      set("dataType", { type: "primitiveType", value: "any" }),
    ),
    // Failure<D> — sugar for Result<any, D>
    seqC(
      set("type", "resultType"),
      str("Failure"),
      char("<"),
      captureCaptures(
        seqC(
          capture(
            lazy(() => variableTypeParser),
            "dataType",
          ),
          char(">"),
        ),
      ),
      set("successType", { type: "primitiveType", value: "any" }),
    ),
    // Bare Failure (sugar for Result<any, any>)
    seqC(
      set("type", "resultType"),
      str("Failure"),
      not(varNameChar),
      set("successType", { type: "primitiveType", value: "any" }),
      set("dataType", { type: "primitiveType", value: "any" }),
    ),
  ),
);

/**
 * Generic type usage: `Name<TypeArg1, TypeArg2, ...>`. Produces a
 * `genericType` AST node. The parser is policy-free — it does not
 * special-case any name. The type checker's `resolveType` normalizes
 * built-ins (`Array`, `Schema`, `Record`) and resolves user-defined
 * generic aliases by substituting type parameters into the alias body.
 *
 * Ordering: must come AFTER `resultTypeParser` (which keeps its own AST
 * node for `Result<T, E>`) and BEFORE `typeAliasVariableParser` (which
 * greedily matches any identifier).
 */
export const genericTypeParser: Parser<GenericType> = memo(
  "genericTypeParser",
  seqC(
    set("type", "genericType"),
    capture(identifierParser, "name"),
    char("<"),
    optionalSpaces,
    capture(
      sepBy1(
        seqR(optionalSpaces, char(","), optionalSpaces),
        lazy(() => variableTypeParser),
      ),
      "typeArgs",
    ),
    optionalSpaces,
    char(">"),
    // Optional value-arg suffix: combined `<T>(n)` form for
    // value-parameterized generic aliases (e.g. `BoundedList<string>(3)`).
    optionalValueArgsParser,
  ),
);

export const variableTypeParser: Parser<VariableType> = memo(
  "variableTypeParser",
  or(
    blockTypeParser,
    unionTypeParser,
    // Bare `A & B` (one union member) fails unionTypeParser; this catches
    // it. Its single-member passthrough also subsumes the alternatives
    // below, which are kept only to avoid churn.
    intersectionTypeParser,
    keyofTypeParser,
    arrayTypeParser,
    objectTypeParser,
    angleBracketsArrayTypeParser,
    resultTypeParser,
    genericTypeParser,
    stringLiteralTypeParser,
    numberLiteralTypeParser,
    booleanLiteralTypeParser,
    primitiveTypeParser,
    typeAliasVariableParser,
    parenthesizedTypeParser,
  ),
);

/**
 * Type parameter on a generic alias declaration. Examples:
 *   T            → { name: "T" }
 *   V = any      → { name: "V", default: { type: "primitiveType", value: "any" } }
 */
export const typeParamParser: Parser<TypeParam> = memo(
  "typeParamParser",
  seqC(
    capture(identifierParser, "name"),
    optional(
      captureCaptures(
        seqC(
          optionalSpaces,
          char("="),
          optionalSpaces,
          capture(
            lazy(() => variableTypeParser),
            "default",
          ),
        ),
      ),
    ),
  ),
);

/**
 * Value parameter on a value-parameterized alias declaration. Examples:
 *   min: number              → { name: "min", type: { type: "primitiveType", value: "number" } }
 *   min: number = 0          → { ..., default: { type: "number", value: "0" } }
 *
 * The default expression is restricted to the same statically-known
 * subset as tag arguments (see `staticTagArgParser`).
 */
export const valueParamParser: Parser<ValueParam> = memo(
  "valueParamParser",
  seqC(
    capture(identifierParser, "name"),
    optionalSpaces,
    char(":"),
    optionalSpaces,
    capture(
      lazy(() => variableTypeParser),
      "type",
    ),
    optional(
      captureCaptures(
        seqC(
          optionalSpaces,
          char("="),
          optionalSpaces,
          capture(
            lazy(() => staticTagArgParser),
            "default",
          ),
        ),
      ),
    ),
  ),
);

/**
 * `type Foo = X` and `interface Foo X` are the same declaration with two
 * spellings. They differ only in the separator: `type` requires `=`, and
 * `interface` has none.
 *
 * The separator is a PARAMETER rather than an `optional(str("="))` shared by
 * both. Making it optional would also accept `type A number`, which is
 * currently a targeted parse error and is relied on well beyond this parser.
 */
const baseTypeAliasParserFor = (keyword: string, separator: Parser<unknown>) =>
  withLoc(
    memo(
      `typeAliasParser:${keyword}`,
      seqC(
        set("type", "typeAlias"),
        str(keyword),
        spaces,
        captureCaptures(
          parseError(
            "expected a statement of the form `type Foo = X' where X can be a union, array, object, type alias, or primitive type`",
            capture(identifierParser, "aliasName"),
            // Optional `<T, U = Default, ...>`. When absent, no `typeParams`
            // capture is set, so non-generic aliases keep their existing shape.
            optional(
              captureCaptures(
                seqC(
                  char("<"),
                  optionalSpaces,
                  capture(
                    sepBy1(seqR(optionalSpaces, char(","), optionalSpaces), typeParamParser),
                    "typeParams",
                  ),
                  optionalSpaces,
                  char(">"),
                ),
              ),
            ),
            // Optional `(name: T, name: T = default, ...)`. Must come AFTER the
            // optional `<...>` block: reversed ordering `(...)<...>` is rejected
            // because nothing here consumes a `<` before the `=`.
            optional(
              captureCaptures(
                seqC(
                  char("("),
                  optionalSpaces,
                  capture(
                    sepBy1(seqR(optionalSpaces, char(","), optionalSpaces), valueParamParser),
                    "valueParams",
                  ),
                  optionalSpaces,
                  char(")"),
                ),
              ),
            ),
            optionalSpaces,
            separator,
            optionalSpaces,
            capture(variableTypeParser, "aliasedType"),
            optionalSemicolon,
            optionalSpacesOrNewline,
          ),
        ),
      ),
    ),
  );

/**
 * `interface Foo extends Bar { ... }` is a shape models write constantly.
 * Without this it reaches `variableTypeParser` as `extends Bar { ... }` and
 * fails with a generic type error that names nothing useful. Commit to a
 * message that names the replacement instead.
 *
 * Throws rather than returning `failure(...)` for the same reason
 * `bodyDeclarationParser` does — a plain failure would be shadowed by a sibling
 * alternative in the enclosing `or(...)`.
 */
const interfaceExtendsParser: Parser<never> = (input: string) => {
  const probe = seqC(
    optional(seqC(str("export"), spaces)),
    str("interface"),
    spaces,
    many1WithJoin(varNameChar),
    // The type-parameter list is optional but must be skipped when present:
    // `extends` and type parameters travel together in TypeScript, so
    // `interface Foo<T> extends Bar` is at least as likely as the bare form.
    // Without this the probe declines on `<` and the author gets back the
    // generic error this parser exists to replace.
    optional(seqC(optionalSpaces, char("<"), manyTill(char(">")), char(">"))),
    spaces,
    str("extends"),
    not(varNameChar),
  );
  const probed = probe(input);
  if (!probed.success) return failure("", input);
  const declined = committedFailure(INTERFACE_EXTENDS_MESSAGE, probed.rest);
  getParseState().committedFailure = declined;
  return declined as ParserResult<never>;
};

const baseTypeAliasParser: Parser<TypeAlias> = or(
  interfaceExtendsParser,
  baseTypeAliasParserFor("type", str("=")),
  baseTypeAliasParserFor("interface", succeed(undefined)),
);

export const typeAliasParser: Parser<TypeAlias> = label("a type alias", (input: string) => {
  const exportResult = exportKeywordParser(input);
  if (!exportResult.success) return exportResult;
  const isExported = exportResult.result;

  const baseResult = baseTypeAliasParser(exportResult.rest);
  if (!baseResult.success) return baseResult;

  const result = { ...baseResult.result };
  if (isExported) result.exported = true;
  return { ...baseResult, result };
});

// `effectSet X = <...>` — declares a named effect set. Lowers to a
// `typeAlias` AST node flagged `isEffectSet: true`, so it rides the existing
// symbol-table / import-export machinery for type aliases with no new
// plumbing. The RHS is an effect-set literal (`<...>` / `<>` / `<*>`).
const baseEffectSetDeclParser: Parser<TypeAlias> = withLoc(
  (input: string): ParserResult<TypeAlias> => {
    const parser = seqC(
      set("type", "typeAlias"),
      set("isEffectSet", true),
      str("effectSet"),
      spaces,
      capture(identifierParser, "aliasName"),
      optionalSpaces,
      str("="),
      optionalSpaces,
      capture(effectSetLiteralParser, "aliasedType"),
      optionalSemicolon,
      optionalSpacesOrNewline,
    );
    return parser(input) as ParserResult<TypeAlias>;
  },
);

export const effectSetDeclParser: Parser<TypeAlias> = label(
  "an effectSet declaration",
  (input: string) => {
    const exportResult = exportKeywordParser(input);
    if (!exportResult.success) return exportResult as ParserResult<TypeAlias>;
    const isExported = exportResult.result;
    const baseResult = baseEffectSetDeclParser(exportResult.rest);
    if (!baseResult.success) return baseResult;
    const result = { ...baseResult.result };
    if (isExported) result.exported = true;
    return { ...baseResult, result };
  },
);

// `effect std::read { dir: string }` — declares an interrupt effect's payload
// type. The `{...}` is an object type. `effectIdentifier` accepts bare or
// namespaced labels. NOTE: `str("effect")` followed by `spaces` cannot match
// `effectSet` (no space after the `effect` prefix), so the two are mutually
// exclusive regardless of dispatch order.
const baseEffectDeclParser: Parser<EffectDeclaration> = withLoc(
  (input: string): ParserResult<EffectDeclaration> => {
    const parser = seqC(
      set("type", "effectDeclaration"),
      str("effect"),
      spaces,
      capture(effectIdentifier, "effect"),
      optionalSpaces,
      capture(objectTypeParser, "payloadType"),
      optionalSemicolon,
      optionalSpacesOrNewline,
    );
    return parser(input) as ParserResult<EffectDeclaration>;
  },
);

export const effectDeclParser: Parser<EffectDeclaration> = label(
  "an effect declaration",
  baseEffectDeclParser,
);

// =============================================================================
// keyword.ts
// =============================================================================

export const keywordParser: Parser<Keyword> = (input) => {
  const parser = seqC(capture(or(...keywords.map(str)), "keyword"), optionalSemicolon);
  const result = parser(input);
  if (!result.success) {
    return result;
  }
  const { keyword } = result.result;
  return success(createKeyword(keyword), result.rest);
};

// =============================================================================
// debuggerStatement.ts
// =============================================================================

export const debuggerParser: Parser<DebuggerStatement> = withLoc(
  seqC(
    set("type", "debuggerStatement"),
    set("isUserAdded", true),
    str("debugger"),
    char("("),
    optional(capture(map(quotedString, removeQuotes), "label")),
    char(")"),
    optionalSemicolon,
    optionalSpacesOrNewline,
  ),
);

// =============================================================================
// skill.ts
// =============================================================================

export function _skillParser(input: string): ParserResult<Skill> {
  const parser = trace(
    "skillParser",
    seqC(
      set("type", "skill"),
      or(str("skills"), str("skill")),
      spaces,
      captureCaptures(
        parseError(
          "expected a quoted filepath, e.g. skill 'path/to/file.ts'",
          capture(map(quotedString, removeQuotes), "filepath"),
        ),
      ),
    ),
  );

  const result = parser(input);
  if (!result.success) {
    return result;
  }
  if (result.result.filepath.length === 0) {
    return failure("Filepath cannot be empty", input);
  }
  return result;
}

export function _skillParserWithDescription(input: string): ParserResult<Skill> {
  const parser = trace(
    "skillParser",
    seqC(
      set("type", "skill"),
      or(str("skills"), str("skill")),
      spaces,
      capture(map(quotedString, removeQuotes), "filepath"),
      comma,
      capture(map(quotedString, removeQuotes), "description"),
    ),
  );

  const result = parser(input);
  if (!result.success) {
    return result;
  }
  if (result.result.filepath.length === 0) {
    return failure("Filepath cannot be empty", input);
  }
  if (result.result.description.length === 0) {
    return failure("Description cannot be empty", input);
  }
  return result;
}

export const skillParser = (input: string) => {
  return or(_skillParserWithDescription, _skillParser)(input);
};

// =============================================================================
// tag.ts
// =============================================================================

// A single statically-restricted argument expression. Shared by:
//   1. `@validate(...)` / `@jsonSchema(...)` tag arguments
//   2. value-parameter default expressions (`= 0`)
//   3. value-arg expressions at use sites (`Age(18)`)
//
// The underlying rule: allowed expressions are exactly those whose value
// is statically known at compile time, so they can be substituted into a
// tag expression and emitted as a TypeScript literal.
//
// Allowed: string / number / boolean / null literals (NO `${...}`
// interpolation — see below), identifiers (resolving to a static const
// or value-param in scope), object literals (including spread), and PFA
// expressions (e.g. `min.partial(n: 0)`) whose base is a plain
// identifier.
//
// NOT allowed:
//   - bare function calls (no chain). Use PFA: `min.partial(n: 0)`.
//   - PFA whose base is a function-call (`getMin(1).partial(...)`) —
//     base must be a plain identifier.
//   - ternaries, binary ops, pipes.
//   - member access (`obj.field`).
//   - interpolated string segments. Plain `simpleStringParser` accepts
//     only literal-only strings; any `${...}` inside a string would
//     embed a runtime expression that can't be folded at compile time.
//   - array literals. (Could be allowed via constant folding in a
//     future iteration; deferred until a stdlib use case needs them.)
//
// All forward references go through lazy(...) because these parsers
// are defined later in the file.
const _identOrPfaParser: Parser<Expression> = (input: string) => {
  const result = lazy(() => _valueAccessParser)(input);
  if (!result.success) return result;
  // Reject bare function calls (no chain). PFA expressions (function
  // call followed by a `.partial(...)` style method-call chain) are
  // `valueAccess` nodes and so survive this filter. Bare identifiers
  // (`variableName`) are also fine.
  if (result.result.type === "functionCall") {
    return failure(
      "bare function call not allowed; use a literal, identifier, PFA expression (e.g. `min.partial(n: 0)`), or object literal",
      input,
    );
  }
  // Reject PFA whose base isn't a plain identifier. `foo(1).partial(...)`
  // and `(get()).partial(...)` are NOT static — they call a function at
  // runtime to compute the receiver. PFA must be rooted at an identifier
  // (typically a top-level validator function in scope).
  if (result.result.type === "valueAccess" && result.result.base.type !== "variableName") {
    return failure(
      "PFA base must be a plain identifier (e.g. `min.partial(n: 0)`, not `min(1).partial(...)`)",
      input,
    );
  }
  return result;
};

export const staticTagArgParser: Parser<Expression> = label(
  "a static argument (literal, identifier, PFA expression, array, object, regex, or unit literal)",
  or(
    lazy(() => agencyObjectParser),
    lazy(() => agencyArrayParser),
    regexLiteralParser,
    nullParser,
    booleanParser,
    // Unit literals (`30s`, `$5`, `100KB`, ...) MUST come before
    // `numberParser` so `30s` matches as a unit and not as `30`
    // with stray `s`. The IR carries `canonicalValue` (already
    // normalised to ms / dollars / bytes), which is what codegen
    // emits.
    unitLiteralParser,
    numberParser,
    // Triple-quoted strings before single-quoted so `"""..."""`
    // isn't first matched as an empty `""` followed by `"..."`.
    staticMultiLineStringParser,
    // Allow identifier-only `${name}` interpolation so users can
    // reference value-param identifiers inside tag strings (e.g.
    // `description: "must be divisible by ${divisor}"`). Any
    // non-identifier expression in a `${...}` slot is rejected at
    // parse time.
    staticInterpolatedStringParser,
    _identOrPfaParser,
  ),
);

// Backwards-compatible alias for the previous name. The current
// behaviour is the tightened one: bare function calls are rejected.
const restrictedTagArgParser: Parser<Expression> = staticTagArgParser;

// Parenthesized argument list for a reserved tag: (arg1, arg2)
const tagArgsList = map(
  seqC(
    char("("),
    optionalSpaces,
    capture(sepBy(comma, restrictedTagArgParser), "args"),
    optionalSpaces,
    char(")"),
  ),
  (result) => result.args,
);

/** The arguments a tag was written with, and how. */
type TagArguments = {
  arguments: Tag["arguments"];
  argumentTrivia?: ListTrivia[];
  parentheses: boolean;
};

const NO_TAG_ARGUMENTS: TagArguments = { arguments: [], parentheses: false };

/** A reserved tag (`@validate`, `@capabilities`, ...) keeps the static
 *  argument grammar: literals, identifiers, and partial applications, no
 *  calls. An argument list that does not parse falls through, so the tag
 *  ends at its name and the rest of the line fails downstream as it
 *  always has. */
function reservedTagArguments(input: string): ParserResult<TagArguments> {
  const parsed = tagArgsList(input);
  if (!parsed.success) {
    return success(NO_TAG_ARGUMENTS, input);
  }
  return success({ arguments: parsed.result, parentheses: true }, parsed.rest);
}

/** A decorator tag takes the same argument list as a function call, named
 *  arguments included, because its arguments are forwarded verbatim to a
 *  call. Splats and inline blocks are the two shapes that list admits and a
 *  decorator cannot use: a decorator's block is the decorated body. */
function decoratorTagArguments(input: string): ParserResult<TagArguments> {
  if (!input.startsWith("(")) {
    return success(NO_TAG_ARGUMENTS, input);
  }
  const parsed = argumentListParser(input);
  if (!parsed.success) {
    return parsed;
  }
  const captured = parsed.result as { arguments: ArgWithBlock[]; argumentTrivia?: ListTrivia[] };
  const refused = captured.arguments.find(
    (arg) => arg.type === "splat" || arg.type === "blockArgument",
  );
  if (refused) {
    return failure("a decorator argument cannot be a splat or a block", input);
  }
  return success(
    {
      arguments: captured.arguments as Tag["arguments"],
      ...(captured.argumentTrivia && { argumentTrivia: captured.argumentTrivia }),
      parentheses: true,
    },
    parsed.rest,
  );
}

const tagHeadParser = seqC(char("@"), capture(many1WithJoin(varNameChar), "name"));

// The full tag: @name, @name() or @name(args). Whether the parentheses
// were written is kept, so the formatter can write them back: a function
// that needs nothing from the host can say so with `@capabilities()`.
// The name decides the argument grammar (see tag.ts: RESERVED_TAG_NAMES).
const _tagParserInner = memo("tagParser", (input: string): ParserResult<Tag> => {
  const head = tagHeadParser(input);
  if (!head.success) {
    return head;
  }
  const name = (head.result as { name: string }).name;
  const readArguments = isReservedTagName(name) ? reservedTagArguments : decoratorTagArguments;
  const written = readArguments(head.rest);
  if (!written.success) {
    return written;
  }
  const tail = optionalSemicolon(written.rest);
  return success(
    {
      type: "tag",
      name,
      arguments: written.result.arguments,
      ...(written.result.argumentTrivia && { argumentTrivia: written.result.argumentTrivia }),
      parentheses: written.result.parentheses,
    } as Tag,
    tail.success ? tail.rest : written.rest,
  );
});

export const tagParser = label("a tag", withLoc(_tagParserInner));

// =============================================================================
// dataStructures.ts
// =============================================================================

export const splatParser: Parser<SplatExpression> = seqC(
  set("type", "splat"),
  str("..."),
  capture(
    lazy(() => exprParser),
    "value",
  ),
);

// The delimiter after each literal item: a comma is REQUIRED between
// items (whitespace/newlines may surround it, matching the old
// `commaWithNewline`). The alternative branch is a LOOKAHEAD accepting
// only trailing position - optional comments/blank lines followed by
// the closing bracket - which covers the final item, trailing commas
// (a comma whose next item never arrives), and trailing comments
// without a comma, while rejecting whitespace-separated items. The
// 2026-07-04 rewrite made the comma optional EVERYWHERE, so any
// whitespace separated items and `[x for x in]` parsed as a four-item
// array of variable names (#602).
const literalDelimiter = (closer: string) =>
  seqR(
    optionalSpacesOrNewline,
    or(char(","), peek(seqR(many(seqR(literalTrivia, optionalSpacesOrNewline)), char(closer)))),
    optionalSpacesOrNewline,
  );

export const agencyArrayParser: Parser<AgencyArray> = memo(
  "agencyArrayParser",
  map(
    seqC(
      char("["),
      optionalSpacesOrNewline,
      capture(
        many(
          or(
            triviaEntry,
            itemEntryAfterDelimiter(
              or(
                splatParser,
                lazy(() => exprParser),
              ),
              literalDelimiter("]"),
            ),
          ),
        ),
        "entries",
      ),
      optionalSpacesOrNewline,
      char("]"),
    ),
    (r) => {
      const { items, trivia } = partitionTrivia(
        r.entries as InterleavedEntry<Expression | SplatExpression>[],
      );
      const node: AgencyArray = { type: "agencyArray", items };
      if (trivia) {
        node.trivia = trivia;
      }
      return node;
    },
  ),
);

const agencyObjectComputedKVParser: Parser<AgencyObjectKV> = memo(
  "agencyObjectComputedKVParser",
  seqC(
    optionalSpaces,
    char("["),
    optionalSpaces,
    set("key", ""),
    capture(
      lazy(() => exprParser),
      "computedKey",
    ),
    optionalSpaces,
    char("]"),
    optionalSpaces,
    char(":"),
    optionalSpaces,
    capture(
      lazy(() => exprParser),
      "value",
    ),
  ),
);

const agencyObjectStaticKVParser: Parser<AgencyObjectKV> = memo(
  "agencyObjectStaticKVParser",
  seqC(
    optionalSpaces,
    capture(or(map(quotedString, removeQuotes), many1WithJoin(varNameChar)), "key"),
    optionalSpaces,
    char(":"),
    optionalSpaces,
    capture(
      lazy(() => exprParser),
      "value",
    ),
  ),
);

export const agencyObjectKVParser: Parser<AgencyObjectKV> = (
  input: string,
): ParserResult<AgencyObjectKV> =>
  or(agencyObjectComputedKVParser, agencyObjectStaticKVParser)(input);

export const agencyObjectParser: Parser<AgencyObject> = map(
  seqC(
    char("{"),
    optionalSpacesOrNewline,
    capture(
      many(
        or(
          triviaEntry,
          itemEntryAfterDelimiter(or(splatParser, agencyObjectKVParser), literalDelimiter("}")),
        ),
      ),
      "entries",
    ),
    optionalSpacesOrNewline,
    char("}"),
  ),
  (r) => {
    const { items, trivia } = partitionTrivia(
      r.entries as InterleavedEntry<AgencyObjectKV | SplatExpression>[],
    );
    const node: AgencyObject = { type: "agencyObject", entries: items };
    if (trivia) {
      node.trivia = trivia;
    }
    return node;
  },
);

// =============================================================================
// functionCall.ts
// =============================================================================

const namedArgumentParser: Parser<NamedArgument> = memo(
  "namedArgumentParser",
  seqC(
    set("type", "namedArgument"),
    capture(many1WithJoin(varNameChar), "name"),
    optionalSpaces,
    // `=` is the Python spelling; `agency fmt` prints `:`. The `not(char("="))`
    // guard is what keeps this off `==`. Compound assignment operators (`+=`,
    // `-=`, `*=`, `/=` — all real binops in the table below) are already
    // excluded because their leading character matches neither `varNameChar`
    // nor `char("=")`.
    or(char(":"), seqR(char("="), not(char("=")))),
    optionalSpaces,
    capture(
      or(
        lazy(() => inlineBlockParser),
        lazy(() => arrowBlockParser),
        lazy(() => exprParser),
      ),
      "value",
    ),
  ),
);

const argumentItemParser = or(
  namedArgumentParser,
  splatParser,
  // Before exprParser: the expression path rejects splices, so
  // `f(#...args)` needs its own alternative here.
  lazy(() => spliceHoleParser),
  lazy(() => inlineBlockParser),
  // Before exprParser: `(n)` and `n` both parse as expressions, so the
  // arrow form has to get first refusal on them.
  lazy(() => arrowBlockParser),
  lazy(() => exprParser),
);

// Shared argument list parser: (arg1, arg2, \x -> expr, ...)
// Used by _functionCallParser, callChainParser, interrupt/raise, and guard.
// Captures `arguments` plus `argumentTrivia`, so the consumers that lift it
// with `captureCaptures` carry comments through without extra wiring.
const argumentListParser = memo(
  "argumentListParser",
  seqC(
    char("("),
    optionalSpacesOrNewline,
    captureCaptures(
      commaDelimitedListCaptures(
        argumentItemParser,
        CALL_ARGUMENT_LIST,
        "arguments",
        "argumentTrivia",
      ),
    ),
    optionalSpacesOrNewline,
    char(")"),
  ),
);

// Extract inline block from parsed arguments into a separate block field.
// Returns { arguments, block } or a failure if there are multiple inline blocks,
// or if an inline block conflicts with an existing trailing block.
function extractInlineBlock(
  args: ArgWithBlock[],
  existingBlock: BlockArgument | undefined,
  input: string,
  trivia?: ListTrivia[],
):
  | {
      success: true;
      arguments: FunctionCall["arguments"];
      block?: BlockArgument;
      trivia?: ListTrivia[];
    }
  | { success: false; error: ParserResult<any> } {
  const inlineBlocks = args.filter((a): a is BlockArgument => a.type === "blockArgument");
  if (inlineBlocks.length > 1) {
    return {
      success: false,
      error: failure("A function call cannot have more than one block argument", input),
    };
  }
  if (inlineBlocks.length === 1) {
    if (existingBlock) {
      return {
        success: false,
        error: failure(
          "A function call cannot have both an inline block and a trailing 'as' block",
          input,
        ),
      };
    }
    // The block prints last regardless of where it was written, so canonical
    // order is every other argument followed by the block. Trivia anchors
    // move with it.
    const blockIndex = args.findIndex((a) => a.type === "blockArgument");
    const ordinaryIndexes = args.map((_, index) => index).filter((index) => index !== blockIndex);
    return {
      success: true,
      arguments: args.filter(
        (a): a is Exclude<ArgWithBlock, BlockArgument> => a.type !== "blockArgument",
      ),
      block: inlineBlocks[0],
      trivia: remapListTrivia(trivia, [...ordinaryIndexes, blockIndex]),
    };
  }
  return {
    success: true,
    arguments: args as FunctionCall["arguments"],
    block: existingBlock,
    trivia,
  };
}

type ArgWithBlock = Expression | SplatExpression | NamedArgument | BlockArgument;

type FunctionCallWithBlock = Omit<FunctionCall, "arguments"> & {
  arguments: ArgWithBlock[];
};

const functionCallParserFor = (memoKey: string, nameParser: Parser<string>): Parser<FunctionCall> =>
  memo(memoKey, (input: string) => {
    const parser: Parser<FunctionCallWithBlock> = seqC(
      set("type", "functionCall"),
      capture(nameParser, "functionName"),
      captureCaptures(argumentListParser),
      optionalSpaces,
      optional(
        captureCaptures(
          seqC(
            // A cast starts here, so there is no block.
            not(lazy(() => castStart)),
            capture(
              lazy(() => blockArgumentParser),
              "block",
            ),
          ),
        ),
      ),
      optionalSemicolon,
      optionalSpacesOrNewline,
    );
    const result = parser(input);
    if (!result.success) return result;

    const funcCall = result.result;
    const extracted = extractInlineBlock(
      funcCall.arguments,
      funcCall.block,
      input,
      funcCall.argumentTrivia,
    );
    if (!extracted.success) return extracted.error;
    funcCall.arguments = extracted.arguments;
    funcCall.block = extracted.block;
    // Conditional so a trivia-free call has no `argumentTrivia` key at all,
    // matching every other trivia owner and keeping exact-shape AST
    // comparisons clean.
    if (extracted.trivia) {
      funcCall.argumentTrivia = extracted.trivia;
    }

    return result as ParserResult<FunctionCall>;
  });

export const _functionCallParser = functionCallParserFor("_functionCallParser", identifierParser);

/** A method call after a dot. The method name is a property name, so it is
 *  not checked against the reserved names. */
const methodCallParser = functionCallParserFor("methodCallParser", many1WithJoin(varNameChar));

// functionCallParser is plain _functionCallParser. The `async` prefix is read by valueAccessParser.
export const functionCallParser: Parser<FunctionCall> = label(
  "a function call",
  _functionCallParser,
);

// =============================================================================
// access.ts
// =============================================================================

// Parse a single chain element: .method(), .property
const dotMethodCallParser = (input: string): ParserResult<AccessChainElement> => {
  const dotResult = char(".")(input);
  if (!dotResult.success) return failure("expected dot", input);
  const afterDot = dotResult.rest;

  // First try: functionCall (name + parens)
  const fcResult = methodCallParser(afterDot);
  if (fcResult.success) {
    return success(
      {
        kind: "methodCall" as const,
        functionCall: fcResult.result,
      },
      fcResult.rest,
    );
  }

  // Second try: just a property name
  const nameResult = anyVariableNameParser(afterDot);
  if (nameResult.success) {
    return success(
      {
        kind: "property" as const,
        name: nameResult.result.value,
      },
      nameResult.rest,
    );
  }

  return failure("expected property name or method call after dot", input);
};

// Parse "[" at the start of an index or slice element.
const bracketParser: Parser<string> = char("[");

/** Zero-width parser: succeeds, consuming nothing, when the parse
 *  position sits at the start of its line's content — nothing but
 *  indentation precedes it on the line. This is a lookbehind, through
 *  tarsec's parse-wide input, because the whitespace that got us here
 *  was already consumed by whatever parser ran before.
 *
 *  PERFORMANCE WARNING: do NOT reach for this parser unless there is no
 *  other option. It calls `getInputStr` and re-reads source text on
 *  every attempt, which ordinary parsers never do — combinators look
 *  forward at the remaining input for free. A lookbehind is only
 *  justified when the information you need was already consumed by an
 *  earlier parser and cannot be recovered any other way, which is the
 *  case for the chain boundary below and almost nowhere else. If you
 *  can restructure the grammar to test BEFORE the whitespace is
 *  consumed (`not(...)` lookahead, reordering, a dedicated trivia
 *  parser), do that instead.
 *
 *  Used as `not(startOfLineContent)` to stop a bracket chain element
 *  from continuing an expression across a newline. Expression parsers
 *  (function calls in particular) consume trailing whitespace INCLUDING
 *  newlines, so without that boundary a match arm like
 *
 *      ["status"] => failure("a")
 *      [sub] => failure("b")
 *
 *  parses the second arm's pattern as an INDEX on the first arm's value
 *  — `failure("a")[sub]` — and the match collapses. Multi-element
 *  patterns were immune only because `expr["a", "b"]` is not index
 *  syntax. Statement context already refuses the same continuation, so
 *  the boundary aligns the two. Dot-method chains are deliberately
 *  unguarded: a fluent `.method()` on its own line is an established
 *  style; a bare `[i]` on its own line is an array literal or a
 *  pattern, never an intended index. */
const startOfLineContent: Parser<null> = (input: string) => {
  const source = getInputStr();
  const offset = source.length - input.length;
  // Lookbehind needs the parse-wide input. When it is missing or does
  // not correspond to this input (raw parser tests call parsers without
  // installing it), there is nothing to look behind at — fail, which
  // DISABLES the boundary rather than misfiring it.
  if (offset < 0 || source.charCodeAt(offset) !== input.charCodeAt(0)) {
    return failure("no parse-wide input to look behind at", input);
  }
  const lineStart = source.lastIndexOf("\n", offset - 1) + 1;
  return /^[ \t]*$/.test(source.slice(lineStart, offset))
    ? success(null, input)
    : failure("not at the start of a line", input);
};

const sliceChainParser: Parser<AccessChainElement> = (input: string) => {
  const parser = seqC(
    not(startOfLineContent),
    bracketParser,
    optionalSpaces,
    capture(optional(lazy(() => exprParser)), "start"),
    optionalSpaces,
    char(":"),
    optionalSpaces,
    capture(optional(lazy(() => exprParser)), "end"),
    optionalSpaces,
    char("]"),
  );
  const result = parser(input);
  if (!result.success) return result;
  const element: Partial<AccessChainElement> = { kind: "slice" as const };
  if (result.result.start) element.start = result.result.start;
  if (result.result.end) element.end = result.result.end;
  return success(element as AccessChainElement, result.rest);
};

const indexChainParser: Parser<AccessChainElement> = (input: string) => {
  const parser = seqC(
    not(startOfLineContent),
    bracketParser,
    optionalSpaces,
    capture(
      lazy(() => exprParser),
      "index",
    ),
    optionalSpaces,
    char("]"),
  );
  const result = parser(input);
  if (!result.success) return result;
  return success(
    {
      kind: "index" as const,
      index: result.result.index,
    },
    result.rest,
  );
};

// Parse a call chain element: (args) — calling the result of a previous chain element
// e.g. arr[0](arg1, arg2), getHandlers()[0]()
const callChainParser: Parser<AccessChainElement> = (input: string) => {
  const result = argumentListParser(input);
  if (!result.success) return failure("expected call arguments", input);

  const extracted = extractInlineBlock(
    result.result.arguments,
    undefined,
    input,
    result.result.argumentTrivia,
  );
  if (!extracted.success) return extracted.error;

  return success(
    {
      kind: "call" as const,
      arguments: extracted.arguments,
      ...(extracted.block && { block: extracted.block }),
      ...(extracted.trivia && { argumentTrivia: extracted.trivia }),
    },
    result.rest,
  );
};

// The `?` operator, as a chain element. Probed on the raw input like the
// other elements, so it must sit directly against what it unwraps. A `?`
// followed by another `?` is nullish coalescing and is left for the binary
// operator table.
const unwrapChainParser: Parser<AccessChainElement> = (input: string) => {
  const result = seqC(char("?"), not(char("?")))(input);
  if (!result.success) return failure("expected ?", input);
  return success({ kind: "unwrap" as const }, result.rest);
};

const chainElementParser: Parser<AccessChainElement> = memo(
  "chainElementParser",
  or(dotMethodCallParser, callChainParser, sliceChainParser, indexChainParser, unwrapChainParser),
);

/**
 * Parse `( expr ) chain` as a value-access expression. This is what
 * lets a parenthesized expression appear at the start of a body
 * statement (e.g. `(new Foo()).bump()`) and be parsed as a chained
 * call. Only succeeds when there is at least one chain element —
 * bare `(expr)` with no chain falls through so other parsers (like
 * the expression parser's own paren handling) can take over.
 */
const parenAccessParser: Parser<ValueAccess> = map(
  seqC(
    char("("),
    optionalSpaces,
    capture(
      lazy(() => exprParser),
      "base",
    ),
    optionalSpaces,
    char(")"),
    capture(many1(chainElementParser), "chain"),
  ),
  (result) =>
    ({
      type: "valueAccess" as const,
      base: result.base as unknown as AgencyNode,
      chain: result.chain,
    }) as ValueAccess,
);

/**
 * Parse `[...] chain` - a bracket literal (list comprehension or array
 * literal) followed by an access chain, e.g. `[x for x in xs].join(", ")`
 * or `[1, 2, 3][0]`. Mirrors parenAccessParser: it produces the same
 * `valueAccess` node the paren form `([...]).chain` already produces, so
 * desugaring, typing, and codegen need no changes (they already accept a
 * comprehension or array in `valueAccess.base`).
 *
 * comprehensionParser MUST come before agencyArrayParser for the same
 * reason it does in baseAtom: agencyArrayParser would consume `[f(x)` from
 * `[f(x) for x in xs]` and then fail at `for`.
 *
 * The `many1` (at least one chain element) is load-bearing. A bare `[...]`
 * with no chain fails this parser and falls through to the plain
 * comprehension/array parsers in baseAtom, so unchained literals are
 * unaffected.
 *
 * withLoc-wrapped, mirroring schemaAccessParser (the other bare valueAccess
 * entry in baseAtom). parenAccessParser is not a precedent for this: it
 * lives inside _valueAccessParser and inherits a loc from the withLoc on
 * valueAccessParser one level up. As a direct baseAtom entry,
 * bracketAccessParser needs its own withLoc or the valueAccess node lands
 * with no source location and diagnostics on the whole expression degrade.
 */
const bracketAccessParser: Parser<ValueAccess> = withLoc(
  map(
    seqC(
      capture(
        or(
          lazy(() => comprehensionParser),
          lazy(() => agencyArrayParser),
        ),
        "base",
      ),
      capture(many1(chainElementParser), "chain"),
    ),
    (result) =>
      ({
        type: "valueAccess" as const,
        base: result.base as unknown as AgencyNode,
        chain: result.chain,
      }) as ValueAccess,
  ),
);

export const _valueAccessParser: Parser<VariableNameLiteral | FunctionCall | ValueAccess> = memo(
  "_valueAccessParser",
  (input: string): ParserResult<VariableNameLiteral | FunctionCall | ValueAccess> => {
    // First try the parenthesized form so `(expr).chain` and `(expr)[i]`
    // work as standalone statements (the bodyParser calls _valueAccessParser
    // directly, bypassing the exprParser's own paren handling).
    const parenResult = parenAccessParser(input);
    if (parenResult.success) return parenResult;

    // Schema-with-chain must be tried before the general base parsers:
    // `schema(number)` also matches _functionCallParser (as a call to an
    // undefined function named `schema`), which would mis-tag the base.
    // Call-time reference: schemaAccessParser is defined later in the module,
    // which is safe inside a function body (the module is fully initialized
    // before any parse runs) but would TDZ as a module-init value dependency.
    const schemaResult = schemaAccessParser(input);
    if (schemaResult.success) return schemaResult;

    const parser = seqC(
      capture(or(_functionCallParser, variableNameParser), "base"),
      capture(many(chainElementParser), "chain"),
    );
    const result = parser(input);
    if (!result.success) return failure("expected value access expression", input);

    const base = result.result.base;
    const chain = result.result.chain;

    if (chain.length === 0) {
      // No chain, return base directly
      return success(base, result.rest);
    } else {
      // Return ValueAccess with base and chain
      return success(
        {
          type: "valueAccess" as const,
          base,
          chain,
        },
        result.rest,
      );
    }
  },
);

// `async foo()` is one node whose loc starts at the keyword, because a bare
// `async foo()` statement is located by that node. The callee's own position
// goes in `nameLoc`, which is what lets the editor color `foo`.
const locatedValueAccessParser = withLoc(_valueAccessParser);

type LocatedAccess = (FunctionCall | ValueAccess | VariableNameLiteral) & { loc: SourceLocation };

function withNameLoc(access: LocatedAccess): FunctionCall | ValueAccess | VariableNameLiteral {
  if (access.type !== "functionCall") {
    return access;
  }
  return { ...access, nameLoc: access.loc };
}

export const asyncValueAccessParser = (
  input: string,
): ParserResult<FunctionCall | ValueAccess | VariableNameLiteral> => {
  const parser = seqC(str("async"), spaces, capture(locatedValueAccessParser, "access"));
  const result = parser(input);
  if (!result.success) return failure("expected async keyword", input);

  return success({ ...withNameLoc(result.result.access), async: true }, result.rest);
};

/**
 * Refuses `await x` and `sync x`. The old async runtime kept an `async`
 * call's result in a pending promise, and these prefixes waited for it. The
 * call now finishes before its value is read, so neither prefix means
 * anything. Without this check, `const x = await foo()` reads as
 * `const x = await` followed by a separate statement `foo()`, and nothing
 * reports it.
 *
 * It throws through `parseError` for the reason `reservedClassParser` does:
 * a returned failure is dropped by the surrounding `or`, and
 * `_valueAccessParser` then reads the word as a variable name.
 *
 * `await` is a reserved word, so `await` is always refused. `sync` is an
 * ordinary name, so it is refused only when a name or `(` follows it on the
 * same line (`sync a`, `sync (a)`) and that name is not a keyword:
 * `sync as number` and `sync in items` still read a variable named `sync`.
 */
const removedAsyncPrefixParser: Parser<never> = (input: string) => {
  const awaitWord = /^await(?![A-Za-z0-9_$])/.test(input);
  const syncPrefix = /^sync[ \t]+([A-Za-z_$][A-Za-z0-9_$]*|\()/.exec(input);
  const syncRefused = syncPrefix !== null && !RESERVED_WORDS.includes(syncPrefix[1]);
  if (!awaitWord && !syncRefused) {
    return failure("", input);
  }
  const word = awaitWord ? "await" : "sync";
  return parseError(
    REMOVED_ASYNC_PREFIX_MESSAGE(word),
    fail(`${word} prefix`),
  )(input) as ParserResult<never>;
};

export function valueAccessParser(
  input: string,
): ParserResult<VariableNameLiteral | FunctionCall | ValueAccess> {
  const parser = withLoc(or(asyncValueAccessParser, removedAsyncPrefixParser, _valueAccessParser));
  return parser(input);
}

// =============================================================================
// expression.ts
// =============================================================================

// --- Unary ! operator ---
// Desugared to BinOpExpression: !x → { op: "!", left: true, right: x }
// The builder must generate `!x`, not `true ! x`.
//
// What a prefix operator applies to: a parenthesized expression or an atom.
// Not exprParser, so the operator binds tightly: `!x && y` is `(!x) && y`.
// parenParser is declared later in this file; calling it inside a function
// body is fine because parsing only starts after the module has loaded.
const unaryOperand: Parser<Expression> = (input: string) => {
  const parenResult = parenParser(input);
  if (parenResult.success) return parenResult;
  return atom(input);
};

const unaryNotParser: Parser<Expression> = (input: string) => {
  const bangResult = char("!")(input);
  if (!bangResult.success) return bangResult;
  const atomResult = unaryOperand(bangResult.rest);
  if (!atomResult.success) return failure("expected expression after !", input);
  return success(
    {
      type: "binOpExpression" as const,
      operator: "!" as Operator,
      left: { type: "boolean" as const, value: true },
      right: atomResult.result,
      loc: atomResult.result.loc,
    } as BinOpExpression,
    atomResult.rest,
  );
};

// --- Unary - operator ---
// Desugared like `!`: -x → { op: "unary-", left: true, right: x }.
// Runs after literalParser in baseAtom, so `-42` stays a number literal and
// only `-<non-literal>` (a variable, a call, a parenthesized expression)
// reaches here. `-x ** 2` is `(-x) ** 2`.
const unaryMinusParser: Parser<Expression> = (input: string) => {
  const minusResult = char("-")(input);
  if (!minusResult.success) return minusResult;
  const atomResult = unaryOperand(minusResult.rest);
  if (!atomResult.success) return failure("expected expression after -", input);
  return success(
    {
      type: "binOpExpression" as const,
      operator: "unary-" as Operator,
      left: { type: "boolean" as const, value: true },
      right: atomResult.result,
      loc: atomResult.result.loc,
    } as BinOpExpression,
    atomResult.rest,
  );
};

// --- Unary keyword operators (typeof, void) ---
// Same desugaring as !: typeof x → { op: "typeof", left: true, right: x }
function unaryKeywordParser(keyword: string): Parser<Expression> {
  return (input: string) => {
    const kwResult = str(keyword)(input);
    if (!kwResult.success) return kwResult;
    // Require word boundary (so "typeof" doesn't match inside "typeofFoo")
    if (!not(varNameChar)(kwResult.rest).success) {
      return failure(`expected whitespace after ${keyword}`, input);
    }
    const wsResult = spaces(kwResult.rest);
    if (!wsResult.success) return failure(`expected expression after ${keyword}`, input);
    const atomResult = unaryOperand(wsResult.rest);
    if (!atomResult.success) return failure(`expected expression after ${keyword}`, input);
    return success(
      {
        type: "binOpExpression" as const,
        operator: keyword as Operator,
        left: { type: "boolean" as const, value: true },
        right: atomResult.result,
        loc: atomResult.result.loc,
      } as BinOpExpression,
      atomResult.rest,
    );
  };
}

const unaryTypeofParser = unaryKeywordParser("typeof");
const unaryVoidParser = unaryKeywordParser("void");

// --- try keyword ---
// Parses: try functionCall(args) or try obj.method(args)
const tryOperandParser: Parser<TryExpression> = seqC(
  set("type", "tryExpression"),
  str("try"),
  spaces,
  capture(
    or(
      lazy(() => valueAccessParser),
      functionCallParser,
    ) as Parser<TryExpression["call"]>,
    "call",
  ),
);

/** `try f()?` reads as `(try f())?`: the `try` covers the chain up to the
 *  first `?`, and the `?` and anything after it apply to the try's Result.
 *  The other reading puts the `?` inside the try operand, a position it is
 *  refused in (AG1021). An `async` or `await` prefix stays on the operand. */
const tryExpressionParser: Parser<TryExpression | ValueAccess> = (input: string) => {
  const result = tryOperandParser(input);
  if (!result.success) return result;
  const tried = result.result;
  if (tried.call.type !== "valueAccess") return result;
  const split = tried.call.chain.findIndex(isUnwrapElement);
  if (split === -1) return result;
  const before = tried.call.chain.slice(0, split);
  const { async: prefix, ...call } = tried.call;
  const operand =
    before.length > 0
      ? { ...call, chain: before, ...(prefix !== undefined && { async: prefix }) }
      : prefix !== undefined
        ? { ...call.base, async: prefix }
        : call.base;
  if (operand.type !== "functionCall" && operand.type !== "valueAccess") {
    return failure("expected a call after try", input);
  }
  const access: ValueAccess = {
    type: "valueAccess",
    base: { ...tried, call: operand as TryExpression["call"] },
    chain: tried.call.chain.slice(split),
    ...(call.loc !== undefined && { loc: call.loc }),
  };
  return success(access, result.rest);
};

// Parses: new ClassName(args)
export const newExpressionParser: Parser<NewExpression> = (input: string) => {
  const parser = seqC(
    set("type", "newExpression"),
    str("new"),
    spaces,
    capture(identifierParser, "className"),
    char("("),
    optionalSpaces,
    capture(
      sepBy(
        comma,
        lazy(() => exprParser),
      ),
      "arguments",
    ),
    optionalSpaces,
    char(")"),
  );
  const result = parser(input);
  if (!result.success) return failure("expected 'new ClassName(args)'", input);
  return success(
    {
      type: "newExpression" as const,
      className: result.result.className,
      arguments: result.result.arguments,
    },
    result.rest,
  );
};

// The base atom parser: the smallest unit of an expression.
export const schemaExpressionParser: Parser<SchemaExpression> = memo(
  "schemaExpressionParser",
  seqC(
    set("type", "schemaExpression"),
    str("schema"),
    char("("),
    optionalSpaces,
    capture(variableTypeParser, "typeArg"),
    optionalSpaces,
    char(")"),
  ),
);

/**
 * `schema(T).method(...)...` — a schema expression as an access-chain base
 * (issue #480). The peek(dotParser) gate — `.` or `?.`, exactly the heads
 * dotMethodCallParser accepts — keeps bare `schema(T)` on its existing path
 * in every position. Once a dot is seen the user unambiguously meant a
 * chain (`schema` is a reserved function name), so a malformed tail is a
 * hard, targeted parse error (parseError throws TarsecError; parseAgency
 * converts it to a message) instead of a backtrack into the stranded-suffix
 * "expected node body" failure. The one form this newly rejects is
 * `schema(T)` immediately followed by a leading-dot float statement
 * (`schema(number).123` used to parse as two statements); the targeted
 * error is the better outcome there. Mirrors parenAccessParser; the commit
 * shape mirrors angleBracketsArrayTypeParser. Non-dot chain heads
 * (`[i]`, `(args)`) stay non-committal and fall through to the bare atom.
 * Chains never allow whitespace before the dot (dotParser starts at the
 * dot, for every base), so the peek loses no multiline forms.
 */
export const schemaAccessParser: Parser<ValueAccess> = memo(
  "schemaAccessParser",
  withLoc(
    map(
      seqC(
        capture(schemaExpressionParser, "base"),
        peek(char(".")),
        captureCaptures(
          parseError(
            "expected a method call after schema(...), e.g. schema(number).parseJSON(input)",
            capture(many1(chainElementParser), "chain"),
          ),
        ),
      ),
      (result) =>
        ({
          type: "valueAccess" as const,
          base: result.base as unknown as AgencyNode,
          chain: result.chain,
        }) as ValueAccess,
    ),
  ),
);

// =============================================================================
// Code literals: [| ... |]
// =============================================================================

const CODE_LITERAL_OPEN = "[|";
const CODE_LITERAL_CLOSE = "|]";

const NESTED_LITERAL_ERROR =
  "nested code literals are not supported; build the inner piece as its own value and graft it into a hole";

/** One inert chunk of a literal body. Strings (escapes and `${...}`
 *  interpolations, nested strings included) and comments are consumed by
 *  the SAME parsers the grammar uses, so a `|]` inside them cannot end
 *  the literal and no escaping rules exist. A nested `[|` is a committed
 *  error. The bulk alternative swallows runs of text containing no
 *  trigger characters in one step (see repeatTill's docs). */
const codeLiteralBodyChunk: Parser<unknown> = or(
  many1TillOneOf(['"', "'", "`", "/", "[", "|", "r"]),
  _stringParser,
  commentParser,
  multiLineCommentParser,
  // Regex literals are inert too — `re/a|]b/` must not end the literal
  // and `re/[|]/` must not read as nesting (review finding; "r" above
  // is its trigger char, recovered by anyChar when it starts nothing).
  lazy(() => regexLiteralParser),
  (input: string) =>
    input.startsWith(CODE_LITERAL_OPEN)
      ? committedFailure(NESTED_LITERAL_ERROR, input)
      : failure("not a nested literal", input),
  anyChar,
);

/** The raw body text: chunks until `|]` in code position (terminator
 *  tried first each round, not consumed). */
const codeLiteralBodyText: Parser<string> = matchedText(
  repeatTill(codeLiteralBodyChunk, str(CODE_LITERAL_CLOSE)),
);

/** The program-grammar entry point, injected by lib/parser.ts at module
 *  init — a direct import here would be the parser.ts → parsers.ts
 *  cycle. Runs INSIDE runNested, so getErrorMessage in the registered
 *  wrapper formats positions in enclosing-file coordinates. */
let programParserForLiterals:
  ((source: string) => { ok: true; nodes: AgencyNode[] } | { ok: false; error: string }) | null =
  null;

export function registerProgramParserForLiterals(
  fn: (source: string) => { ok: true; nodes: AgencyNode[] } | { ok: false; error: string },
): void {
  programParserForLiterals = fn;
}

export type ParsedLiteralBody =
  { ok: true; nodes: AgencyNode[]; kind: CodeLiteral["kind"] } | { ok: false; error: string };

/** Advance a tarsec position over `text` — the whitespace stripped off a
 *  body before the expr/statements attempts still occupies lines. */
function advancePositionOver(base: Position, text: string): Position {
  // BLANK_LINE_SENTINEL characters REPLACED newlines (replaceBlankLines),
  // so they count as line breaks here or stripped blank lines would
  // shift every mapped position.
  const breaks = text.match(new RegExp(`\\n|${BLANK_LINE_SENTINEL}`, "g")) ?? [];
  const lastBreak = Math.max(text.lastIndexOf("\n"), text.lastIndexOf(BLANK_LINE_SENTINEL));
  return {
    offset: base.offset + text.length,
    line: base.line + breaks.length,
    column: breaks.length === 0 ? base.column + text.length : text.length - lastBreak - 1,
  };
}

/**
 * Run one kind attempt, treating a throw as a non-match.
 *
 * A parser reached during an attempt may throw rather than fail: tarsec's
 * `parseError` does, and `bodyReservedModifierParser` uses it to explain
 * `static const` written inside a function body. That message is right for a
 * body and wrong for a literal, whose body may legitimately be a whole
 * program. An attempt that dies is an attempt that did not match, so the
 * remaining attempts must still run.
 *
 * Safe because `runNested` restores the enclosing parse's state in a
 * `finally` — success, failure, or throw — so a caught throw leaves no
 * corrupted state behind, and the committed-failure slot it swaps back is
 * the enclosing parse's own. Only `TarsecError` is converted; anything else
 * is a real bug and still propagates.
 *
 * Returns a `ParserResult` rather than null, so a caught throw IS a failure:
 * the call sites keep their ordinary `.success` checks, and the thrown
 * message survives instead of being discarded.
 */
function tryAttempt<T>(run: () => ParserResult<T>): ParserResult<T> {
  try {
    return run();
  } catch (error) {
    if (error instanceof TarsecError) {
      return failure(error.message, "") as ParserResult<T>;
    }
    throw error;
  }
}

/** Smallest-first kind inference over a literal body: a lone expression,
 *  else a statement list, else a program. Each attempt must consume the
 *  whole body. EXPORTED and shared with the runtime constructor
 *  (__codeLiteral), so compile-time and runtime reconstruction cannot
 *  diverge by drift.
 *
 *  Each attempt runs in `runNested` — its own input string, rightmost
 *  record, and memo caches, restored on exit — with `basePosition` set
 *  so spans AND error messages come out in enclosing-file coordinates.
 *  `base` is passed in USER coordinates (template offset already
 *  subtracted), and this file's own template offset is zeroed around the
 *  nested parses so withLoc does not subtract it a second time. */
export function parseCodeLiteralBody(body: string, base?: Position): ParsedLiteralBody {
  const sentineled = replaceBlankLines(body);
  // Strip whitespace AND blank-line sentinels: a sentinel is not JS
  // whitespace, and a leading one (a blank first line) would kill the
  // expr attempt and silently flip the inferred kind to statements
  // (review finding). The prefix keeps its full character count so
  // advancePositionOver maps lines correctly.
  const leadingTrivia = new RegExp(`^[\\s${BLANK_LINE_SENTINEL}]+`);
  const trailingTrivia = new RegExp(`[\\s${BLANK_LINE_SENTINEL}]+$`);
  const strippedPrefix = sentineled.match(leadingTrivia)?.[0] ?? "";
  const trimmed = sentineled.slice(strippedPrefix.length).replace(trailingTrivia, "");
  const trimmedBase = base === undefined ? undefined : advancePositionOver(base, strippedPrefix);
  const savedOffset = currentTemplateOffset;
  setTemplateOffset(0);
  try {
    const asExpr = tryAttempt(() => runNested(exprParser, trimmed, { basePosition: trimmedBase }));
    if (asExpr.success && stripSentinels(asExpr.rest).trim() === "") {
      return { ok: true, nodes: [asExpr.result as AgencyNode], kind: "expr" };
    }
    const asStatements = tryAttempt(() =>
      runNested(bodyParser, trimmed, { basePosition: trimmedBase }),
    );
    if (asStatements.success && stripSentinels(asStatements.rest).trim() === "") {
      return { ok: true, nodes: asStatements.result as AgencyNode[], kind: "statements" };
    }
    const asProgram = runNested<{ nodes: AgencyNode[] }>(
      (input: string) => {
        if (programParserForLiterals === null) {
          return failure("internal: program parser for code literals not registered", input);
        }
        const result = programParserForLiterals(input);
        return result.ok
          ? { success: true, result: { nodes: result.nodes }, rest: "" }
          : failure(result.error, input);
      },
      // `trimmed`, like the two attempts above, not the raw body. The
      // program grammar ends in `eof` and does not skip leading spaces, so
      // a one-line body such as `[| def f(): string { } |]` handed it
      // " def f(): string { } " and failed on the leading space alone. A
      // leading NEWLINE was fine, which is why multi-line bodies worked
      // and single-line ones did not.
      trimmed,
      { basePosition: trimmedBase },
    );
    if (asProgram.success) {
      return { ok: true, nodes: asProgram.result.nodes, kind: "program" };
    }
    return { ok: false, error: asProgram.message };
  } finally {
    setTemplateOffset(savedOffset);
  }
}

/** Everything after the committed `[|`: capture the body start position,
 *  scan to the matching `|]`, parse the body per-kind. Failures here are
 *  COMMITTED (see the `committed` wrapper below): once `[|` is seen the
 *  construct is a literal, no fallback parser reinterprets the text, and
 *  the mapped body error wins reporting outright. */
const codeLiteralRest: Parser<Omit<CodeLiteral, "loc">> = (input: string) => {
  const position = getPosition(input);
  if (!position.success) {
    return position as never;
  }
  // The scan probes with the real string/comment/regex parsers against
  // the ENCLOSING input; their internal failed alternatives would
  // otherwise leak onto the enclosing rightmost record (review note —
  // consistency with the runNested insulation below). restore does not
  // touch the committed-failure slot, so the nested-[| directive
  // survives it.
  const savedRightmost = saveRightmostFailure();
  const scanned = codeLiteralBodyText(input);
  restoreRightmostFailure(savedRightmost);
  if (!scanned.success) {
    if (isCommittedFailure(scanned)) {
      return scanned; // the nested-[| directive, already committed
    }
    // repeatTill's generic end-of-input message, made directive: name
    // the delimiter the user owes. Position: where input ran out.
    return failure("unclosed code literal: expected |] before end of input", scanned.rest);
  }
  const closed = str(CODE_LITERAL_CLOSE)(scanned.rest);
  if (!closed.success) {
    return closed;
  }
  const base: Position = {
    offset: position.result.offset,
    line: position.result.line - currentTemplateOffset,
    column: position.result.column,
  };
  const parsed = parseCodeLiteralBody(scanned.result, base);
  if (!parsed.ok) {
    return failure(`code literal body: ${parsed.error}`, input);
  }
  return {
    success: true,
    result: { type: "codeLiteral", nodes: parsed.nodes, kind: parsed.kind },
    rest: closed.rest,
  };
};

export const codeLiteralParser: Parser<CodeLiteral> = withLoc(
  committed(str(CODE_LITERAL_OPEN), codeLiteralRest),
);

const SPLICE_OPEN = "$(";

/** Newlines included, unlike `optionalSpaces`: a splice call with several
 *  arguments may wrap across lines. */
const spliceInnerWhitespace = many(oneOf(" \t\n\r"));

/** Far simpler than `codeLiteralRest` and deliberately so. A code literal
 *  needs an end-scan grammar because its body is arbitrary text; a splice
 *  holds one Agency EXPRESSION, so `exprParser` already knows where it
 *  ends. Do not add an end-scan here.
 *
 *  `position` is set to "expr" here and rewritten to "decl" by
 *  `topLevelSpliceParser`. Everything reached through `baseAtom` is in
 *  expression position by construction. */
const spliceRest: Parser<Splice> = seqC(
  set("type", "splice"),
  set("position", "expr"),
  spliceInnerWhitespace,
  // `exprParser` is declared further down this file, so the reference
  // has to be deferred past module init.
  capture(
    lazy(() => exprParser),
    "expression",
  ),
  spliceInnerWhitespace,
  str(")"),
);

export const spliceParser: Parser<Splice> = withLoc(committed(str(SPLICE_OPEN), spliceRest));

/** Top-level form. Reuses spliceParser and rewrites the position, the same
 *  way topLevelHoleParser rewrites a hole's sort. */
export const topLevelSpliceParser: Parser<Splice> = map(
  lazy(() => spliceParser),
  (splice) => ({ ...splice, position: "decl" as const }),
);

/** A splice occupying a whole statement in a body. Same shape as the
 *  top-level form; this exists solely to stamp the position, which is what
 *  lets a generator return statements here. */
const statementSpliceParser: Parser<Splice> = map(
  lazy(() => spliceParser),
  (splice) => ({ ...splice, position: "statement" as const }),
);

const baseAtom: Parser<Expression> = or(
  // First: `#` cannot start any other expression, so this is a cheap
  // early exit. Being an operand alternative covers every expression
  // position at once — binop operands, conditions, call and named args.
  lazy(() => exprHoleParser),
  // `$(` cannot start any other expression, so this is a cheap early exit
  // like the hole parser above it. Being a baseAtom alternative covers
  // every expression position at once.
  lazy(() => spliceParser),
  unaryTypeofParser,
  unaryVoidParser,
  unaryNotParser,
  tryExpressionParser,
  newExpressionParser,
  schemaAccessParser,
  schemaExpressionParser,
  lazy(() => raiseExprParser),
  lazy(() => interruptExprParser),
  // MUST precede every other `[`-led parser (bracketAccessParser,
  // comprehensionParser, agencyArrayParser): `[|` is unambiguous after
  // two characters, and agencyArrayParser would otherwise consume `[`
  // and die inside the body. Same discipline as the comprehension/array
  // ordering documented below.
  lazy(() => codeLiteralParser),
  // MUST precede comprehensionParser and agencyArrayParser: a chained
  // bracket literal like `[...].join(...)` must be consumed whole, else the
  // bare parser wins and strands the trailing chain ("expected node body").
  // many1 makes an unchained `[...]` fall through to the bare parsers
  // below, so nothing regresses.
  lazy(() => bracketAccessParser),
  // MUST precede agencyArrayParser, valueAccessParser, and literalParser.
  // Ahead of agencyArrayParser because that parser would consume `[f(x)`
  // and then fail at `for`. Ahead of the other two because `fork [...]`
  // starts with an identifier, which valueAccessParser/literalParser
  // would happily match as a plain name, leaving the comprehension
  // unmatched. A future reorder that only preserves the first constraint
  // breaks the fork form while the sequential form keeps passing.
  lazy(() => comprehensionParser),
  lazy(() => agencyArrayParser),
  lazy(() => agencyObjectParser),
  lazy(() => booleanParser),
  lazy(() => regexLiteralParser),
  // MUST precede valueAccessParser, which would otherwise take `undefined` as
  // an ordinary name. Placed here rather than in `variableNameParser` because
  // that parser also supplies property names, pattern binders and template hole
  // names — rewriting there renames `obj.undefined` and `{ a as undefined }`.
  //
  // Emits the same node `null` produces along this path (a `variableName`, not
  // a `null` literal), so the two spellings stay indistinguishable downstream.
  // That `null` has two node shapes depending on whether `literalParser` or
  // this path reached it is pre-existing; unifying it is a separate change.
  lazy(() => undefinedAliasParser),
  lazy(() => valueAccessParser),
  lazy(() => literalParser),
  // After literalParser so `-42` is a literal, not `-(42)`.
  unaryMinusParser,
);

// Wrap atom to handle postfix ++ and -- operators.
// Desugared to BinOpExpression: x++ → { op: "++", left: x, right: true }
const postfixOpParser = or(str("++"), str("--"));
const atom: Parser<Expression> = (input: string) => {
  const result = baseAtom(input);
  if (!result.success) return result;
  const ppResult = postfixOpParser(result.rest);
  if (!ppResult.success) return result;
  return success(
    {
      type: "binOpExpression" as const,
      operator: ppResult.result as Operator,
      left: result.result,
      right: { type: "boolean" as const, value: true },
      loc: result.result.loc,
    } as BinOpExpression,
    ppResult.rest,
  );
};

// Operator helper: parse an operator with optional surrounding whitespace.
// Allows a newline before the operator so expressions can continue on the next line:
//   let x = a
//     |> b
function wsOp(opStr: string): Parser<string> {
  return (input: string) => {
    const r1 = optionalSpacesOrNewline(input);
    if (!r1.success) return r1;
    const r2 = str(opStr)(r1.rest);
    if (!r2.success) return r2;
    const r3 = optionalSpaces(r2.rest);
    if (!r3.success) return r3;
    return { success: true as const, result: opStr, rest: r3.rest };
  };
}

// Like wsOp but with word boundary check (for keyword operators like "catch")
const wsKeyword = (kw: string): Parser<string> =>
  map(seqR(optionalSpacesOrNewline, str(kw), not(varNameChar), optionalSpaces), () => kw);

// The span of an expression built from two operands: from the start of
// the first that has a location to the end of the last. A statement that
// is a binop, `story += line` or `i++`, is recorded in the source map by
// this location, so the debugger can highlight it; without one it would
// be the one kind of statement the map skips.
function locSpanning(left: Expression, right: Expression): SourceLocation | undefined {
  const first = left.loc ?? right.loc;
  const last = right.loc ?? left.loc;
  if (!first || !last) return undefined;
  return { line: first.line, col: first.col, start: first.start, end: last.end };
}

// Build a BinOpExpression AST node
function makeBinOp(op: string): (left: Expression, right: Expression) => Expression {
  return (left, right) => ({
    type: "binOpExpression" as const,
    operator: op as Operator,
    left,
    right,
    loc: locSpanning(left, right),
  });
}

// Custom paren parser with whitespace handling.
// The default paren parser in buildExpressionParser does input[0] === "("
// with no whitespace skipping. This handles optional whitespace inside parens.
//
// After the closing `)`, try to parse an access chain (`.field`, `[i]`,
// `.method()`, `(...)`, etc.). If any chain element matches, wrap the
// result in a ValueAccess so things like `(a + b).toString()`,
// `(arr)[0]`, and `(new Foo()).method()` work as expected.
// eslint-disable-next-line prefer-const -- reassigned at the bottom of this file to break a circular dependency
let _exprParser: Parser<Expression>;
const parenParserBase: Parser<Expression> = (input: string) => {
  const openResult = char("(")(input);
  if (!openResult.success) return openResult;
  const ws1 = optionalSpaces(openResult.rest);
  if (!ws1.success) return ws1;
  const exprResult = _exprParser(ws1.rest);
  if (!exprResult.success) return failure("expected expression inside parentheses", input);
  const ws2 = optionalSpaces(exprResult.rest);
  if (!ws2.success) return ws2;
  const closeResult = char(")")(ws2.rest);
  if (!closeResult.success) return failure("expected closing parenthesis", input);

  // Try to attach an access chain to the parenthesized expression.
  const chainResult = many(chainElementParser)(closeResult.rest);
  if (chainResult.success && chainResult.result.length > 0) {
    return success(
      {
        type: "valueAccess" as const,
        base: exprResult.result as unknown as AgencyNode,
        chain: chainResult.result,
      } as ValueAccess as unknown as Expression,
      chainResult.rest,
    );
  }
  return success(exprResult.result, closeResult.rest);
};

/** A cast that parentheses directly wrap is exempt from the refused-position
 *  check, so the parser records the parentheses the type checker cannot see. */
const markParenthesized = (expr: Expression): Expression =>
  expr.type === "castExpression" ? { ...expr, parenthesized: true } : expr;

const parenParser: Parser<Expression> = map(parenParserBase, markParenthesized);

// Wrap atom to handle `<atom> is <pattern>` as an IsExpression.
// The check requires whitespace before `is` and a non-identifier char after,
// so identifiers like `island` and `isFoo` are not affected.
const atomWithIs: Parser<Expression> = (input: string) => {
  const baseResult = atom(input);
  if (!baseResult.success) return baseResult;
  const isCheck = seqC(
    // Same-line whitespace ONLY (not `spaces`, which spans newlines): an
    // arm body ending in an atom must not merge with a following line's
    // `is Type => ...` arm into one isExpression.
    many1(oneOf(" \t")),
    str("is"),
    not(varNameChar),
    optionalSpaces,
    capture(
      lazy(() => isRhsParser),
      "pattern",
    ),
  )(baseResult.rest);
  if (!isCheck.success) return baseResult;
  return success(
    {
      type: "isExpression",
      expression: baseResult.result,
      pattern: (isCheck.result as any).pattern,
    } as IsExpression,
    isCheck.rest,
  );
};

// Operator table: highest precedence first.
// Multi-char operators must come before their single-char prefixes
// (e.g., *= before *, <= before <).

// --- Type casts: `expr as Type`, `expr as Type!` ---
// No leading-whitespace requirement: _functionCallParser has already
// consumed the space after `foo()`. `as` is reserved, and an atom ending
// in an identifier has consumed every identifier character, so the word
// boundary after `as` is enough.
// Newlines are allowed before `as`: no statement can start with it, and
// after a call the newline is already gone, so same-line-only could not be
// enforced consistently.
const asKeyword = seqC(optionalSpacesOrNewline, str("as"), not(varNameChar), optionalSpaces);

// `{ key:` opens an object type. `{}` and `{ name }` do not match, so
// they stay blocks.
const objectTypeStart = seqC(
  char("{"),
  optionalSpacesOrNewline,
  many(triviaEntry),
  or(char("@"), seqC(many1WithJoin(varNameChar), optionalSpaces, optional(char("?")), char(":"))),
);

// blockParamsParser accepts zero params, one, or `(a, b)`, so this covers
// `as {`, `as x {`, and `as (a, b) {`. The brace must be on the same line.
const blockOpening = seqC(
  not(objectTypeStart),
  lazy(() => blockParamsParser),
  optionalSpaces,
  char("{"),
);

/** `as` that starts a cast, not a block. */
const castStart = seqC(asKeyword, not(blockOpening));

// `!=` and `!~` are operators, so their `!` is not a bang.
const castBang = map(optional(seqC(char("!"), not(oneOf("=~")))), (bang) => bang != null);

// parseError throws. A returned failure here would be dropped by
// buildExpressionParser and resurface as "expected node body".
//
// The message names both readings because blockOpening requires the `{` on
// the same line as the params. A block argument whose parameter list spans
// lines therefore arrives here, and "expected a type" alone would send the
// author looking for a type they never meant to write.
const castSuffixParser = memo(
  "castSuffixParser",
  seqC(
    castStart,
    captureCaptures(
      parseError(
        "expected a type after `as`, or block parameters followed by `{` on this line",
        capture(variableTypeParser, "targetType"),
        capture(castBang, "checked"),
      ),
    ),
  ),
);

type CastSuffix = { targetType: VariableType; checked: boolean };

const makeCast = (expression: Expression, suffix: CastSuffix): Expression =>
  ({
    type: "castExpression",
    expression,
    targetType: suffix.targetType,
    checked: suffix.checked,
  }) as CastExpression;

/** `inner` followed by zero or more cast suffixes, folded left to right. */
const castable = (inner: Parser<Expression>): Parser<Expression> =>
  map(seqC(capture(inner, "base"), capture(many(castSuffixParser), "casts")), ({ base, casts }) =>
    (casts as CastSuffix[]).reduce(makeCast, base as Expression),
  );

const _exprParserBase: Parser<Expression> = label(
  "an expression",
  memo(
    "exprParser",
    buildExpressionParser<Expression>(
      castable(atomWithIs),
      [
        // Precedence 7: exponentiation
        [{ op: wsOp("**"), assoc: "right" as const, apply: makeBinOp("**") }],
        // Precedence 6: multiplicative (and *=, /=)
        [
          { op: wsOp("*="), assoc: "right" as const, apply: makeBinOp("*=") },
          { op: wsOp("/="), assoc: "right" as const, apply: makeBinOp("/=") },
          { op: wsOp("*"), assoc: "left" as const, apply: makeBinOp("*") },
          { op: wsOp("/"), assoc: "left" as const, apply: makeBinOp("/") },
          { op: wsOp("%"), assoc: "left" as const, apply: makeBinOp("%") },
        ],
        // Precedence 5: additive (and +=, -=)
        [
          { op: wsOp("+="), assoc: "right" as const, apply: makeBinOp("+=") },
          { op: wsOp("-="), assoc: "right" as const, apply: makeBinOp("-=") },
          { op: wsOp("+"), assoc: "left" as const, apply: makeBinOp("+") },
          { op: wsOp("-"), assoc: "left" as const, apply: makeBinOp("-") },
        ],
        // Precedence 4: relational
        [
          { op: wsKeyword("instanceof"), assoc: "left" as const, apply: makeBinOp("instanceof") },
          { op: wsKeyword("in"), assoc: "left" as const, apply: makeBinOp("in") },
          { op: wsOp("<="), assoc: "left" as const, apply: makeBinOp("<=") },
          { op: wsOp(">="), assoc: "left" as const, apply: makeBinOp(">=") },
          { op: wsOp("<"), assoc: "left" as const, apply: makeBinOp("<") },
          { op: wsOp(">"), assoc: "left" as const, apply: makeBinOp(">") },
        ],
        // Precedence 3: equality
        [
          { op: wsOp("==="), assoc: "left" as const, apply: makeBinOp("===") },
          { op: wsOp("!=="), assoc: "left" as const, apply: makeBinOp("!==") },
          { op: wsOp("=~"), assoc: "left" as const, apply: makeBinOp("=~") },
          { op: wsOp("=="), assoc: "left" as const, apply: makeBinOp("==") },
          { op: wsOp("!~"), assoc: "left" as const, apply: makeBinOp("!~") },
          { op: wsOp("!="), assoc: "left" as const, apply: makeBinOp("!=") },
        ],
        // Precedence 2: logical AND
        [
          { op: wsOp("&&="), assoc: "right" as const, apply: makeBinOp("&&=") },
          { op: wsOp("&&"), assoc: "left" as const, apply: makeBinOp("&&") },
        ],
        // Precedence 1: logical OR, nullish coalescing
        [
          { op: wsOp("??="), assoc: "right" as const, apply: makeBinOp("??=") },
          { op: wsOp("??"), assoc: "left" as const, apply: makeBinOp("??") },
          { op: wsOp("||="), assoc: "right" as const, apply: makeBinOp("||=") },
          { op: wsOp("||"), assoc: "left" as const, apply: makeBinOp("||") },
        ],
        // Precedence 0: catch (unwrap Result with fallback)
        [{ op: wsKeyword("catch"), assoc: "left" as const, apply: makeBinOp("catch") }],
        // Precedence -1 (lowest): pipe
        [{ op: wsOp("|>"), assoc: "left" as const, apply: makeBinOp("|>") }],
      ],
      castable(parenParser),
    ),
  ),
);

/**
 * `exprParser` plus one refusal: a JavaScript ternary.
 *
 * Wraps the expression parser rather than joining the statement-level probes
 * because a ternary is always a value — of an assignment, a return, an
 * argument, an object field — and never a statement.
 */
/** `?` not followed by `.` or `?`. Optional chaining and nullish coalescing are
 *  both real Agency operators, so a bare `?` is the only ternary candidate.
 *  Built once: this runs on every successful expression parse. */
const ternaryMarker = seqC(char("?"), not(oneOf(".?")));

/** The ` a : b` part of a ternary, after its `?`. */
const ternaryTail = seqC(
  optionalSpacesOrNewline,
  lazy(() => exprParser),
  optionalSpacesOrNewline,
  char(":"),
);

/** True when `expression` ends in the `?` operator, so the `?` of a ternary
 *  written without a space (`cond? a : b`) has already been consumed. */
const endsInUnwrap = (expression: Expression): boolean =>
  expression.type === "valueAccess" &&
  expression.chain.length > 0 &&
  expression.chain[expression.chain.length - 1].kind === "unwrap";

const ternaryRefusal = (expression: Expression, rest: string): ParserFailure | null => {
  // Newlines are crossed on purpose. Prettier wraps any ternary past the line
  // limit onto three lines, so `cond\n  ? a\n  : b` is the shape a model has
  // seen most, and skipping only spaces would miss it. A statement cannot begin
  // with `?`, so a `?` on the next line is unambiguously a continuation.
  const afterExpr = optionalSpacesOrNewline(rest);
  const marker = ternaryMarker(afterExpr.success ? afterExpr.rest : rest);
  let afterMarker: string | null = null;
  if (marker.success) {
    afterMarker = marker.rest;
  } else if (endsInUnwrap(expression)) {
    afterMarker = rest;
  }
  if (afterMarker === null) return null;
  const tail = ternaryTail(afterMarker);
  if (!tail.success) return null;
  return committedFailure(TERNARY_MESSAGE, tail.rest);
};

/** `!` straight after a value, as in TypeScript's `items[0]!`. `!=` and `!~`
 *  are operators, so they are left alone. Only a `!` with no space before it
 *  is taken, because nothing valid puts one there: a prefix `!` starts a
 *  value, and the `!` of `x as Positive!` is read with the type. */
const nonNullAssertionMarker = seqC(char("!"), not(oneOf("=~")));

const nonNullAssertionRefusal = (rest: string): ParserFailure | null =>
  nonNullAssertionMarker(rest).success ? committedFailure(NON_NULL_ASSERTION_MESSAGE, rest) : null;

/** `/.../` where a value should start. Nothing in Agency begins a value with
 *  `/`, so this is a JavaScript regex unless it opens a comment. */
const jsRegexMarker = seqC(char("/"), not(oneOf("/* \n")), many1(noneOf("/\n")), char("/"));

const jsRegexRefusal = (input: string): ParserFailure | null =>
  jsRegexMarker(input).success ? committedFailure(JS_REGEX_MESSAGE, input) : null;

export const exprParser: Parser<Expression> = (input: string) => {
  const notAValue = jsRegexRefusal(input);
  if (notAValue) {
    getParseState().committedFailure = notAValue;
    return notAValue as ParserResult<Expression>;
  }
  const result = _exprParserBase(input);
  if (!result.success) return result;
  const refused =
    ternaryRefusal(result.result, result.rest) ?? nonNullAssertionRefusal(result.rest);
  if (!refused) return result;
  // The enclosing node body is wrapped in a `parseError` that would otherwise
  // win the reporting contest, so record the commit in the parse state too.
  getParseState().committedFailure = refused;
  return refused as ParserResult<Expression>;
};

// Wire up the circular reference for parenParser
_exprParser = exprParser;

export const returnStatementParser: Parser<ReturnStatement> = label(
  "a return statement",
  withLoc(
    seqC(
      set("type", "returnStatement"),
      str("return"),
      not(varNameChar),
      optional(
        captureCaptures(
          seqC(
            optionalSpaces,
            capture(
              or(
                lazy(() => guardBlockParser),
                lazy(() => matchBlockExprParser),
                lazy(() => ifExpressionParser),
                exprParser,
              ),
              "value",
            ),
          ),
        ),
      ),
      optionalSpaces,
      optionalSemicolon,
      optionalSpacesOrNewline,
    ),
  ),
);

export const gotoStatementParser: Parser<GotoStatement> = label(
  "a goto statement",
  withLoc(
    seqC(
      set("type", "gotoStatement"),
      str("goto"),
      not(varNameChar),
      optionalSpaces,
      capture(functionCallParser, "nodeCall"),
      optionalSpaces,
      optionalSemicolon,
      optionalSpacesOrNewline,
    ),
  ),
);

// =============================================================================
// interruptStatement.ts
// =============================================================================

// Namespace identifier: two or more segments separated by "::"
// e.g. "std::read", "myapp::deploy", "std::http::fetch"
// The combinator is hoisted rather than rebuilt per call: effectPatternParser
// puts this on the match-pattern and `is` hot paths, where a per-call build
// would be paid on every bare-binder arm.
const _namespaceIdentifierParser: Parser<string> = map(
  sepBy1(str("::"), many1WithJoin(varNameChar)),
  (segments) => segments.join("::"),
);
const namespaceIdentifier: Parser<string> = (input: string) => {
  const result = _namespaceIdentifierParser(input);
  if (!result.success) return result;
  if (!result.result.includes("::")) {
    return failure("expected interrupt effect with ::, e.g. std::read or myapp::deploy", input);
  }
  return result;
};

// Keywords that introduce an interrupt raise; they must never be read as a
// bare effect *label*, or `raise interrupt("x")` / `interrupt interrupt("x")`
// would silently produce effect "interrupt" instead of an unlabeled
// interrupt. (`raise interrupt(...)` is handled specially — see
// `_raiseExprParser`.)
const RESERVED_EFFECT_WORDS = ["interrupt", "raise"];

// An effect label: namespaced (`std::read`) OR bare (`deploy`). Effects are
// not required to be namespaced. Try the namespaced form first so
// multi-segment names join correctly; fall back to a single bare identifier
// (but never one of the interrupt-raising keywords).
const effectIdentifier: Parser<string> = (input: string) => {
  const ns = namespaceIdentifier(input);
  if (ns.success) return ns;
  const bare = many1WithJoin(varNameChar)(input);
  if (!bare.success) return bare;
  if (RESERVED_EFFECT_WORDS.includes(bare.result)) {
    return failure(`'${bare.result}' is a keyword and cannot be used as an effect label`, input);
  }
  return bare;
};

/** A keyword followed by a line break, a comment, or the end of the file.
 *  Any block comment counts, even one that closes on the same line, because
 *  a block comment can hide a line break. */
const aloneOnItsLine = (keyword: string): RegExp =>
  new RegExp(`^${keyword}[ \\t]*(?:\\r?\\n|${BLANK_LINE_SENTINEL}|//|/\\*|$)`);

const INTERRUPT_KEYWORD_ALONE = {
  interrupt: aloneOnItsLine("interrupt"),
  raise: aloneOnItsLine("raise"),
};

/** Refuses `interrupt` or `raise` alone on its line. Without this the
 *  keyword reads as a bare name and the next line as a statement of its
 *  own, so `interrupt` then `deploy("Ship it?")` would call `deploy` with no
 *  interrupt in front of it. */
const interruptKeywordAloneRefusal = (
  keyword: keyof typeof INTERRUPT_KEYWORD_ALONE,
  input: string,
): ParserFailure | null => {
  if (!INTERRUPT_KEYWORD_ALONE[keyword].test(input)) {
    return null;
  }
  const declined = committedFailure(
    INTERRUPT_KEYWORD_ALONE_MESSAGE(keyword),
    input.slice(keyword.length),
  );
  getParseState().committedFailure = declined;
  return declined;
};

// Core interrupt parser without trailing whitespace/semicolons (for use in expressions)
// Handles both structured `interrupt std::read("msg")` and bare `interrupt("msg")` forms.
// Bare form gets effect "unknown".
const _interruptExprParser: Parser<InterruptStatement> = (input: string) => {
  const alone = interruptKeywordAloneRefusal("interrupt", input);
  if (alone) {
    return alone as ParserResult<InterruptStatement>;
  }
  // Try structured form first: interrupt <effect>(<args>)
  const structured = seqC(
    set("type", "interruptStatement"),
    str("interrupt"),
    sameLineSpaces,
    capture(effectIdentifier, "effect"),
    captureCaptures(argumentListParser),
  )(input);
  if (structured.success) return success(structured.result as InterruptStatement, structured.rest);

  // Bare form: interrupt(<args>) — no namespace, effect defaults to "unknown"
  const bare = seqC(
    set("type", "interruptStatement"),
    str("interrupt"),
    set("effect", "unknown"),
    captureCaptures(argumentListParser),
  )(input);
  if (!bare.success) return bare;
  return success(bare.result as InterruptStatement, bare.rest);
};

export const interruptExprParser: Parser<InterruptStatement> = withLoc(_interruptExprParser);

export const interruptStatementParser: Parser<InterruptStatement> = label(
  "an interrupt statement",
  withLoc((input: string) => {
    const result = _interruptExprParser(input);
    if (!result.success) return result;
    // Consume trailing semicolon/whitespace
    const semiResult = optionalSemicolon(result.rest);
    const wsResult = optionalSpacesOrNewline(semiResult.success ? semiResult.rest : result.rest);
    return success(
      result.result,
      wsResult.success ? wsResult.rest : semiResult.success ? semiResult.rest : result.rest,
    );
  }),
);

// `raise` raises an interrupt. Like `interrupt`, it is accepted as a statement
// and as a value. Accepted forms:
//   raise interrupt("x")            — wraps an interrupt expression → effect "unknown"
//   raise interrupt std::write("x") — wraps an interrupt expression → effect "std::write"
//   raise std::write("x")           — effect shorthand → effect "std::write"
//   raise deploy("x")               — bare effect shorthand → effect "deploy"
//   raise("x")                      — bare → effect "unknown"
// Lowers to the same `interruptStatement` node as `interrupt(...)` (so codegen
// and effect inference are unchanged); the `viaRaise` marker only drives
// formatter output. NOTE: distinct from the `throw(...)` builtin (JS Error).
const _raiseExprParser: Parser<InterruptStatement> = (input: string) => {
  const alone = interruptKeywordAloneRefusal("raise", input);
  if (alone) {
    return alone as ParserResult<InterruptStatement>;
  }
  // `raise ` (keyword + at least one space) introduces the long forms. A
  // line break after the keyword was refused above, so the space is on the
  // keyword's own line.
  const head = seqC(str("raise"), sameLineSpaces)(input);
  if (head.success) {
    // `raise interrupt(...)` — wrap a full interrupt expression. This is why
    // `interrupt` is a reserved effect word: it routes here (effect "unknown"
    // or the wrapped effect) instead of being read as a label named
    // "interrupt".
    const wrapped = _interruptExprParser(head.rest);
    if (wrapped.success) {
      return success({ ...(wrapped.result as InterruptStatement), viaRaise: true }, wrapped.rest);
    }
    // `raise <effect>(args)` shorthand.
    const structured = seqC(
      set("type", "interruptStatement"),
      set("viaRaise", true),
      capture(effectIdentifier, "effect"),
      captureCaptures(argumentListParser),
    )(head.rest);
    if (structured.success) {
      return success(structured.result as InterruptStatement, structured.rest);
    }
  }
  // `raise(args)` — bare, effect "unknown" (no space before `(`).
  const bare = seqC(
    set("type", "interruptStatement"),
    set("viaRaise", true),
    str("raise"),
    set("effect", "unknown"),
    captureCaptures(argumentListParser),
  )(input);
  if (!bare.success) return bare;
  return success(bare.result as InterruptStatement, bare.rest);
};

export const raiseExprParser: Parser<InterruptStatement> = withLoc(_raiseExprParser);

export const raiseStatementParser: Parser<InterruptStatement> = label(
  "a raise statement",
  withLoc((input: string) => {
    const result = _raiseExprParser(input);
    if (!result.success) return result;
    const semiResult = optionalSemicolon(result.rest);
    const afterSemi = semiResult.success ? semiResult.rest : result.rest;
    const wsResult = optionalSpacesOrNewline(afterSemi);
    return success(result.result, wsResult.success ? wsResult.rest : afterSemi);
  }),
);

// =============================================================================
// binop.ts
// =============================================================================

// binOpParser now delegates to the unified expression parser.
// It only succeeds if the result is a BinOpExpression (not just an atom),
// preserving the original behavior for callers like bodyParser and agencyNode
// that list binOpParser as one of many alternatives.
export const binOpParser: Parser<BinOpExpression> = (input: string) => {
  const result = exprParser(input);
  if (!result.success) return result;

  if (result.result.type !== "binOpExpression") {
    return failure("expected binary expression", input);
  }

  // Consume optional trailing semicolon
  const semiResult = optionalSemicolon(result.rest);
  const finalRest = semiResult.success ? semiResult.rest : result.rest;
  return success(result.result as BinOpExpression, finalRest);
};

// =============================================================================
// blockArgument.ts
// =============================================================================

// Parse a single block parameter with optional type annotation:
//   x         — untyped (types inferred from function signature or default to any)
//   x: number — explicitly typed
const blockParamParser: Parser<FunctionParameter> = memo(
  "blockParamParser",
  seqC(
    set("type", "functionParameter"),
    capture(identifierParser, "name"),
    optional(
      captureCaptures(
        seqC(optionalSpaces, char(":"), optionalSpaces, capture(variableTypeParser, "typeHint")),
      ),
    ),
  ),
);

// Parse block parameters after "as":
//   as item { ... }           — single param
//   as (prev, attempt) { ... } — multiple params
//   as { ... }                — no params
const blockParamsParser: Parser<FunctionParameter[]> = (
  input: string,
): ParserResult<FunctionParameter[]> => {
  // Try multiple params: (a, b, c)
  const multiParser = seqC(
    char("("),
    optionalSpaces,
    capture(sepBy(comma, blockParamParser), "params"),
    optionalSpaces,
    char(")"),
  );
  const multiResult = multiParser(input);
  if (multiResult.success) {
    return success(multiResult.result.params, multiResult.rest);
  }

  // Try single param: identifier (but not "{" which means no params)
  const singleResult = blockParamParser(input);
  if (singleResult.success) {
    return success([singleResult.result], singleResult.rest);
  }

  // No params — return empty array
  return success([], input);
};

export const asParser = (input: string): ParserResult<FunctionParameter[]> => {
  const parser = seqC(str("as"), spaces, capture(blockParamsParser, "params"));
  const result = parser(input);
  if (!result.success) return success([], input); // "as" is optional, so if it doesn't match, return empty params and original input
  return success(result.result.params, result.rest);
};

// Parse a block argument. Always requires "as" keyword:
//   as params { body }     — with params
//   as { body }            — no params
export const blockArgumentParser: Parser<BlockArgument> = memo(
  "blockArgumentParser",
  seqC(
    set("type", "blockArgument"),
    set("inline", false),
    capture(asParser, "params"),
    optionalSpaces,
    char("{"),
    optionalSpacesOrNewline,
    capture(
      lazy(() => bodyParser),
      "body",
    ),
    optionalSpacesOrNewline,
    char("}"),
  ),
);

// Parse an inline block argument: \params -> expression
//   \x -> x + 1           — single param
//   \(x, i) -> x + i      — multiple params
//   \ -> "hello"           — no params
// Expression-only: the expression is wrapped in a synthetic return statement.
export const inlineBlockParser: Parser<BlockArgument> = memo(
  "inlineBlockParser",
  map(
    seqC(
      char("\\"),
      optionalSpaces,
      capture(blockParamsParser, "params"),
      optionalSpaces,
      or(str("->"), str("=>")),
      optionalSpaces,
      capture(
        lazy(() => exprParser),
        "expr",
      ),
    ),
    (result) => ({
      type: "blockArgument" as const,
      inline: true,
      params: result.params,
      body: [{ type: "returnStatement", value: result.expr } as ReturnStatement],
    }),
  ),
);

/**
 * A JavaScript arrow function in argument position, accepted as a second
 * spelling of a block argument. An expression body builds the node
 * `inlineBlockParser` builds; a braced body builds the node the `as` form
 * builds, so neither records the spelling and `agency fmt` prints canonical.
 *
 * MUST precede `exprParser` in argument position: `(n)` and `n` are both
 * ordinary expressions, so the arrow form needs first refusal on them. It
 * commits only once `=>` is present.
 */
const arrowBlockParser: Parser<BlockArgument> = memo(
  "arrowBlockParser",
  (input: string): ParserResult<BlockArgument> => {
    // `async (x) => ...` is refused with a message. `async` starts a call
    // that runs beside the statements after it, so on a block it would mean
    // something it does not do, and dropping it silently would hide that
    // from the author.
    const asyncPrefix = seqC(str("async"), spaces)(input);
    if (asyncPrefix.success) {
      const asyncArrow = seqC(blockParamsParser, optionalSpaces, str("=>"))(asyncPrefix.rest);
      if (asyncArrow.success) {
        const declined = committedFailure(ASYNC_BLOCK_MESSAGE, input);
        getParseState().committedFailure = declined;
        return declined as ParserResult<BlockArgument>;
      }
    }
    const rest = input;

    // `blockParamsParser` returns an empty list without consuming when it
    // matches nothing, so a bare `=>` would otherwise read as a zero-parameter
    // block. JavaScript requires `()` there and so do we.
    const params = blockParamsParser(rest);
    if (!params.success) return params as ParserResult<BlockArgument>;
    if (params.rest === rest) return failure("expected arrow function parameters", input);

    const arrow = seqC(optionalSpaces, str("=>"), optionalSpacesOrNewline)(params.rest);
    if (!arrow.success) return arrow as ParserResult<BlockArgument>;

    const braced = seqC(
      char("{"),
      optionalSpacesOrNewline,
      capture(
        lazy(() => bodyParser),
        "body",
      ),
      optionalSpacesOrNewline,
      char("}"),
    )(arrow.rest);
    if (braced.success) {
      return success(
        {
          type: "blockArgument" as const,
          inline: false,
          params: params.result,
          body: braced.result.body as AgencyNode[],
        },
        braced.rest,
      );
    }

    const expr = lazy(() => exprParser)(arrow.rest);
    if (!expr.success) return expr as ParserResult<BlockArgument>;
    return success(
      {
        type: "blockArgument" as const,
        inline: true,
        params: params.result,
        body: [{ type: "returnStatement", value: expr.result } as ReturnStatement],
      },
      expr.rest,
    );
  },
);

// =============================================================================
// matchBlock.ts
// =============================================================================

// `_` followed by a non-identifier char. Without the `not(varNameChar)` check,
// `_foo` would partially match as `_` and leave `foo` unconsumed.
export const defaultCaseParser: Parser<DefaultCase> = map(
  seqC(char("_"), not(varNameChar)),
  () => "_" as DefaultCase,
);

// The arm lookahead, shared by every alternative: an arm LHS is only
// accepted when the next non-space token is an arrow or a guard `if`. This
// prevents `v` from being parsed as a pattern when the user wrote `v > 5 =>`
// in the `match(x is pat)` guard form.
//
// Both arrows are accepted here for the same reason both are accepted at the
// arm itself: miss one and the LHS silently falls through to another
// alternative rather than failing, so `_ -> x` would parse as a variable
// pattern named `_` instead of the default case.
function armFollowsPattern(rest: string): boolean {
  const trimmed = rest.replace(/^[ \t]+/, "");
  return trimmed.startsWith("=>") || trimmed.startsWith("->") || /^if[^A-Za-z0-9_]/.test(trimmed);
}

// Wrap an arm-LHS alternative so it only wins when the lookahead holds.
function armGated<T>(parser: Parser<T>): Parser<T> {
  return (input: string) => {
    const result = parser(input);
    if (!result.success) {
      return result;
    }
    if (!armFollowsPattern(result.rest)) {
      return fail("arm LHS must be followed by => or an if guard")(input) as ParserResult<T>;
    }
    return result;
  };
}

// ` : Type` — the arm-level type suffix of `pattern: Type`.
const armTypeSuffixParser: Parser<{ typeHint: VariableType }> = seqC(
  optionalSpaces,
  char(":"),
  optionalSpaces,
  capture(intersectionItemParser, "typeHint"),
);

// `is Type` arm: the test-only form (`is boolean => ...`).
const isArmParser: Parser<TypePattern> = withLoc(
  map(
    seqC(
      str("is"),
      not(varNameChar),
      spaces,
      // lazy: typePatternParser is declared later in this file
      capture(
        lazy(() => typePatternParser),
        "typePattern",
      ),
    ),
    (captures: { typePattern: TypePattern }) => captures.typePattern,
  ),
) as Parser<TypePattern>;

// `_ : Type` — wildcard with a type suffix; same node as the is-form.
const wildcardSuffixParser: Parser<TypePattern> = withLoc(
  map(
    seqC(defaultCaseParser, capture(armTypeSuffixParser, "suffix")),
    (captures: { suffix: { typeHint: VariableType } }) => ({
      type: "typePattern" as const,
      pattern: null,
      typeHint: captures.suffix.typeHint,
    }),
  ),
) as Parser<TypePattern>;

// `pattern : Type` — bind-and-test. Only binders, object patterns, and
// array patterns take the suffix (the shapes the spec allows).
const patternSuffixParser: Parser<TypePattern> = withLoc((input: string) => {
  const patternResult = lazy(() => matchPatternParser)(input);
  if (!patternResult.success) {
    return patternResult;
  }
  const innerPattern = patternResult.result as MatchPattern;
  const suffixable =
    innerPattern.type === "variableName" ||
    innerPattern.type === "objectPattern" ||
    innerPattern.type === "arrayPattern";
  if (!suffixable) {
    return fail("pattern kind does not take a type suffix")(input);
  }
  const suffixResult = armTypeSuffixParser(patternResult.rest);
  if (!suffixResult.success) {
    return fail("no arm-level type suffix")(input);
  }
  return success(
    {
      type: "typePattern" as const,
      pattern: innerPattern as BindingPattern,
      typeHint: (suffixResult.result as { typeHint: VariableType }).typeHint,
    },
    suffixResult.rest,
  );
}) as Parser<TypePattern>;

// Match arm LHS parser: ordered alternatives, each gated by the arm
// lookahead, with exprParser as the final fallback. The fallback is
// load-bearing — it is how expression-guard arms (`role == "admin" =>`) in
// the `match(x is pat)` form reach the parser. Ordering: suffix forms come
// before their prefixes (`_ : T` before `_`; `s: T` before the bare binder,
// which would otherwise win and then fail the lookahead on `:`).
const caseLhsParser: Parser<unknown> = (input: string) => {
  const armResult = or(
    armGated(isArmParser),
    armGated(wildcardSuffixParser),
    armGated(patternSuffixParser),
    armGated(defaultCaseParser),
    // withLoc so every pattern caseValue carries its own span — the
    // binder-shadow warnings (AG5003) anchor diagnostics to the arm,
    // not the match head, and bare variableName patterns otherwise have no
    // loc of their own.
    armGated(withLoc(lazy(() => matchPatternParser))),
  )(input);
  if (armResult.success) {
    return armResult;
  }
  return exprParser(input);
};

// `{ ... }` after `=>` is always a block, never an object literal (JS-arrow
// rule) — this must be tried before `exprParser`'s object-literal path so
// `=> { label: "hi" }` is parsed as a (failing) statement block rather than
// an object literal expression.
const matchArmBlockParser: Parser<AgencyNode[]> = map(
  seqC(
    char("{"),
    optionalSpacesOrNewline,
    capture(
      lazy(() => bodyParser),
      "body",
    ),
    optionalSpacesOrNewline,
    char("}"),
  ),
  (result: { body: AgencyNode[] }) => result.body,
);

const matchBlockParserCaseInner: Parser<MatchBlockCase> = (
  input: string,
): ParserResult<MatchBlockCase> => {
  const parser = seqC(
    set("type", "matchBlockCase"),
    optionalSpaces,
    capture(caseLhsParser, "caseValue"),
    // Optional guard: ` if (<expr>)`
    optional(
      captureCaptures(
        seqC(
          spaces,
          str("if"),
          not(varNameChar),
          optionalSpaces,
          char("("),
          optionalSpaces,
          capture(exprParser, "guard"),
          optionalSpaces,
          char(")"),
        ),
      ),
    ),
    optionalSpaces,
    or(str("=>"), str("->")),
    optionalSpaces,
    capture(
      or(
        // A block body is remembered as such (`blockBody`), so the
        // formatter can preserve the author's choice of form.
        map(matchArmBlockParser, (body: AgencyNode[]) => ({ body, block: true })),
        // `not(char("{"))` prevents falling through to `exprParser`'s
        // object-literal path when `matchArmBlockParser` fails to parse the
        // brace's contents as statements — otherwise `=> { label: "hi" }`
        // would silently reinterpret the block as an object literal instead
        // of surfacing the statement-parse failure.
        map(
          seqC(
            not(char("{")),
            capture(
              or(
                returnStatementParser,
                gotoStatementParser,
                lazy(() => assignmentParser),
                lazy(() => matchBlockExprParser),
                exprParser,
              ),
              "n",
            ),
          ),
          (r: { n: AgencyNode }) => ({ body: [r.n], block: false }),
        ),
      ),
      "bodyForm",
    ),
    optionalSemicolon,
  );
  const result = parser(input) as ParserResult<
    Omit<MatchBlockCase, "body"> & { bodyForm: { body: AgencyNode[]; block: boolean } }
  >;
  if (!result.success) return result;
  const { bodyForm, ...caseRest } = result.result;
  return success(
    {
      ...caseRest,
      body: bodyForm.body,
      ...(bodyForm.block && { blockBody: true as const }),
    },
    result.rest,
  );
};

export const matchBlockParserCase = completeConstructEntry(matchBlockParserCaseInner);

const semicolon = seqC(optionalSpaces, char(";"), optionalSpaces);

// Core form, no trailing statement whitespace — used at expression sites.
export const matchBlockExprParser = label(
  "a match expression",
  withLoc(
    seqC(
      set("type", "matchBlock"),
      str("match"),
      optionalSpaces,
      char("("),
      // `exprParser` is declared further down this file, so the reference
      // has to be deferred past module init.
      capture(
        lazy(() => exprParser),
        "expression",
      ),
      char(")"),
      optionalSpaces,
      char("{"),
      captureCaptures(
        parseError(
          MATCH_CASES_MESSAGE,
          optionalSpacesOrNewline,
          capture(many(or(blankLineParser, commentParser, matchBlockParserCase)), "cases"),
          optionalSpaces,
          char("}"),
        ),
      ),
    ),
  ),
);

// Statement form. The outer `withLoc` overwrites the inner loc so that the
// span covers the trailing semicolon/whitespace consumption, exactly as the
// original single-withLoc parser did (source maps record statement locs, so
// the statement form's span must stay byte-identical to the old behavior).
export const matchBlockParser: Parser<MatchBlock> = label(
  "a match block",
  withLoc(
    map(
      seqC(capture(matchBlockExprParser, "block"), optionalSemicolon, optionalSpacesOrNewline),
      (r: { block: MatchBlock }) => r.block,
    ),
  ),
);

// =============================================================================
// importStatement.ts
// =============================================================================

// Helper parser for quoted file paths - supports both single and double quotes
const doubleQuotedPath: Parser<{ path: string }> = seqC(
  char('"'),
  capture(many1Till(char('"')), "path"),
  char('"'),
);

const singleQuotedPath: Parser<{ path: string }> = seqC(
  char("'"),
  capture(many1Till(char("'")), "path"),
  char("'"),
);

const quotedPath: Parser<string> = map(or(doubleQuotedPath, singleQuotedPath), (res) => res.path);

export const importNodeStatmentParser: Parser<ImportNodeStatement> = withLoc(
  memo(
    "importNodeStatement",
    seqC(
      set("type", "importNodeStatement"),
      str("import"),
      spaces,
      or(str("nodes"), str("node")),
      captureCaptures(
        parseError(
          "expected a statement of the form `import nodes { x, y } from 'filename.agency'`",
          spaces,
          char("{"),
          optionalSpacesOrNewline,
          captureCaptures(
            commaDelimitedListCaptures(
              identifierParser,
              IMPORT_NODE_LIST,
              "importedNodes",
              "nodeTrivia",
            ),
          ),
          optionalSpacesOrNewline,
          char("}"),
          spaces,
          str("from"),
          spaces,
          capture(quotedPath, "agencyFile"),
          optionalSemicolon,
          optional(newline),
        ),
      ),
    ),
  ),
);

const nameWithOptionalAlias: Parser<{ name: string | Hole; alias: string | undefined }> = or(
  // A hole specifier (`import { #tool } from ...`) — templates only. No
  // alias: the filler decides the real name, so there is nothing to bind.
  map(
    lazy(() => identifierHoleParser),
    (hole) => ({
      name: hole as string | Hole,
      alias: undefined as string | undefined,
    }),
  ),
  map(
    seqC(
      // The exported name is not bound in Agency scope, only the alias is, so
      // `import { __wbindgen_malloc as alloc }` can reach a JS export.
      capture(many1WithJoin(varNameChar), "name"),
      spaces,
      str("as"),
      spaces,
      capture(callableNameParser, "alias"),
    ),
    (r) => ({ name: r.name as string | Hole, alias: r.alias as string }),
  ),
  map(seqC(capture(callableNameParser, "name")), (r) => ({
    name: r.name as string | Hole,
    alias: undefined as string | undefined,
  })),
);

// A named import/export item, optionally carrying a retry-safety marker.
// `destructive` and `idempotent` are the two markers; an unmarked item
// carries neither. (There is no `safe` — it was removed.)
const markedNameItem = or(
  map(seqC(str("destructive "), captureCaptures(nameWithOptionalAlias)), (r) => ({
    name: r.name,
    alias: r.alias as string | undefined,
    isDestructive: true,
    isIdempotent: false,
  })),
  map(seqC(str("idempotent "), captureCaptures(nameWithOptionalAlias)), (r) => ({
    name: r.name,
    alias: r.alias as string | undefined,
    isDestructive: false,
    isIdempotent: true,
  })),
  map(nameWithOptionalAlias, (r) => ({
    name: r.name,
    alias: r.alias,
    isDestructive: false,
    isIdempotent: false,
  })),
);

const namedImportParser: Parser<NamedImport> = memo(
  "namedImportParser",
  map(
    seqC(
      char("{"),
      optionalSpacesOrNewline,
      captureCaptures(
        commaDelimitedListCaptures(markedNameItem, IMPORT_NAME_LIST, "items", "nameTrivia"),
      ),
      optionalSpacesOrNewline,
      char("}"),
    ),
    (result) => {
      const importedNames: (string | Hole)[] = [];
      const destructiveNames: string[] = [];
      const idempotentNames: string[] = [];
      const aliases: Record<string, string> = {};
      for (const item of result.items) {
        importedNames.push(item.name);
        // Aliases and retry-safety markers only attach to real names; the
        // hole path never produces them.
        if (typeof item.name !== "string") continue;
        if (item.alias) {
          aliases[item.name] = item.alias;
        }
        if (item.isDestructive) {
          destructiveNames.push(item.name);
        }
        if (item.isIdempotent) {
          idempotentNames.push(item.name);
        }
      }
      const node: NamedImport = {
        type: "namedImport" as const,
        importedNames,
        aliases,
      };
      if (result.nameTrivia) {
        node.nameTrivia = result.nameTrivia;
      }
      if (destructiveNames.length > 0) {
        node.destructiveNames = destructiveNames;
      }
      if (idempotentNames.length > 0) {
        node.idempotentNames = idempotentNames;
      }
      return node;
    },
  ),
);

const namespaceImportParser: Parser<NamespaceImport> = memo(
  "namespaceImportParser",
  seqC(
    many1Till(spaces),
    spaces,
    str("as"),
    spaces,
    capture(callableNameParser, "importedNames"),
    set("type", "namespaceImport"),
  ),
);

const defaultImportParser: Parser<DefaultImport> = memo(
  "defaultImportParser",
  seqC(capture(callableNameParser, "importedNames"), set("type", "defaultImport")),
);

const importNameTypeParser: Parser<ImportNameType[]> = sepBy(
  comma,
  or(namedImportParser, namespaceImportParser, defaultImportParser),
);

export const importStatmentParser: Parser<ImportStatement> = withLoc(
  map(
    memo(
      "importStatement",
      seqC(
        set("type", "importStatement"),
        str("import"),
        captureCaptures(
          parseError(
            "expected a statement of the form `import { x, y } from 'filename'`",
            spaces,
            // `import test { … }` marks a test-only import. The peek({)
            // disambiguates from a default import named `test` (`import test
            // from …`, `import test, { bar } from …`): `optional` backtracks
            // fully when `test` is not immediately followed by `{` (same
            // precedent as the `static const` lookahead in
            // optimizeAssignmentPrefixParser).
            capture(
              optional(map(seqC(str("test"), spaces, peek(char("{"))), () => true)),
              "testOnly",
            ),
            capture(importNameTypeParser, "importedNames"),
            spaces,
            str("from"),
            spaces,
            oneOf(`'"`),
            capture(many1Till(oneOf(`'"`)), "modulePath"),
            oneOf(`'"`),
            optionalSemicolon,
            optional(newline),
          ),
        ),
      ),
    ),
    (result) => {
      // `optional` records null on failure; keep the key absent on normal
      // imports so exact-match AST comparisons and `agency ast` JSON stay clean.
      const { testOnly, ...rest } = result;
      const out: ImportStatement = {
        ...rest,
        isAgencyImport: isAgencyImport(result.modulePath),
      };
      if (testOnly) {
        out.testOnly = true;
      }
      return out;
    },
  ),
);

// =============================================================================
// exportFromStatement.ts — `export { x } from "..."` and `export * from "..."`
// =============================================================================

const namedExportBodyParser = map(
  seqC(
    char("{"),
    optionalSpacesOrNewline,
    captureCaptures(
      commaDelimitedListCaptures(markedNameItem, EXPORT_NAME_LIST, "items", "nameTrivia"),
    ),
    optionalSpacesOrNewline,
    char("}"),
  ),
  (result) => {
    const names: string[] = [];
    const destructiveNames: string[] = [];
    const idempotentNames: string[] = [];
    const aliases: Record<string, string> = {};
    for (const item of result.items) {
      // Hole specifiers are an import-only feature; an export-from list
      // carries real names.
      if (typeof item.name !== "string") continue;
      names.push(item.name);
      if (item.alias) aliases[item.name] = item.alias;
      if (item.isDestructive) destructiveNames.push(item.name);
      if (item.isIdempotent) idempotentNames.push(item.name);
    }
    const body: NamedExportBody = {
      kind: "namedExport" as const,
      names,
      aliases,
    };
    if (result.nameTrivia) {
      body.nameTrivia = result.nameTrivia;
    }
    if (destructiveNames.length > 0) {
      body.destructiveNames = destructiveNames;
    }
    if (idempotentNames.length > 0) {
      body.idempotentNames = idempotentNames;
    }
    return body;
  },
);

const starExportBodyParser = map(char("*"), () => ({
  kind: "starExport" as const,
}));

const exportBodyParser = or(namedExportBodyParser, starExportBodyParser);

// Note: deliberately uses plain `seqC` (not `parseError`) so that the parser
// fails cleanly on inputs like `export def foo()` and `or` falls through to
// functionParser, graphNodeParser, etc.
export const exportFromStatementParser: Parser<ExportFromStatement> = withLoc(
  map(
    memo(
      "exportFromStatement",
      seqC(
        set("type", "exportFromStatement"),
        str("export"),
        spaces,
        capture(exportBodyParser, "body"),
        spaces,
        str("from"),
        spaces,
        oneOf(`'"`),
        capture(many1Till(oneOf(`'"`)), "modulePath"),
        oneOf(`'"`),
        optionalSemicolon,
        optional(newline),
      ),
    ),
    (result) => ({ ...result, isAgencyImport: isAgencyImport(result.modulePath) }),
  ),
);

// =============================================================================
// function.ts (the big one — assignment, body, nodes, functions, loops, etc.)
// =============================================================================

// Destructuring assignment: `let [a, b] = expr` or `const { x, y } = expr`.
// Tried before the regular assignment parser. Sets variableName to a
// sentinel "__destructured" and records the BindingPattern in `pattern`.
const _destructuringAssignmentParser: Parser<Assignment> = (input: string) => {
  const parser = seqC(
    set("type", "assignment"),
    optionalSpaces,
    capture(or(str("let"), str("const")), "declKind"),
    spaces,
    capture(
      or(
        lazy(() => arrayBindingPatternParser),
        lazy(() => objectBindingPatternParser),
      ),
      "pattern",
    ),
    optionalSpaces,
    char("="),
    optionalSpaces,
    capture(
      or(
        lazy(() => guardBlockParser),
        lazy(() => messageThreadParser),
        exprParser,
      ),
      "value",
    ),
    optionalSemicolon,
    optionalSpacesOrNewline,
  );
  const result = parser(input);
  if (!result.success) return result;
  const r = result.result as any;
  return success(
    {
      type: "assignment",
      declKind: r.declKind,
      pattern: r.pattern,
      variableName: "__destructured",
      value: r.value,
    } as Assignment,
    result.rest,
  );
};

const _assignmentParserInner: Parser<Assignment> = (input: string) => {
  // Try destructuring assignment first (let/const + binding pattern + `=` + value).
  const destructuringResult = _destructuringAssignmentParser(input);
  if (destructuringResult.success) return destructuringResult;

  const parser = trace(
    "assignmentParser",
    seqC(
      set("type", "assignment"),
      optionalSpaces,
      optional(captureCaptures(seqC(capture(or(str("let"), str("const")), "declKind"), spaces))),
      capture(_valueAccessParser, "target"),
      optionalSpaces,
      optional(
        captureCaptures(
          seqC(
            char(":"),
            optionalSpaces,
            capture(variableTypeParser, "typeHint"),
            capture(optional(map(str("!"), () => true)), "validated"),
          ),
        ),
      ),
      optionalSpaces,
      char("="),
      optionalSpaces,
      capture(
        or(
          lazy(() => guardBlockParser),
          lazy(() => messageThreadParser),
          lazy(() => matchBlockExprParser),
          lazy(() => ifExpressionParser),
          exprParser,
        ),
        "value",
      ),
      optionalSemicolon,
      optionalSpacesOrNewline,
    ),
  );
  const result = parser(input);
  if (!result.success) return result;

  const target = result.result.target;
  let variableName: string;
  let accessChain: AccessChainElement[] | undefined;

  if (target.type === "variableName") {
    variableName = target.value;
  } else if (target.type === "valueAccess") {
    if (target.base.type !== "variableName") {
      return failure("assignment target must start with a variable name", input);
    }
    variableName = target.base.value;
    accessChain = target.chain;
  } else {
    return failure("invalid assignment target", input);
  }

  const parsed = result.result as any;

  // Reject let/const with access chains (e.g., "let obj.x = 1")
  if (parsed.declKind && accessChain) {
    return failure("cannot use 'let' or 'const' with property/index assignment", input);
  }

  const { target: _target, validated: _validated, value, ...rest } = parsed;
  const out: Assignment = { ...rest, variableName, value, accessChain };
  if (_validated) out.validated = true;
  return success(out, result.rest);
};
export const assignmentParser: Parser<Assignment> = label(
  "an assignment",
  withLoc(_assignmentParserInner),
);

const staticKeywordParser: Parser<boolean> = or(
  map(seqC(str("static"), spaces), () => true),
  succeed(false),
);

const optimizeAssignmentPrefixParser: Parser<boolean> = or(
  map(seqC(str("static"), spaces, peek(str("const"))), () => true),
  map(peek(or(str("const"), str("let"))), () => false),
);

const optimizeAssignmentParser: Parser<Assignment> = (input: string): ParserResult<Assignment> => {
  const parser = seqC(
    str("optimize"),
    spaces,
    capture(optimizeAssignmentPrefixParser, "isStatic"),
    capture(assignmentParser, "assignment"),
  );
  const result = parser(input);
  if (!result.success) return result;

  const assignment = result.result.assignment;
  if (!assignment.declKind) {
    return failure(
      "optimize requires 'let' or 'const' (e.g., 'optimize const prompt = ...')",
      input,
    );
  }
  if (result.result.isStatic && assignment.declKind !== "const") {
    return failure(
      "static requires 'const' (e.g., 'static const x = 1'). Static variables are immutable.",
      input,
    );
  }

  const out = { ...assignment, optimize: true };
  if (result.result.isStatic) out.static = true;
  return success(out, result.rest);
};

/**
 * The start of a secret declaration: `secret`, a name, then `=` or `:`.
 * `secret = 5` and `secret == x` are not one: there `secret` is an ordinary
 * variable.
 */
const secretDeclarationStart: Parser<unknown> = seqC(
  str("secret"),
  many1(oneOf(" \t")),
  many1WithJoin(varNameChar),
  optionalSpaces,
  or(char(":"), seqC(char("="), not(char("=")))),
);

function startsSecretDeclaration(input: string): boolean {
  return peek(secretDeclarationStart)(input).success;
}

/** The keyword of a secret declaration, read only when a declaration follows. */
const secretKeywordParser: Parser<unknown> = seqC(
  peek(secretDeclarationStart),
  str("secret"),
  many1(oneOf(" \t")),
);

/** The declared type of every secret: `string | null`. */
const SECRET_TYPE: VariableType = {
  type: "unionType",
  types: [
    { type: "primitiveType", value: "string" },
    { type: "primitiveType", value: "null" },
  ],
};

/** A failure that `or` and `many` do not backtrack past, and whose message
 *  is the one the user sees. See bodyDeclarationParser for why the parse
 *  state is set by hand. */
function refuseSecret(message: string, input: string): ParserResult<never> {
  const declined = committedFailure(message, input);
  getParseState().committedFailure = declined;
  return declined as ParserResult<never>;
}

/**
 * `secret KEY = env("API_KEY")`: a global secret. It is an assignment with
 * `secret: true`, so a trailing `with approve` and the checks on a
 * module-level `const` apply to it unchanged.
 *
 * The call's arguments are saved in every checkpoint and the call is made
 * again on every resume, which a block or a spread cannot offer. The type
 * checker reports a value that is not a call (`secretChecks.ts`).
 */
const secretDeclarationParser: Parser<Assignment> = (input: string) => {
  const result = seqC(secretKeywordParser, capture(assignmentParser, "assignment"))(input);
  if (!result.success) return result;
  const assignment = result.result.assignment;
  const value = assignment.value;
  if (assignment.typeHint !== undefined) {
    return refuseSecret(
      "A secret takes no type. It is a string, or null when it is not set.",
      input,
    );
  }
  if (
    value.type === "functionCall" &&
    (value.block !== undefined || value.arguments.some((arg) => arg.type === "splat"))
  ) {
    return refuseSecret(
      "The call of a secret takes plain arguments: no block and no '...' spread. Its arguments are saved and the call is made again when the program resumes.",
      input,
    );
  }
  return success(
    { ...assignment, declKind: "const" as const, secret: true, typeHint: SECRET_TYPE },
    result.rest,
  );
};

// Parse "export" and "static" in any order before "let"/"const"
export const modifiedAssignmentParser: Parser<Assignment> = withLoc((input: string) => {
  let rest = input;
  let isExported = false;
  let isStatic = false;

  const secretResult = secretDeclarationParser(rest);
  if (secretResult.success || startsSecretDeclaration(rest)) {
    return secretResult;
  }

  const optimizeResult = optimizeAssignmentParser(rest);
  if (optimizeResult.success) {
    return optimizeResult;
  }

  // Try up to 2 legacy modifiers in any order
  for (let i = 0; i < 2; i++) {
    if (!isExported) {
      const exportResult = exportKeywordParser(rest);
      if (exportResult.success && exportResult.result) {
        isExported = true;
        rest = exportResult.rest;
        if (/^optimize\b/.test(rest.trimStart())) {
          return failure("export optimize declarations are unsupported in v1", input);
        }
        continue;
      }
    }
    if (!isStatic) {
      const staticResult = staticKeywordParser(rest);
      if (staticResult.success && staticResult.result) {
        isStatic = true;
        rest = staticResult.rest;
        continue;
      }
    }
    break;
  }

  // If no modifiers found, this parser doesn't match
  if (!isExported && !isStatic) return failure("expected 'export', 'static', or 'optimize'", input);

  if (startsSecretDeclaration(rest)) {
    return refuseSecret(
      isStatic
        ? "'static secret' is not supported. A secret is read again at the start of every run and on every resume, so declare it as 'secret NAME = ...'."
        : "A secret cannot be exported. Export a function that uses it instead.",
      input,
    );
  }

  const result = assignmentParser(rest);
  if (!result.success) return result;

  if (isStatic && result.result.declKind !== "const") {
    return failure(
      "static requires 'const' (e.g., 'static const x = 1'). Static variables are immutable.",
      input,
    );
  }

  // export requires a declaration (let or const), not a bare reassignment
  if (isExported && !result.result.declKind) {
    return failure("export requires 'let' or 'const' (e.g., 'export const x = 1')", input);
  }

  const out = { ...result.result };
  if (isExported) out.exported = true;
  if (isStatic) out.static = true;
  return success(out, result.rest);
});

/**
 * `switch` is a construct Agency deliberately does not have — `match` differs
 * in ways that matter (no fall-through, exhaustiveness checking), so an author
 * reaching for `switch` is reasoning about the wrong thing and should be told,
 * not silently accommodated.
 *
 * The probe requires a labelled `case ...:` or `default:` arm rather than
 * stopping at `switch (`. `switch` is a legal identifier, and the standard
 * library already has a `std::git::switch` effect, so a bare `switch(...)` can
 * be an ordinary call — possibly one taking a block. The label's `:` is what
 * makes the shape unmistakable: a block that merely *starts* with something
 * named `case` (say `case(1)`) is ordinary Agency and must still parse.
 *
 * The condition is scanned to the opening `{`, not to the first `)`. Stopping
 * at `)` declines on `switch (f(x))`, where the first `)` closes the inner
 * call — and switching on a computed value is at least as common as switching
 * on a name. The trade is a `)` in the condition for a `{` in the condition
 * (`switch ({ a: 1 }.a)`), which is the rarer shape.
 *
 * The cost of that precision: `switch (x) { 1 => ... }`, mixing the two
 * syntaxes, is not caught and still gets a generic error.
 *
 * Commits the failure rather than returning a plain one for the same reason
 * `bodyDeclarationParser` does — a plain failure would be shadowed by a
 * sibling alternative in the enclosing `or(...)`.
 */
const switchStatementParser: Parser<never> = (input: string) => {
  const probe = seqC(
    str("switch"),
    optionalSpaces,
    char("("),
    many(noneOf("{")),
    char("{"),
    optionalSpacesOrNewline,
    or(
      // `case <expr>:` — the space is required, which is what keeps `case(1)`
      // (an ordinary call) from matching.
      seqC(str("case"), spaces, many1(noneOf(":\n{}")), char(":")),
      seqC(str("default"), optionalSpaces, char(":")),
    ),
  );
  const probed = probe(input);
  if (!probed.success) return failure("", input);
  const declined = committedFailure(SWITCH_MESSAGE, probed.rest);
  getParseState().committedFailure = declined;
  return declined as ParserResult<never>;
};

/**
 * A C-style `for (let i = 0; i < n; i++)`. Without this the author gets
 * "expected `(` to open for loop condition", which is actively misleading —
 * there IS a `(`; what the parser could not find is the `in`.
 *
 * The probe keys on the initializer shape (an optional declaration keyword, a
 * name, then `=`) rather than scanning for a `;`. Scanning would misfire on a
 * semicolon inside a string, as in `for (x in ["a;b"])`.
 *
 * Commits the failure rather than returning a plain one, so a sibling
 * alternative in the enclosing `or(...)` cannot shadow the message.
 */
const cStyleForParser: Parser<never> = (input: string) => {
  const probe = seqC(
    str("for"),
    optionalSpaces,
    char("("),
    optionalSpaces,
    optional(seqC(oneOfStr(["let", "const", "var"]), spaces)),
    many1WithJoin(varNameChar),
    optionalSpaces,
    char("="),
    not(char("=")),
  );
  const probed = probe(input);
  if (!probed.success) return failure("", input);
  const declined = committedFailure(C_STYLE_FOR_MESSAGE, probed.rest);
  getParseState().committedFailure = declined;
  return declined as ParserResult<never>;
};

/**
 * `let subject: string` with no `= value`. Without this the assignment parser
 * fails at the end of the line and the message lands on the next statement.
 */
export const declarationWithoutValueParser: Parser<never> = (input: string) => {
  const probe = seqC(
    oneOfStr(["let", "const"]),
    spaces,
    many1WithJoin(varNameChar),
    optionalSpaces,
    optional(
      seqC(
        char(":"),
        optionalSpaces,
        lazy(() => variableTypeParser),
      ),
    ),
    optionalSpaces,
    or(oneOf(`\n;}${BLANK_LINE_SENTINEL}`), str("//"), eof),
  );
  const probed = probe(input);
  if (!probed.success) return failure("", input);
  const declined = committedFailure(DECLARATION_WITHOUT_VALUE_MESSAGE, input);
  getParseState().committedFailure = declined;
  return declined as ParserResult<never>;
};

/**
 * `const double = (n) => n * 2`. Blocks in Agency are arguments, not values,
 * so this is not a gap in `arrowBlockParser` — the canonical `\\n -> n * 2`
 * fails in the same position for the same reason. What was missing is the
 * message: it landed on the body parser's catch-all with no position.
 *
 * Detects both spellings, since the canonical one deserves the message too.
 */
const blockAsValueParser: Parser<never> = (input: string) => {
  const head = seqC(
    oneOfStr(["const", "let"]),
    spaces,
    many1WithJoin(varNameChar),
    optionalSpaces,
    char("="),
    not(char("=")),
    optionalSpaces,
  )(input);
  if (!head.success) return failure("", input);

  const arrow = seqC(
    optional(seqC(str("async"), spaces)),
    blockParamsParser,
    optionalSpaces,
    str("=>"),
  )(head.rest);
  const backslash = seqC(
    char("\\"),
    optionalSpaces,
    blockParamsParser,
    optionalSpaces,
    str("->"),
  )(head.rest);
  if (!arrow.success && !backslash.success) return failure("", input);

  const declined = committedFailure(BLOCK_AS_VALUE_MESSAGE, head.rest);
  getParseState().committedFailure = declined;
  return declined as ParserResult<never>;
};

/**
 * Decline a statement that starts like a `node` or `def` declaration.
 *
 * A call may take a trailing block and keywords are not reserved in
 * expression position, so `node main() { ... }` in a body otherwise parses
 * as the name `node` followed by a call to `main`. That tree compiles and
 * fails at run time with `node is not defined`. Declining removes the
 * reading; inside a code literal it is also what lets kind inference fall
 * through to the program parser, where a declaration belongs.
 *
 * The probe mirrors the real declaration prefix — keyword, whitespace,
 * name, `(` — the same shape `graphNodeParser` and `_baseFunctionParser`
 * consume, and it reuses `varNameChar`, this file's single definition of an
 * identifier character. Requiring the `(` is what keeps ordinary uses of
 * `node` as a variable out of the decline: `node.run()` and `node + 1` fail
 * at the whitespace, `node (x)` and `node is string` fail for want of a
 * name-then-paren, `nodeCount()` fails because `str("node")` is not
 * followed by whitespace.
 *
 * `committedFailure`, never plain `failure` and never `parseError`. A plain
 * failure means "try the next alternative", and the alternatives below
 * include the parsers that read `node` as a name — the decline would do
 * nothing at all. `parseError` throws, which escapes
 * `parseCodeLiteralBody`'s statements attempt and abandons the program
 * attempt, the bug `bodyReservedModifierParser` causes for `static const`.
 * A committed failure stops backtracking without throwing, which is exactly
 * the job; same pattern as the nested-literal directive above.
 */
const bodyDeclarationParser: Parser<never> = (input: string) => {
  const probe = seqC(
    or(str("node"), str("def"), str("function")),
    many1(space),
    many1WithJoin(varNameChar),
    optionalSpaces,
    char("("),
  );
  const probed = probe(input);
  if (!probed.success) {
    return failure("", input);
  }
  const declined = committedFailure(BODY_DECLARATION_MESSAGE, probed.rest);
  // Record it in the preferred-message slot, which is what `committed()`
  // does for the failures it produces (tarsec combinators.js:226) and what
  // both of `parseAgency`'s failure exits read. Marking the RESULT
  // committed only stops `or` and `many` from backtracking; without the
  // slot this message loses to the enclosing `parseError` throw — a node
  // body is wrapped in one, so the user would get "expected node body"
  // instead of being told what is actually wrong. Position comes from
  // `probed.rest`, past the declaration name, so the squiggle lands on the
  // declaration rather than at the start of the statement.
  getParseState().committedFailure = declined;
  return declined as ParserResult<never>;
};

const bodyOptimizeAssignmentParser: Parser<Assignment> = (input: string) => {
  const result = modifiedAssignmentParser(input);
  if (!result.success) return result;
  if (result.result.optimize) return result;
  return failure("expected optimize assignment", input);
};

const bodyReservedModifierParser: Parser<never> = (input: string) => {
  if (startsSecretDeclaration(input)) {
    return parseError(
      "A secret can only be declared at the top level of a file, outside every node and function.",
      fail("secret declaration in a body"),
    )(input) as ParserResult<never>;
  }
  const probe = seqC(
    or(str("static"), str("export")),
    spaces,
    or(str("const"), str("let"), str("static"), str("optimize")),
  );
  if (!probe(input).success) return failure("", input);
  return parseError(
    BODY_RESERVED_MODIFIER_MESSAGE,
    fail("body declaration modifier"),
  )(input) as ParserResult<never>;
};

/**
 * `static <expression-statement>` at module top level. Routes a bare
 * statement (function call, value access, interrupt) into Phase A so
 * it runs once per process instead of once per agent run. Mirrors the
 * existing `static const`.
 *
 * Probe-and-commit design (matches `reservedClassParser`'s handling
 * of `class`): when the input doesn't start with `static`, we decline
 * silently (`failure("", input)`) so we don't pollute unrelated
 * top-level parse failures. Once the `static` keyword is consumed we
 * commit fatally to any subsequent error, because the alternatives
 * list would otherwise let `or(...)` backtrack and reinterpret
 * `static` as a bare identifier, producing nonsense AST.
 *
 * Routing on what follows `static`:
 *   - `const` → silently decline so `modifiedAssignmentParser` (tried
 *     before this one in the top-level list) owns `static const`.
 *   - `let`   → fatal: tell the user to use `static const` or
 *     `static <expr>`. `modifiedAssignmentParser` rejects this too but
 *     only recoverably, so without a fatal commit here the error
 *     would be lost to backtracking.
 *   - `<ident>\s*=` → fatal: `static foo = 1` would otherwise be
 *     half-eaten as `staticStatement(foo)` and then fail at `=` with
 *     a confusing message; reject it explicitly with the same
 *     actionable guidance as `static let`.
 *   - anything else → try `interruptStatement | functionCall |
 *     valueAccess` and fatally surface any inner-parse failure.
 *
 * Wraps the inner statement in a `StaticStatement` AST node; the
 * section assembler (`partitionProgram`) unwraps the wrapper and
 * routes the inner statement into `staticInitTagged`. After partition
 * the wrapper never appears again — downstream codegen sees only the
 * inner statement.
 */

export const staticStatementParser: Parser<StaticStatement> = withLoc((input: string) => {
  const kwResult = seqC(str("static"), spaces)(input);
  if (!kwResult.success) {
    // Probe failed — decline silently so we don't contribute a
    // misleading "expected 'static'" message to unrelated top-level
    // parse failures. Matches `reservedClassParser`'s convention.
    return failure("", input);
  }
  const rest = kwResult.rest;
  // `static const` belongs to `modifiedAssignmentParser`. Decline
  // silently so its success path runs (it's tried before this
  // parser in the top-level alternatives list).
  if (/^const\b/.test(rest)) {
    return failure("", input);
  }
  if (/^let\b/.test(rest)) {
    return parseError(
      STATIC_LET_MESSAGE,
      fail("static let"),
    )(input) as ParserResult<StaticStatement>;
  }
  // `static <ident> = ...` would otherwise be half-eaten as a bare
  // statement whose inner is a variableName, and the trailing `=`
  // would surface as a confusing "unexpected token" downstream.
  // Reject up-front so the user gets the actionable "use `static
  // const`" guidance instead.
  if (/^[A-Za-z_][A-Za-z0-9_]*\s*=(?!=)/.test(rest)) {
    return parseError(
      STATIC_ASSIGN_MESSAGE,
      fail("static <name> ="),
    )(input) as ParserResult<StaticStatement>;
  }
  const innerParser = or(interruptStatementParser, functionCallParser, valueAccessParser);
  const innerResult = innerParser(rest);
  if (!innerResult.success) {
    // Fatal: once we've consumed `static`, any subsequent failure
    // must surface — recoverable failure would let `or(...)`
    // reinterpret `static` as an identifier and yield nonsense AST.
    return parseError(
      STATIC_INNER_MESSAGE,
      fail("static <expr>"),
    )(input) as ParserResult<StaticStatement>;
  }
  return success(
    { type: "staticStatement", statement: innerResult.result as AgencyNode },
    innerResult.rest,
  );
});

// Doc strings are parsed identically to multi-line strings. Trimming of
// the leading/trailing indentation is applied at the points that
// actually need normalized text — the LLM tool-description emitter
// (`typescriptBuilder.buildToolDefinition`) and the human-display
// helper (`utils/docStringText`) — so the parser preserves the source
// faithfully for the formatter to round-trip.
export const docStringParser = multiLineStringParser;

const _bodyNodeParser: Parser<AgencyNode> = memo(
  "bodyNodeParser",
  or(
    keywordParser,
    effectSetDeclParser,
    effectDeclParser,
    typeAliasParser,
    tagParser,
    bodyReservedModifierParser,
    // Next to bodyReservedModifierParser because it does the same job: both
    // decline a top-level-only declaration written inside a body. This one
    // must sit ahead of assignmentParser / binOpParser / valueAccessParser,
    // which are what would otherwise read `node` as a name.
    bodyDeclarationParser,
    // Both decline a construct Agency deliberately does not have, replacing an
    // unhelpful generic failure with a message naming the Agency equivalent.
    // `cStyleForParser` MUST precede `forLoopParser`, which would otherwise
    // report a missing `(` that is plainly present.
    switchStatementParser,
    cStyleForParser,
    declarationWithoutValueParser,
    blockAsValueParser,
    // `let res = handle (expr) with H` — expression-position handle (#926).
    // Ahead of withModifierParser/assignmentParser: `handle (…)` is not a valid
    // RHS expression, so those would fail partway and leave `with H` dangling.
    lazy(() => handleExprAssignmentParser),
    // withModifierParser must be tried before returnStatementParser/
    // assignmentParser so that `return foo() with approve` and
    // `const x = foo() with approve` don't get partially consumed by
    // the inner statement parser, which would leave `with approve`
    // dangling and unparseable. bodyReservedModifierParser sits before
    // it so top-level-only `static`/`export` declarations are still
    // rejected inside function and node bodies.
    // Ahead of withModifierParser, which tries a function call first. A call
    // may take a block, so `match(y) {` reads as a call to `match` with the
    // arms as its block, and a guarded arm (`y if (y > 2) => ...`) then reads
    // as an `if` statement with no `{`, which is a hard error.
    lazy(() => matchBlockParser),
    lazy(() => withModifierParser),
    returnStatementParser,
    gotoStatementParser,
    raiseStatementParser,
    interruptStatementParser,
    lazy(() => forLoopParser),
    lazy(() => whileLoopParser),
    lazy(() => parallelBlockParser),
    lazy(() => seqBlockParser),
    lazy(() => destructiveBlockParser),
    lazy(() => ifParser),
    lazy(() => messageThreadParser),
    lazy(() => guardBlockParser),
    lazy(() => handleBlockParser),
    lazy(() => finalizeBlockParser),
    debuggerParser,
    multiLineCommentParser,
    commentParser,
    skillParser,
    bodyOptimizeAssignmentParser,
    assignmentParser,
    // Ahead of binOpParser deliberately: order IS the sort tie-break. A bare
    // hole occupying the whole statement gets sort "statements" here; a hole
    // inside a larger expression fails statementHoleParser's boundary check
    // and reaches binOpParser, whose operand path assigns sort "expr". (The
    // parser-ordering exemption in docs/dev/contributing/anti-patterns.md covers this.)
    lazy(() => statementHoleParser),
    // A bare `$( gen() )` occupying a whole statement needs its own entry:
    // binOpParser below rejects anything that is not a binOpExpression, and
    // the remaining alternatives (valueAccess, literal) do not start at `$`.
    // So statement position never reaches baseAtom's spliceParser.
    lazy(() => statementSpliceParser),
    binOpParser,
    booleanParser,
    valueAccessParser,
    literalParser,
    blankLineParser,
    newLineParser,
  ),
);

/** What may follow a statement on its own line: the block's `}`, a `//`
 *  comment, a line ending the statement did not take, or the end of the
 *  text. */
const afterStatement = or(char("}"), str("//"), char(BLANK_LINE_SENTINEL), newline, eof);

/** `/* ... *\/` comments, and the spaces around them, at the start of a
 *  text. A comment after a statement does not end its line: in
 *  `print(1) /* note *\/ print(2)` the second call is still on the line of
 *  the first. So the check looks at what comes after the comments. */
const BLOCK_COMMENTS = /^(?:[ \t]*\/\*[\s\S]*?\*\/)*[ \t]*/;

function pastBlockComments(rest: string): string {
  return rest.slice(BLOCK_COMMENTS.exec(rest)![0].length);
}

/** Whether the statement just read is the last thing on its line, or is one
 *  that may share its line: a comment, or a tag such as `@validate(...)`,
 *  which may sit before the declaration it describes. `read` is the text the
 *  statement took, and `rest` is what follows it and any block comments. */
function endsItsLine(node: AgencyNode, read: string, rest: string): boolean {
  return (
    node.type === "comment" ||
    node.type === "multiLineComment" ||
    node.type === "newLine" ||
    node.type === "tag" ||
    STATEMENT_END.test(read) ||
    afterStatement(rest).success
  );
}

/** Whether `input` is one or more whole statements that run to the end of
 *  their line. Text that is not, such as the `=` left by `const broken =`,
 *  is a statement that could not be read, and the caller reports that. */
function readsAsStatements(entry: Parser<AgencyNode>, input: string): boolean {
  let rest = input;
  while (true) {
    const result = entry(rest);
    if (!result.success) return false;
    const read = rest.slice(0, rest.length - result.rest.length);
    const after = pastBlockComments(result.rest);
    if (endsItsLine(result.result, read, after)) return true;
    rest = after;
  }
}

/** The message for text left on the line of `statement`. Two mistakes get a
 *  message of their own, because the general one tells their author to add
 *  a `;`, which would not help. */
function textAfterStatementMessage(statement: AgencyNode, after: string): string {
  if (/^with[ \t(]/.test(after)) return WITH_NOT_ALLOWED_HERE_MESSAGE;
  if (statement.type === "variableName") return NAME_BEFORE_STATEMENT_MESSAGE(statement.value);
  return TEXT_AFTER_STATEMENT_MESSAGE;
}

/** One statement, which must be the last thing on its line. Wraps the
 *  statement parser of a block body or of the top level.
 *
 *  A statement parser stops where its statement ends. In `const x = 1.2.3`
 *  that is after `1.2`, and `.3` then read as a second statement, so the
 *  program ran with a value the author did not write. A second statement on
 *  the same line needs a `;` before it. */
export function statementOnItsLine(statement: Parser<AgencyNode>): Parser<AgencyNode> {
  const entry = completeConstructEntry(statement);
  return (input: string) => {
    const result = entry(input);
    if (!result.success) return result;
    const read = input.slice(0, input.length - result.rest.length);
    const after = pastBlockComments(result.rest);
    if (endsItsLine(result.result, read, after)) return result;
    // `foo() with (first, second)` does not read as statements, and the
    // author still needs to hear that `with` cannot go here.
    const handlersInParens = /^with[ \t]*\(/.test(after);
    if (!handlersInParens && !readsAsStatements(entry, after)) return result;
    const declined = committedFailure(textAfterStatementMessage(result.result, after), after);
    getParseState().committedFailure = declined;
    return declined as ParserResult<AgencyNode>;
  };
}

const _bodyParserImpl: Parser<AgencyNode[]> = memo(
  "functionBodyParser",
  many(statementOnItsLine(_bodyNodeParser)),
);

export const bodyParser = (input: string): ParserResult<AgencyNode[]> => {
  return _bodyParserImpl(input);
};

/** The `}` that ends a block. The body parser stops at the first statement it
 *  cannot read, so a missing `}` almost always means a bad statement, and the
 *  enclosing "expected `{`" message would blame the wrong thing. */
function closeBlock(input: string): ParserResult<"}"> {
  return parseError(UNREADABLE_STATEMENT_MESSAGE, char("}"))(input) as ParserResult<"}">;
}

/** Parse optional `(label: ..., summarize: ..., continue: ..., session: ...)`
 *  before the `{` of a `thread` / `subthread` block. Accepts zero args
 *  via `()` as well as no parens at all. Unknown keys produce a parse
 *  error; `continue` and `session` are mutually exclusive. */
type ThreadNamedArgs = {
  label: Expression | null;
  summarize: Expression | null;
  continueExpr: Expression | null;
  sessionExpr: Expression | null;
  hidden: Expression | null;
  argumentTrivia?: ListTrivia[];
};

/** The order the formatter prints thread arguments in, regardless of the
 *  order they were written. Trivia anchors are remapped into it so a
 *  comment travels with the argument it described. */
const THREAD_ARGUMENT_ORDER = ["label", "summarize", "continue", "session", "hidden"];

const _threadNamedArgsParser: Parser<ThreadNamedArgs> = (
  input: string,
): ParserResult<ThreadNamedArgs> => {
  // Reuse the canonical NamedArgument parser shape used by function
  // calls so users get identical syntax / error messages.
  const inner: Parser<any> = seqC(
    char("("),
    optionalSpacesOrNewline,
    captureCaptures(
      commaDelimitedListCaptures(
        namedArgumentParser,
        NAMED_ARGUMENT_LIST,
        "arguments",
        "argumentTrivia",
      ),
    ),
    optionalSpacesOrNewline,
    char(")"),
  );
  const r = inner(input);
  if (!r.success) return r as ParserResult<ThreadNamedArgs>;
  const args: NamedArgument[] = r.result.arguments;
  const allowed = THREAD_ARGUMENT_ORDER;
  const seen: Record<string, Expression> = {};
  for (const arg of args) {
    if (!allowed.includes(arg.name)) {
      return failure(
        `Unknown thread argument: ${arg.name}. Allowed: label, summarize, continue, session, hidden`,
        input,
      );
    }
    if (seen[arg.name]) {
      return failure(`Duplicate thread argument: ${arg.name}`, input);
    }
    seen[arg.name] = arg.value as Expression;
  }
  if (seen.continue && seen.session) {
    return failure(
      "thread() cannot use both `continue` and `session` — they are mutually exclusive",
      input,
    );
  }
  // Printing reorders the arguments, so the anchors have to move with them.
  const canonicalSourceIndexes = THREAD_ARGUMENT_ORDER.flatMap((name) => {
    const index = args.findIndex((arg) => arg.name === name);
    return index === -1 ? [] : [index];
  });
  const argumentTrivia = remapListTrivia(r.result.argumentTrivia, canonicalSourceIndexes);
  return success(
    {
      label: seen.label ?? null,
      summarize: seen.summarize ?? null,
      continueExpr: seen.continue ?? null,
      sessionExpr: seen.session ?? null,
      hidden: seen.hidden ?? null,
      ...(argumentTrivia && { argumentTrivia }),
    },
    r.rest,
  );
};

export const _messageThreadParser: Parser<MessageThread> = memo(
  "_messageThreadParser",
  seqC(
    set("type", "messageThread"),
    str("thread"),
    set("threadType", "thread"),
    capture(optional(_threadNamedArgsParser), "_args"),
    optionalSpaces,
    char("{"),
    captureCaptures(
      parseError(
        "expected block body followed by `}`",
        // Not `spaces`: an empty body prints as a blank line, which becomes a
        // BLANK_LINE_SENTINEL by the time this runs. `spaces` would fail before
        // bodyParser can consume it, breaking fmt idempotence for thread/subthread.
        optionalSpacesOrNewline,
        capture(bodyParser, "body"),
        optionalSpacesOrNewline,
        char("}"),
        optionalSpacesOrNewline,
      ),
    ),
  ),
);
export const _submessageThreadParser: Parser<MessageThread> = memo(
  "_submessageThreadParser",
  seqC(
    set("type", "messageThread"),
    str("subthread"),
    set("threadType", "subthread"),
    capture(optional(_threadNamedArgsParser), "_args"),
    optionalSpaces,
    char("{"),
    captureCaptures(
      parseError(
        "expected block body followed by `}`",
        // Not `spaces`: an empty body prints as a blank line, which is a
        // sentinel character rather than whitespace by the time this runs.
        // Every other block parser uses this, and `thread` was the one that
        // could not read back what the formatter wrote.
        optionalSpacesOrNewline,
        capture(bodyParser, "body"),
        optionalSpacesOrNewline,
        char("}"),
        optionalSpacesOrNewline,
      ),
    ),
  ),
);

/** Lift `_args` (the optional named-args object) to top-level fields on
 *  the MessageThread node. */
const liftThreadArgs = (parsed: any): MessageThread => {
  const args = parsed._args as ThreadNamedArgs | null | undefined;
  const out: any = { ...parsed };
  delete out._args;
  if (args) {
    out.label = args.label;
    out.summarize = args.summarize;
    out.continueExpr = args.continueExpr;
    out.sessionExpr = args.sessionExpr;
    out.hidden = args.hidden;
    if (args.argumentTrivia) {
      out.argumentTrivia = args.argumentTrivia;
    }
  } else {
    out.label = null;
    out.summarize = null;
    out.continueExpr = null;
    out.sessionExpr = null;
    out.hidden = null;
  }
  return out as MessageThread;
};

export const messageThreadParser: Parser<MessageThread> = withLoc(
  map(or(_messageThreadParser, _submessageThreadParser), liftThreadArgs),
);

const inlineHandlerParser: Parser<HandleBlock["handler"]> = (input) => {
  const parser = seqC(
    set("kind", "inline"),
    char("("),
    optionalSpaces,
    capture(
      lazy(() => functionParameterParser),
      "param",
    ),
    optionalSpaces,
    char(")"),
    optionalSpaces,
    captureCaptures(
      parseError(
        HANDLER_BODY_MESSAGE,
        char("{"),
        optionalSpacesOrNewline,
        capture(bodyParser, "body"),
        optionalSpacesOrNewline,
        char("}"),
        optionalSpacesOrNewline,
      ),
    ),
  );
  return parser(input);
};

const functionRefHandlerParser: Parser<HandleBlock["handler"]> = (input) => {
  const parser = seqC(
    set("kind", "functionRef"),
    capture(identifierParser, "functionName"),
    optionalSpacesOrNewline,
  );
  return parser(input);
};

// =============================================================================
// on-clause handler — `with { on <effect>(param) { ... } ... }`
// The syntax models reach for by default (#926). Parses directly into the
// canonical inline handler AST (see lib/parsers/onClauseHandler.ts), so codegen
// and the formatter are unchanged and `agency fmt` normalizes it away.
// =============================================================================

// A quoted effect name, `"std::read"`. effectIdentifier parses only
// namespaced/bare identifiers and never a quoted token, so the quoted spelling
// needs its own alternative. The inner text IS the normalized name.
const quotedEffectName: Parser<string> = map(
  seqC(char('"'), capture(many1WithJoin(noneOf('"\n')), "name"), char('"')),
  (captures: { name: string }) => captures.name,
);

// The binding after `on eff(...)`. `variableNameParser` (not raw varNameChar) so
// the name is a valid identifier — it rejects a leading digit, which would
// otherwise desugar to `const 1data = intr.data`, code the canonical grammar
// cannot re-parse.
const paramNameParser: Parser<string> = map(variableNameParser, (name) => name.value);

// `on <effect|_> (<param|_>)? { body }` — one clause. The effect name may be
// bare (`std::read`, `deploy`), quoted (`"std::read"`), or `_` for the
// catch-all — all handled by `effectIdentifier`, whose bare path matches `_`
// and underscore-led names like `_foo`; the `=== "_"` normalization below turns
// a lone `_` into the catch-all.
const onClauseParser: Parser<ParsedOnClause> = (input) => {
  const parsed = seqC(
    str("on"),
    spaces,
    capture(or(quotedEffectName, effectIdentifier), "effectName"),
    optionalSpaces,
    optional(
      captureCaptures(
        seqC(
          char("("),
          optionalSpaces,
          capture(paramNameParser, "paramName"),
          optionalSpaces,
          char(")"),
        ),
      ),
    ),
    optionalSpaces,
    char("{"),
    optionalSpacesOrNewline,
    capture(bodyParser, "body"),
    optionalSpacesOrNewline,
    char("}"),
    optionalSpacesOrNewline,
  )(input);
  if (!parsed.success) {
    return parsed as ParserResult<ParsedOnClause>;
  }
  const captures = parsed.result as {
    effectName: string;
    paramName?: string;
    body: AgencyNode[];
  };
  const clause: ParsedOnClause = {
    effect: captures.effectName === "_" ? null : captures.effectName,
    binding: !captures.paramName || captures.paramName === "_" ? null : captures.paramName,
    body: captures.body,
  };
  return success(clause, parsed.rest);
};

// Record a committed failure so its message surfaces instead of a generic
// backtracked one. Once `{` opens the block, no other handler form can match
// (inline needs `(`, functionRef an identifier), so failures here are the real
// error. The same holds for a `(` that did not open an inline handler. Mirrors the probe pattern at parsers.ts:2563 / :5446.
function commitHandlerFailure(message: string, pos: string): ParserResult<never> {
  const declined = committedFailure(message, pos);
  getParseState().committedFailure = declined;
  return declined as ParserResult<never>;
}

// `{ on ... on ... }` → the built inline handler.
const onClauseHandlerParser: Parser<HandleBlock["handler"]> = (input) => {
  const open = seqC(char("{"), optionalSpacesOrNewline)(input);
  if (!open.success) {
    // Not a `{`-block at all — fail without committing so the enclosing `or`
    // reports its own error (this branch never claimed the input).
    return open as ParserResult<HandleBlock["handler"]>;
  }

  // A `}` right after `{` is the only true empty case; that is the one place
  // EMPTY_HANDLER_BLOCK belongs. Anchored at the brace, where the block is.
  const emptyProbe = char("}")(open.rest);
  if (emptyProbe.success) {
    return commitHandlerFailure(EMPTY_HANDLER_BLOCK, open.rest);
  }

  const clausesResult = many1(onClauseParser)(open.rest);
  if (!clausesResult.success) {
    // Not empty (we just ruled that out), so the first `on` clause is
    // malformed. If parsing its body already committed a more specific failure
    // (a ternary or if-expression message from inside), let that stand rather
    // than clobbering it with a coarser one.
    if (getParseState().committedFailure) {
      return clausesResult as ParserResult<HandleBlock["handler"]>;
    }
    return commitHandlerFailure(MALFORMED_ON_CLAUSE, open.rest);
  }
  const clauses = clausesResult.result as ParsedOnClause[];

  const close = seqC(
    optionalSpacesOrNewline,
    char("}"),
    optionalSpacesOrNewline,
  )(clausesResult.rest);
  if (!close.success) {
    // A later clause is malformed, or there is trailing garbage before `}`.
    // Same rule: keep a committed inner failure; otherwise say what was
    // expected here.
    if (getParseState().committedFailure) {
      return close as ParserResult<HandleBlock["handler"]>;
    }
    return commitHandlerFailure(MALFORMED_ON_CLAUSE, clausesResult.rest);
  }

  // The duplicate and catch-all-last checks are over the parsed clause list, so
  // they anchor at the handler's opening brace rather than the offending clause
  // (a `ParsedOnClause` carries no location). Deliberately coarse.
  const duplicate = findDuplicateEffect(clauses);
  if (duplicate !== null) {
    return commitHandlerFailure(DUPLICATE_ON_CLAUSE(duplicate), input);
  }

  const catchAllIndex = clauses.findIndex((clause) => clause.effect === null);
  if (catchAllIndex !== -1 && catchAllIndex !== clauses.length - 1) {
    return commitHandlerFailure(CATCH_ALL_NOT_LAST, input);
  }

  return success(buildOnClauseHandler(clauses), close.rest);
};

// The three ways to write one handler after `with`: an inline handler `(intr) { ... }`,
// a function name, or an `on`-clause block. on-clause is last so the older
// forms win first.
const oneHandlerParser: Parser<HandleBlock["handler"][]> = map(
  or(inlineHandlerParser, functionRefHandlerParser, onClauseHandlerParser),
  (handler) => [handler],
);

/** `(intr, data) {`: an inline handler written with several parameters. */
const severalHandlerParametersParser = seqC(
  char("("),
  optionalSpacesOrNewline,
  commaDelimitedList(
    lazy(() => functionParameterParser),
    HANDLER_NAME_LIST,
  ),
  optionalSpacesOrNewline,
  char(")"),
  optionalSpacesOrNewline,
  char("{"),
);

/** `(first, second)`, the names of two or more handler functions, innermost
 *  first. Tried after `oneHandlerParser`, so a `(` that gets here cannot
 *  start anything else, and what follows it is reported as a list. */
const handlerListParser: Parser<HandleBlock["handler"][]> = (input) => {
  const open = char("(")(input);
  if (!open.success) {
    return open as ParserResult<HandleBlock["handler"][]>;
  }
  if (severalHandlerParametersParser(input).success) {
    return commitHandlerFailure(HANDLER_ONE_PARAMETER_MESSAGE, input);
  }
  const parsed = seqC(
    optionalSpacesOrNewline,
    capture(
      commaDelimitedList(
        map(variableNameParser, (name) => name.value),
        HANDLER_NAME_LIST,
      ),
      "list",
    ),
    optionalSpacesOrNewline,
    char(")"),
    optionalSpacesOrNewline,
  )(open.rest);
  if (!parsed.success) {
    // A name the compiler reserves has already been refused with a message
    // of its own.
    return isCommittedFailure(parsed)
      ? (parsed as ParserResult<HandleBlock["handler"][]>)
      : commitHandlerFailure(HANDLER_LIST_MESSAGE, input);
  }
  const { items, trivia } = parsed.result.list as ParsedList<string>;
  if (items.length < 2 || trivia) {
    return commitHandlerFailure(HANDLER_LIST_MESSAGE, input);
  }
  return success(
    items.map((functionName) => ({ kind: "functionRef" as const, functionName })),
    parsed.rest,
  );
};

/** Everything that can follow the `with` of a `handle`. */
const handlersAfterWithParser = or(oneHandlerParser, handlerListParser);

// =============================================================================
// guardBlock — the `guard(head) { body }` construct
// (spec: docs/superpowers/specs/2026-07-17-guard-keyword-design.md)
// =============================================================================

/** `guard(cost: $1, time: 5m, label: "x") { body }`, expression- and
 *  statement-position. The head is the SAME argument list a function
 *  call parses (argumentListParser), carried verbatim on the node —
 *  the desugar forwards it into the `_guard` call and the existing
 *  call checks validate it against `_guard`'s signature. The
 *  reservation is POSITION-SENSITIVE (spec decision 9): everything up
 *  to and including `{` is backtrackable, so `guard(1)` (a call to a
 *  user function named guard, no trailing block) and `import { guard }`
 *  lines fall through to the ordinary grammar — only the full
 *  `guard(...) {` shape is claimed. A legacy `as` between the head and
 *  the block is accepted and DISCARDED (the formatter is the
 *  migration: `agency fmt` strips it). */
export const guardBlockParser: Parser<GuardBlock> = label(
  "a guard block",
  withLoc(
    memo("guardBlockParser", (input: string): ParserResult<GuardBlock> => {
      const pre = seqC(
        str("guard"),
        // Word boundary: `guardrails(...)` must not match (the
        // handleBlockParser rule).
        not(varNameChar),
        optionalSpaces,
        captureCaptures(argumentListParser),
        optionalSpaces,
        // Legacy `as`: accepted and discarded — it leaves no trace.
        optional(seqC(str("as"), not(varNameChar), optionalSpaces)),
        char("{"),
      )(input);
      if (!pre.success) return pre as ParserResult<GuardBlock>;
      // Past the `{` we commit: a malformed body is an error here, not
      // a reason to backtrack into the call grammar.
      const bodyR = parseError(
        "expected guard block body followed by `}`",
        optionalSpacesOrNewline,
        capture(
          lazy(() => bodyParser),
          "body",
        ),
        optionalSpacesOrNewline,
        char("}"),
      )(pre.rest);
      if (!bodyR.success) return bodyR as ParserResult<GuardBlock>;
      return success(
        {
          type: "guardBlock",
          arguments: (pre.result as any).arguments,
          ...((pre.result as any).argumentTrivia && {
            argumentTrivia: (pre.result as any).argumentTrivia,
          }),
          body: (bodyR.result as any).body,
        } as GuardBlock,
        bodyR.rest,
      );
    }),
  ),
);

// Nested after `withLoc`, so every block of a handler list gets the position.
export const handleBlockParser: Parser<HandleBlock> = map(
  withLoc(
    memo(
      "handleBlockParser",
      seqC(
        set("type", "handleBlock"),
        str("handle"),
        // Require a word boundary so an identifier like `handler(...)` isn't
        // matched as the `handle` keyword. Without this, the committing
        // `parseError` below throws "expected `{`" instead of letting the
        // statement parser backtrack to a function call.
        not(varNameChar),
        optionalSpaces,
        captureCaptures(
          parseError(
            "expected `{` to open handle block body",
            char("{"),
            optionalSpacesOrNewline,
            capture(bodyParser, "body"),
            optionalSpacesOrNewline,
            closeBlock,
          ),
        ),
        optionalSpacesOrNewline,
        str("with"),
        optionalSpaces,
        capture(handlersAfterWithParser, "handlers"),
      ),
    ),
  ),
  (written) => nestedHandleBlocks(written as WrittenHandleBlock),
);

/** Expression-position `handle` at an assignment RHS (#926):
 *  `let res = handle (expr) with <handler>`. Desugars to
 *  `handle { let res = expr } with H` (the same shape as `let res = expr with
 *  approve`; see with-approve.md). Tried before the assignment/withModifier
 *  path, since `handle (…)` is not a valid RHS expression on its own. */
const writtenHandleExprAssignmentParser: Parser<WrittenHandleBlock> = withLoc((input) => {
  const parsed = seqC(
    capture(or(str("let"), str("const")), "declKind"),
    spaces,
    // `variableNameParser` (not raw varNameChar) so the declared name is a valid
    // identifier — a leading digit like `let 1res = ...` is rejected here as it
    // is in the ordinary assignment grammar.
    capture(
      map(variableNameParser, (name) => name.value),
      "name",
    ),
    optionalSpaces,
    optional(
      captureCaptures(seqC(char(":"), optionalSpaces, capture(variableTypeParser, "typeHint"))),
    ),
    optionalSpaces,
    char("="),
    optionalSpaces,
    str("handle"),
    not(varNameChar),
    optionalSpaces,
    char("("),
    optionalSpaces,
    capture(exprParser, "expr"),
    optionalSpaces,
    char(")"),
    captureCaptures(
      or(
        seqC(
          optionalSpaces,
          str("with"),
          optionalSpaces,
          capture(handlersAfterWithParser, "handlers"),
        ),
        // `handle` and `with` are not reserved, so on two lines this is an
        // assignment and a call, and a list must not be read here:
        //   let r = handle(1)
        //   with(r, r)
        seqC(
          optionalSpacesOrNewline,
          str("with"),
          optionalSpaces,
          capture(oneHandlerParser, "handlers"),
        ),
      ),
    ),
  )(input);
  if (!parsed.success) {
    return parsed as ParserResult<WrittenHandleBlock>;
  }
  const captures = parsed.result as {
    declKind: "let" | "const";
    name: string;
    typeHint?: VariableType;
    expr: Expression;
    handlers: HandleBlock["handler"][];
  };
  const assignment: Assignment = {
    type: "assignment",
    declKind: captures.declKind,
    variableName: captures.name,
    value: captures.expr,
  };
  if (captures.typeHint) {
    assignment.typeHint = captures.typeHint;
  }
  const handleBlock: WrittenHandleBlock = {
    type: "handleBlock",
    body: [assignment],
    handlers: captures.handlers,
  };
  return success(handleBlock, parsed.rest);
});

export const handleExprAssignmentParser: Parser<HandleBlock> = map(
  writtenHandleExprAssignmentParser,
  nestedHandleBlocks,
);

/** `finalize { ... }` — keyword block. Four head forms parse:
 *  `finalize {`, `finalize() {`, `finalize as name {`,
 *  `finalize() as name {`. The binder clause is the SAME asParser
 *  block arguments use, so the grammar (and its edge cases — `as {`
 *  means no params, parens and type hints are admitted) is shared,
 *  not duplicated; arity and typing are checker rules (AG6038, the
 *  binder-typing pass). Mirrors handleBlockParser's keyword handling:
 *  the word-boundary check keeps an identifier like `finalizer(...)`
 *  parsing as a call. */
export const finalizeBlockParser: Parser<FinalizeBlock> = withLoc(
  memo("finalizeBlockParser", (input: string): ParserResult<FinalizeBlock> => {
    const pre = seqC(
      str("finalize"),
      not(varNameChar),
      optionalSpaces,
      // Optional empty parens: `finalize() { ... }`.
      optional(seqC(char("("), optionalSpaces, char(")"))),
      optionalSpaces,
      capture(asParser, "params"),
      optionalSpaces,
      char("{"),
    )(input);
    if (!pre.success) return pre as ParserResult<FinalizeBlock>;
    // Past the `{` we commit: a malformed body is an error here.
    const bodyR = parseError(
      "expected `}` to close finalize block body",
      optionalSpacesOrNewline,
      capture(
        lazy(() => bodyParser),
        "body",
      ),
      optionalSpacesOrNewline,
      char("}"),
    )(pre.rest);
    if (!bodyR.success) return bodyR as ParserResult<FinalizeBlock>;
    return success(
      {
        type: "finalizeBlock",
        params: (pre.result as any).params,
        body: (bodyR.result as any).body,
      } as FinalizeBlock,
      bodyR.rest,
    );
  }),
);

export const withModifierParser: Parser<WithModifier> = withLoc((input: string) => {
  // Try to parse a static assignment, regular assignment, return, or bare function call as the inner statement.
  const stmtResult = or(
    modifiedAssignmentParser,
    assignmentParser,
    returnStatementParser,
    // `async f() with approve`: the async call statement, flag and all, so
    // the `with` suffix wraps the flagged call as one statement.
    withLoc(asyncValueAccessParser),
    functionCallParser,
  )(input);
  if (!stmtResult.success) return failure("expected statement before 'with'", input);

  // Look for "with <builtin>" on remaining input.
  // assignmentParser consumes trailing whitespace, so rest starts at "with...".
  // functionCallParser does NOT consume trailing whitespace, so we need optionalSpaces first.
  const modParser = seqC(
    optionalSpaces,
    str("with"),
    spaces,
    capture(or(str("approve"), str("reject"), str("propagate")), "handlerName"),
    optionalSpacesOrNewline,
  );
  const modResult = modParser(stmtResult.rest);
  if (!modResult.success) return failure("expected 'with approve/reject/propagate'", input);
  const handlerName = modResult.result.handlerName as WithModifier["handlerName"];

  // Only an assignment or a return has a value; a call's node has none.
  const value = "value" in stmtResult.result ? stmtResult.result.value : undefined;
  if (typeof value === "object" && Object.hasOwn(VALUES_REFUSED_UNDER_WITH, value.type)) {
    const refused = VALUES_REFUSED_UNDER_WITH[value.type];
    const atWith = optionalSpaces(stmtResult.rest).rest;
    const declined = committedFailure(WITH_AFTER_VALUE_MESSAGE(handlerName, refused), atWith);
    // See bodyDeclarationParser for why the parse state is set by hand.
    getParseState().committedFailure = declined;
    return declined as ParserResult<never>;
  }

  return success(
    {
      type: "withModifier" as const,
      statement: stmtResult.result,
      handlerName,
    },
    modResult.rest,
  );
});

const elseClauseParser: Parser<AgencyNode[]> = (input: string) => {
  // `elif` stands in for `else if`, so it is an else clause whose sole
  // statement is an if. See `elifParser`.
  const afterSpaces = optionalSpaces(input);
  const asElseIf = elifParser(afterSpaces.rest);
  if (asElseIf.success) {
    return success([asElseIf.result], asElseIf.rest);
  }

  const parser = seqC(optionalSpaces, str("else"), optionalSpaces);
  const prefixResult = parser(input);
  if (!prefixResult.success) return prefixResult;

  // Try parsing "else if" (another ifParser)
  const elseIfResult = ifParser(prefixResult.rest);
  if (elseIfResult.success) {
    return success([elseIfResult.result], elseIfResult.rest);
  }

  // Otherwise parse "else { body }"
  const elseBlockParser = seqC(
    char("{"),
    optionalSpacesOrNewline,
    capture(bodyParser, "body"),
    optionalSpacesOrNewline,
    char("}"),
    optionalSpacesOrNewline,
  );
  const blockResult = elseBlockParser(prefixResult.rest);
  if (!blockResult.success) return blockResult;
  return success(blockResult.result.body, blockResult.rest);
};

const _ifParserInnerFor =
  (keyword: string): Parser<IfElse> =>
  (input: string) => {
    const parser = trace(
      "ifParser",
      seqC(
        set("type", "ifElse"),
        str(keyword),
        optionalSpaces,
        char("("),
        optionalSpaces,
        capture(exprParser, "condition"),
        optionalSpaces,
        char(")"),
        optionalSpaces,
        captureCaptures(
          parseError(
            "expected `{` to open if block body",
            char("{"),
            optionalSpacesOrNewline,
            capture(bodyParser, "thenBody"),
            optionalSpacesOrNewline,
            closeBlock,
            optionalSpacesOrNewline,
          ),
        ),
      ),
    );
    const result = parser(input);
    if (!result.success) return result;

    // Try to parse an optional else clause
    const elseResult = elseClauseParser(result.rest);
    if (elseResult.success) {
      return success({ ...result.result, elseBody: elseResult.result }, elseResult.rest);
    }

    return result;
  };
const _ifParserInner = _ifParserInnerFor("if");

export const ifParser: Parser<IfElse> = label("an if statement", withLoc(_ifParserInner));

/** `elif` is the Python spelling of `else if`. Parsed in place by swapping the
 *  opening keyword, NOT by rewriting the source and re-parsing: tarsec measures
 *  spans against the input it is handed, so a synthetic string would put every
 *  `loc` inside the branch at the wrong offset, and nested `elif` would compound
 *  the error. `agency fmt` prints `else if`. */
const elifParser: Parser<IfElse> = label("an elif statement", withLoc(_ifParserInnerFor("elif")));

// `if <condition> then <thenExpr> else <elseExpr>` — a conditional EXPRESSION.
// Produces the SAME `IfElse` node a statement `if` uses (single-expression
// branch bodies), so lowering compiles it to the stepped `runner.ifElse`
// machinery (`lowerIfExpressionCore`), NOT a ternary — which is what makes
// interrupts / checkpoints inside a branch work. Only wired into
// expression-statement position (assignment RHS, `return`); it is deliberately
// NOT part of `exprParser`, so it cannot appear as a nested value (object field,
// argument), and a branch cannot itself be an `if` expression (no nesting / no
// `else if`). `else` is required — committed via `parseError` once `then` is
// seen, so a missing `else` is a clear error rather than a confusing backtrack.
// The condition and each branch of an if-expression, guarded so it may not
// itself START with the `if` keyword. Without this guard a nested `if ... then`
// (or an `else if` chain) would parse `if` as a plain identifier and emit broken
// code; the guard turns it into a clear error steering users to `match`.
const ifBranchExprParser: Parser<Expression> = (input: string) => {
  const kw = seqC(str("if"), not(varNameChar))(input);
  if (kw.success) {
    return failure(
      "a branch of `if ... then ... else` cannot itself be an `if` expression " +
        "(this includes `else if`); use `match` for multi-way or nested branching",
      input,
    );
  }
  return lazy(() => exprParser)(input);
};

export const ifExpressionParser: Parser<IfElse> = label(
  "an if-expression",
  withLoc(
    seqC(
      set("type", "ifElse"),
      str("if"),
      not(varNameChar),
      optionalSpacesOrNewline,
      capture(ifBranchExprParser, "condition"),
      optionalSpacesOrNewline,
      str("then"),
      not(varNameChar),
      optionalSpacesOrNewline,
      capture(
        map(ifBranchExprParser, (e) => [e]),
        "thenBody",
      ),
      optionalSpacesOrNewline,
      captureCaptures(
        parseError(
          IF_EXPRESSION_MESSAGE,
          str("else"),
          not(varNameChar),
          optionalSpacesOrNewline,
          capture(
            map(ifBranchExprParser, (e) => [e]),
            "elseBody",
          ),
        ),
      ),
    ),
  ),
);

export const whileLoopParser: Parser<WhileLoop> = label(
  "a while loop",
  withLoc(
    memo(
      "whileLoopParser",
      seqC(
        set("type", "whileLoop"),
        str("while"),
        optionalSpaces,
        char("("),
        optionalSpaces,
        capture(exprParser, "condition"),
        optionalSpaces,
        char(")"),
        optionalSpaces,
        captureCaptures(
          parseError(
            "expected `{` to open while loop body",
            char("{"),
            optionalSpacesOrNewline,
            capture(bodyParser, "body"),
            optionalSpacesOrNewline,
            closeBlock,
            optionalSpacesOrNewline,
          ),
        ),
      ),
    ),
  ),
);

/** Parser for the optional `(shared: <expr>)` named-args list after
 *  `parallel`. Modelled on `_threadNamedArgsParser` but with a smaller
 *  allowlist. Returns `{ shared: Expression | null }` on success. */
type ParallelNamedArgs = {
  shared: Expression | null;
  argumentTrivia?: ListTrivia[];
};

const _parallelNamedArgsParser: Parser<ParallelNamedArgs> = (
  input: string,
): ParserResult<ParallelNamedArgs> => {
  const inner: Parser<any> = seqC(
    char("("),
    optionalSpacesOrNewline,
    captureCaptures(
      commaDelimitedListCaptures(
        namedArgumentParser,
        NAMED_ARGUMENT_LIST,
        "arguments",
        "argumentTrivia",
      ),
    ),
    optionalSpacesOrNewline,
    char(")"),
  );
  const r = inner(input);
  if (!r.success) {
    return r as ParserResult<ParallelNamedArgs>;
  }
  const args: NamedArgument[] = r.result.arguments;
  const seen: Record<string, Expression> = {};
  for (const arg of args) {
    if (arg.name !== "shared") {
      return failure(`Unknown parallel argument: ${arg.name}. Allowed: shared`, input);
    }
    if (seen[arg.name]) {
      return failure(`Duplicate parallel argument: ${arg.name}`, input);
    }
    seen[arg.name] = arg.value as Expression;
  }
  return success(
    {
      shared: seen.shared ?? null,
      ...(r.result.argumentTrivia && { argumentTrivia: r.result.argumentTrivia }),
    },
    r.rest,
  );
};

export const parallelBlockParser: Parser<ParallelBlock> = label(
  "a parallel block",
  withLoc(
    map(
      memo(
        "parallelBlockParser",
        seqC(
          set("type", "parallelBlock"),
          str("parallel"),
          capture(optional(_parallelNamedArgsParser), "_args"),
          optionalSpaces,
          captureCaptures(
            parseError(
              "expected `{` to open parallel block body",
              char("{"),
              optionalSpacesOrNewline,
              capture(bodyParser, "body"),
              optionalSpacesOrNewline,
              closeBlock,
            ),
          ),
        ),
      ),
      (parsed: any): ParallelBlock => {
        const args = parsed._args as ParallelNamedArgs | null | undefined;
        const out: any = { ...parsed };
        delete out._args;
        if (args && args.shared !== null) {
          out.shared = args.shared;
        }
        if (args?.argumentTrivia) {
          out.argumentTrivia = args.argumentTrivia;
        }
        return out as ParallelBlock;
      },
    ),
  ),
);

export const seqBlockParser: Parser<SeqBlock> = label(
  "a seq block",
  withLoc(
    memo(
      "seqBlockParser",
      seqC(
        set("type", "seqBlock"),
        str("seq"),
        optionalSpaces,
        captureCaptures(
          parseError(
            "expected `{` to open seq block body",
            char("{"),
            optionalSpacesOrNewline,
            capture(bodyParser, "body"),
            optionalSpacesOrNewline,
            closeBlock,
          ),
        ),
      ),
    ),
  ),
);

// A `destructive { ... }` region parses to a `seqBlock` flagged `destructive`.
// The `char("{")` is a SOFT gate OUTSIDE `parseError` (a committing cut): a
// leading `destructive def` fails here and the statement parser backtracks.
// `not(varNameChar)` alone cannot disambiguate — both `destructive {` and
// `destructive def` have a space after the keyword.
export const destructiveBlockParser: Parser<SeqBlock> = label(
  "a destructive block",
  withLoc(
    memo(
      "destructiveBlockParser",
      seqC(
        set("type", "seqBlock"),
        set("destructive", true as boolean),
        str("destructive"),
        not(varNameChar),
        optionalSpaces,
        char("{"),
        captureCaptures(
          parseError(
            "unterminated destructive block",
            optionalSpacesOrNewline,
            capture(bodyParser, "body"),
            optionalSpacesOrNewline,
            char("}"),
          ),
        ),
      ),
    ),
  ),
);

/** The iteration binder: an item name or destructuring pattern, plus an
 *  optional `, index` second binder. Shared between forLoopParser and
 *  comprehensionParser so `for (x, i in xs)` and `[f(x) for x, i in xs]`
 *  can never drift apart in what they accept. Captures `itemVar` and
 *  (optionally) `indexVar`. */
const iterationBinderFragment: Parser<any>[] = [
  capture(
    or(
      lazy(() => arrayBindingPatternParser),
      lazy(() => objectBindingPatternParser),
      identifierParser,
    ),
    "itemVar",
  ),
  optional(
    captureCaptures(
      seqC(optionalSpaces, char(","), optionalSpaces, capture(identifierParser, "indexVar")),
    ),
  ),
];

// Cast for the same reason as forLoopParser below: the shared
// iterationBinderFragment is Parser<any>[], so seqC cannot infer the
// itemVar/indexVar captures through the spread.
export const comprehensionParser: Parser<Comprehension> = label(
  "a list comprehension",
  withLoc(
    memo(
      "comprehensionParser",
      map(
        seqC(
          set("type", "comprehension"),
          // The concurrency prefix, as a raw keyword; the map() below this
          // seqC converts it to mode/shared via COMPREHENSION_PREFIXES.
          // Ordering in the or() is load-bearing: LONGEST FIRST, or
          // str("fork") would half-match the fork in forkShared and then
          // die on the required whitespace.
          capture(
            map(
              optional(
                seqR(or(str("forkShared"), str("raceShared"), str("fork"), str("race")), spaces),
              ),
              // seqR returns ALL results as an array; the keyword is [0]
              (r) => (r === null ? null : (r as unknown[])[0]),
            ),
            "prefix",
          ),
          char("["),
          optionalSpacesOrNewline,
          capture(
            lazy(() => exprParser),
            "expression",
          ),
          // `optionalSpacesOrNewline` BEFORE each keyword, required `spaces`
          // AFTER. Before must be optional because exprParser eats trailing
          // whitespace after a call (`f(x) ` leaves rest `for...`) but not
          // after a bare name (`x ` leaves rest ` for...`) - requiring
          // whitespace here broke every call-bodied comprehension. It must
          // cross newlines (optionalSpaces is spaces/tabs only) or a
          // comprehension could only break lines after a call, never before
          // `in`/`if`. `for` stays a whole word via the not(varNameChar)
          // boundary below: `[format, other]` fails at str("for") because
          // exprParser greedily consumed the full identifier `format`, and
          // `forx` fails the boundary.
          optionalSpacesOrNewline,
          str("for"),
          // word boundary, not required whitespace: `[x for]` (an editor
          // auto-closing a half-typed comprehension) must still reach the
          // commit and get the binder message, while `forever` must fail
          // here, BEFORE the commit, and fall through to the array rule
          not(varNameChar),
          // COMMIT POINT (#602). Once `[ expr for` has matched as a whole
          // word, nothing but a comprehension attempt can be on the wire -
          // arrays, strings containing the word for, and format-style
          // identifiers all diverge earlier (pinned in
          // comprehension.test.ts). So from here failures are hard,
          // targeted parseError throws instead of a silent backtrack into
          // the array parser, which used to swallow half-typed
          // comprehensions.
          captureCaptures(
            parseError(
              "expected a binder name or pattern after `for` in this list comprehension",
              spaces,
              ...iterationBinderFragment,
            ),
          ),
          captureCaptures(
            parseError(
              "expected `in` after the list comprehension binder",
              optionalSpacesOrNewline,
              str("in"),
              // word-bounded (the ifExpressionParser precedent), so
              // `insomething` reports the missing `in` here instead of
              // committing past it and blaming the iterable
              not(varNameChar),
            ),
          ),
          // the required whitespace after `in` lives with the iterable,
          // so `[x for x in]` reports a missing iterable rather than
          // blaming the `in` it already has
          captureCaptures(
            parseError(
              "expected an iterable expression after `in` in this list comprehension",
              spaces,
              capture(
                lazy(() => exprParser),
                "iterable",
              ),
            ),
          ),
          optional(
            captureCaptures(
              seqC(
                optionalSpacesOrNewline,
                str("if"),
                // word boundary: `iffy` is an identifier, not a filter
                // keyword - it must fail here so the optional backtracks
                // and the close-bracket commit reports instead
                not(varNameChar),
                // committed once `if` matched as a whole word: a filter
                // keyword with no condition is a broken comprehension,
                // not an array
                captureCaptures(
                  parseError(
                    "expected a filter condition after `if` in this list comprehension",
                    spaces,
                    capture(
                      lazy(() => exprParser),
                      "condition",
                    ),
                  ),
                ),
              ),
            ),
          ),
          parseError(
            "expected `]` to close this list comprehension",
            optionalSpacesOrNewline,
            char("]"),
          ),
        ),
        // Convert the raw prefix keyword into mode/shared by table
        // lookup - one branch, the sequential case being a table row
        // (SEQ_PREFIX) rather than a special case. The return annotation
        // is the node's one construction-site type check, since the
        // trailing cast below erases inference.
        (result: any): Comprehension => {
          const { prefix, ...rest } = result;
          const fields = prefix ? COMPREHENSION_PREFIXES[prefix as string] : SEQ_PREFIX;
          return { ...rest, ...fields };
        },
      ),
    ),
  ) as unknown as Parser<Comprehension>,
);

// The `as unknown as` cast exists because iterationBinderFragment is typed
// Parser<any>[] (tarsec's seqC cannot infer captures through a spread), so
// the inferred capture object loses `itemVar`/`indexVar`. The fragment
// really does capture both - comprehension.test.ts and the for-loop suite
// pin it at runtime.
export const forLoopParser: Parser<ForLoop> = label(
  "a for loop",
  withLoc(
    memo(
      "forLoopParser",
      seqC(
        set("type", "forLoop"),
        str("for"),
        optionalSpaces,
        char("("),
        optionalSpaces,
        captureCaptures(
          parseError(
            "expected `(` to open for loop condition",
            optional(or(str("let"), str("const"))),
            optionalSpaces,
            ...iterationBinderFragment,
            optionalSpaces,
            or(str("in"), str("of")),
            spaces,
            capture(exprParser, "iterable"),
            optionalSpaces,
            char(")"),
          ),
        ),
        optionalSpaces,
        captureCaptures(
          parseError(
            "expected `{` to open for loop body",
            char("{"),
            optionalSpacesOrNewline,
            capture(bodyParser, "body"),
            optionalSpacesOrNewline,
            closeBlock,
            optionalSpacesOrNewline,
          ),
        ),
      ),
    ),
  ) as unknown as Parser<ForLoop>,
);

// Parses: name, name?, name: type, name?: type, name = default, name? = default, name: type = default
// One alias after a parameter name: ` | url` in `baseUrl | url: string`.
const parameterAliasParser: Parser<string> = seq(
  [optionalSpaces, char("|"), optionalSpaces, identifierParser],
  (results) => results[3] as string,
);

/**
 * The name part of a parameter. A `def` parameter may carry aliases,
 * `baseUrl | url | href`, which only a runtime caller from outside the
 * program may use (see `lib/utils/parameterAliases.ts`). Node parameters
 * and the inline handler parameter take the plain name, because nothing
 * would ever forgive an alias on them.
 */
function parameterNameParser(allowAliases: boolean): Parser<any> {
  if (!allowAliases) {
    return captureCaptures(seqC(capture(identifierParser, "name"), noAliasHere));
  }
  return captureCaptures(
    seqC(capture(identifierParser, "name"), capture(many(parameterAliasParser), "aliases")),
  );
}

export const ALIASES_ON_DEFS_ONLY =
  "parameter aliases (`name | alias`) are only allowed on `def` parameters";

/** After a node or handler parameter name, a `|` is a mistake worth
 *  naming: the generic "expected `,` or `)`" error would not say why. */
const noAliasHere: Parser<unknown> = optional(
  seqR(optionalSpaces, peek(char("|")), parseError(ALIASES_ON_DEFS_ONLY, fail("alias"))),
);

/** Drop an empty alias list so a parameter without aliases has no
 *  `aliases` field, the way `variadic` is absent when false. */
function withoutEmptyAliases<T extends { aliases?: string[] }>(param: T): T {
  if (param.aliases && param.aliases.length === 0) {
    const { aliases: _none, ...rest } = param;
    return rest as T;
  }
  return param;
}

function makeFunctionParameterParser(
  memoName: string,
  allowAliases: boolean,
): Parser<FunctionParameter> {
  return memo(
    memoName,
    map(
      seqC(
        set("type", "functionParameter"),
        parameterNameParser(allowAliases),
        capture(optional(char("?")), "__optional"),
        optional(
          captureCaptures(
            seqC(
              optionalSpaces,
              char(":"),
              optionalSpaces,
              capture(variableTypeParser, "typeHint"),
              capture(optional(map(str("!"), () => true)), "validated"),
            ),
          ),
        ),
        optional(
          captureCaptures(
            seqC(
              optionalSpaces,
              str("="),
              optionalSpaces,
              capture(
                or(agencyArrayParser, agencyObjectParser, literalParserNoVarName),
                "defaultValue",
              ),
            ),
          ),
        ),
      ),
      (result: any) => {
        const { __optional, validated: _validated, ...rest } = result;
        // An optional param with no explicit default resolves to null when the
        // arg is omitted. Inject that default AND widen the static type to
        // `T | null` so the type matches the runtime value (nullish unification).
        // When an explicit default is present (e.g. `x?: string = "hi"`), the
        // value is never null, so neither the default nor the widening applies.
        if (__optional && !rest.defaultValue) {
          rest.defaultValue = { type: "null" };
          if (rest.typeHint) {
            const nullT = { type: "primitiveType", value: "null" };
            const existingMembers =
              rest.typeHint.type === "unionType" ? rest.typeHint.types : [rest.typeHint];
            rest.typeHint = {
              type: "unionType",
              types: [...existingMembers, nullT],
            };
          }
        }
        if (_validated) rest.validated = true;
        return withoutEmptyAliases(rest as FunctionParameter);
      },
    ),
  );
}

/** A parameter of a node or of an inline handler: no aliases. */
export const functionParameterParser: Parser<FunctionParameter> = makeFunctionParameterParser(
  "functionParameterParser",
  false,
);

/** A parameter of a `def`: may carry aliases, `baseUrl | url: string`. */
export const defParameterParser: Parser<FunctionParameter> = makeFunctionParameterParser(
  "defParameterParser",
  true,
);

// Parses: ...name, ...name: type, ...name | alias: type. Only a def
// parameter list has variadics, so there is one variant and it takes aliases.
export const defVariadicParameterParser: Parser<FunctionParameter> = memo(
  "defVariadicParameterParser",
  map(
    seqC(
      set("type", "functionParameter"),
      str("..."),
      parameterNameParser(true),
      optional(
        captureCaptures(
          seqC(optionalSpaces, char(":"), optionalSpaces, capture(variableTypeParser, "typeHint")),
        ),
      ),
    ),
    (result) => withoutEmptyAliases({ ...result, variadic: true } as FunctionParameter),
  ),
);

export const functionReturnTypeParser: Parser<VariableType> = memo(
  "functionReturnTypeParser",
  seqC(
    or(char(":"), str("->")),
    optionalSpaces,
    captureCaptures(or(variableTypeParser, parseError("Invalid return type", fail("error")))),
  ),
);

// `raises <...>` / `raises FsKinds` — the declared effect set. Value is a
// VariableType: a flagged UnionType, the `any` primitive (`<*>`), or a
// TypeAliasVariable referencing a named effectSet (or a bare effect).
export const raisesClauseParser: Parser<VariableType> = memo(
  "raisesClauseParser",
  map(
    seqC(
      str("raises"),
      many1(space),
      capture(or(effectSetLiteralParser, typeAliasVariableParser), "value"),
    ),
    (r: any) => r.value as VariableType,
  ),
);

// Everything from `def` up to the return type.
const functionSignatureParsers = [
  set("type", "function"),
  capture(oneOfStr(["def", "function"]), "keyword"),
  many1(space),
  capture(defNameParser, "functionName"),
  char("("),
  optionalSpacesOrNewline,
  captureCaptures(
    commaDelimitedListCaptures(
      or(defVariadicParameterParser, defParameterParser),
      CALL_ARGUMENT_LIST,
      "parameters",
      "parameterTrivia",
    ),
  ),
  optionalSpacesOrNewline,
  // Once we've consumed `def NAME (` plus parameters, we're committed
  // to a function definition. Anything other than `,` (another param)
  // or `)` (end of list) is a user mistake — most commonly using `;`
  // to separate params. Surface a targeted error via `parseError`
  // (which throws a TarsecError, bypassing `or(...)` backtracking and
  // `label(...)` suppression) instead of falling through to the
  // top-level alternatives list and dumping every possible statement
  // form the user might have meant.
  parseError("expected `,` between parameters or `)` to close the parameter list", char(")")),
  optionalSpaces,
  capture(optional(functionReturnTypeParser), "returnType"),
  capture(optional(map(str("!"), () => true)), "returnTypeValidated"),
] as const;

// `{ """docstring""" statements }`, after the signature and `raises`.
const functionBodyParsers = [
  optionalSpacesOrNewline,
  char("{"),
  optionalSpacesOrNewline,
  capture(or(docStringParser, succeed(undefined)), "docString"),
  optionalSpacesOrNewline,
  capture(bodyParser, "body"),
  optionalSpacesOrNewline,
  closeBlock,
  optionalSemicolon,
] as const;

const _baseFunctionParser: Parser<any> = memo(
  "_baseFunctionParser",
  seqC(
    ...functionSignatureParsers,
    optionalSpacesOrNewline,
    capture(optional(raisesClauseParser), "raises"),
    captureCaptures(parseError("Expected function body", ...functionBodyParsers)),
  ),
);

// An `expected def` may stop after its signature: the host supplies the
// body. The first alternative is the ordinary shape, tried first so a body
// that is there is read. The second reads `raises` only when it follows,
// and leaves the line break after the declaration for the statement
// parser. See docs/dev/language/expected-functions.md.
const _expectedFunctionParser: Parser<any> = memo(
  "_expectedFunctionParser",
  seqC(
    ...functionSignatureParsers,
    captureCaptures(
      or(
        seqC(
          optionalSpacesOrNewline,
          capture(optional(raisesClauseParser), "raises"),
          ...functionBodyParsers,
        ),
        seqC(
          capture(
            optional(
              map(
                seqC(optionalSpacesOrNewline, capture(raisesClauseParser, "clause")),
                (parsed: any) => parsed.clause as VariableType,
              ),
            ),
            "raises",
          ),
          set("body", []),
          set("noBody", true),
        ),
      ),
    ),
  ),
);

const exportKeywordParser: Parser<boolean> = or(
  map(seqC(str("export"), spaces), () => true),
  succeed(false),
);

const modifierKeywordParser = (keyword: string): Parser<boolean> =>
  or(
    map(seqC(str(keyword), spaces), () => true),
    succeed(false),
  );

type FunctionModifiers = {
  isExported: boolean;
  markers: FunctionMarkers;
};

/** Reads the modifiers in front of a declaration: any of `keywords`, in
 *  any order, each at most once. Returns which were present and the input
 *  after them. It never fails: no modifier at all is a valid result. */
function parseModifierKeywords<Keyword extends string>(
  keywords: readonly Keyword[],
  input: string,
): { seen: Record<Keyword, boolean>; rest: string } {
  let rest = input;
  const seen = Object.fromEntries(keywords.map((keyword) => [keyword, false])) as Record<
    Keyword,
    boolean
  >;
  let progressed = true;
  while (progressed) {
    progressed = false;
    for (const keyword of keywords) {
      if (seen[keyword]) {
        continue;
      }
      const parsed = modifierKeywordParser(keyword)(rest);
      if (parsed.success && parsed.result) {
        seen[keyword] = true;
        rest = parsed.rest;
        progressed = true;
      }
    }
  }
  return { seen, rest };
}

function parseFunctionModifiers(
  input: string,
): { success: true; rest: string; modifiers: FunctionModifiers } | { success: false } {
  const { seen, rest } = parseModifierKeywords(FUNCTION_MODIFIER_KEYWORDS, input);

  // `destructive` and `idempotent` are mutually exclusive, but we do NOT
  // reject the conflict here: both are set on the AST and the type checker
  // reports a clear diagnostic (AG7006). A parse failure would only surface
  // a generic "unexpected modifier".
  const markerKeywords = FUNCTION_MARKER_KEYWORDS.filter((keyword) => seen[keyword]);
  return {
    success: true,
    rest,
    modifiers: { isExported: seen.export, markers: markersFromKeywords(markerKeywords) },
  };
}

const _functionParserInner: Parser<FunctionDefinition> = (input: string) => {
  const mods = parseFunctionModifiers(input);
  if (!mods.success) return failure("unexpected modifier", input);
  const { isExported, markers } = mods.modifiers;

  const baseParser = markers.expected ? _expectedFunctionParser : _baseFunctionParser;
  const baseResult = baseParser(mods.rest);
  if (!baseResult.success) return baseResult;

  const {
    keyword: _keyword,
    returnTypeValidated: _rtv,
    raises: _raises,
    ...rest
  } = baseResult.result as any;
  const result = { ...rest } as FunctionDefinition;
  if (_rtv) result.returnTypeValidated = true;
  // Only attach `raises` when a clause was present (optional() yields null);
  // keeps the AST shape unchanged for functions without a raises clause.
  if (_raises) result.raises = _raises;
  if (isExported) {
    result.exported = true;
  }
  // Present only when at least one marker is set — keeps AST JSON and
  // exact-match tests clean.
  if (Object.keys(markers).length > 0) {
    result.markers = markers;
  }

  // Validate parameter ordering: required → optional (with defaults) → variadic.
  // A decorator's trailing `call` and block are supplied by the compiler on
  // every call, so they may follow a defaulted parameter and are left out of
  // the default-order check. So are they on a def that is a decorator in
  // all but the keyword: the decorator stage reports the missing keyword
  // (AG6045), which a parse failure here would hide
  // (docs/dev/language/decorators.md).
  const params = result.parameters;
  const variadicIndex = params.findIndex((param) => param.variadic);
  if (variadicIndex !== -1 && variadicIndex !== params.length - 1) {
    return failure(
      `Variadic parameter '${params[variadicIndex].name}' must be the last parameter`,
      input,
    );
  }
  const misplaced = requiredParameterAfterDefault(orderCheckedParameters(result));
  if (misplaced !== null) {
    return failure(
      `Required parameter '${misplaced.name}' cannot follow optional parameter`,
      input,
    );
  }

  return { ...baseResult, result };
};
export const functionParser: Parser<FunctionDefinition> = label(
  "a function definition",
  withLoc(_functionParserInner),
);

// The modifiers that may precede `node`, in any order, each at most once.
// `public` is a word only here: it is not reserved, so a variable named
// `public` still parses. A modifier must be followed by a space, and the
// node parser then needs `node`, so `public = 1` fails here and backtracks.
const nodeModifiersParser: Parser<Record<NodeModifierKeyword, boolean>> = (input: string) => {
  const { seen, rest } = parseModifierKeywords(NODE_MODIFIER_KEYWORDS, input);
  return success(seen, rest);
};

export const graphNodeParser: Parser<GraphNodeDefinition> = label(
  "a node definition",
  withLoc(
    memo(
      "graphNodeParser",
      map(
        seqC(
          set("type", "graphNode"),
          capture(nodeModifiersParser, "modifiers"),
          optionalSpaces,
          str("node"),
          many1(space),
          capture(nodeNameParser, "nodeName"),
          char("("),
          optionalSpacesOrNewline,
          captureCaptures(
            commaDelimitedListCaptures(
              functionParameterParser,
              CALL_ARGUMENT_LIST,
              "parameters",
              "parameterTrivia",
            ),
          ),
          optionalSpacesOrNewline,
          parseError(
            "expected `,` between parameters or `)` to close the parameter list",
            char(")"),
          ),
          optionalSpaces,
          capture(optional(functionReturnTypeParser), "returnType"),
          capture(optional(map(str("!"), () => true)), "returnTypeValidated"),
          optionalSpacesOrNewline,
          capture(optional(raisesClauseParser), "raises"),
          captureCaptures(
            parseError(
              "expected node body",
              optionalSpacesOrNewline,
              char("{"),
              optionalSpacesOrNewline,
              capture(or(docStringParser, succeed(undefined)), "docString"),
              optionalSpacesOrNewline,
              capture(bodyParser, "body"),
              optionalSpacesOrNewline,
              closeBlock,
              optionalSemicolon,
            ),
          ),
        ),
        (result: any) => {
          const { returnTypeValidated: _rtv, modifiers, raises: _raises, ...rest } = result;
          if (_rtv) rest.returnTypeValidated = true;
          if (modifiers.export) rest.exported = true;
          if (modifiers.public) rest.public = true;
          // Only attach `raises` when a clause was present (optional() yields null).
          if (_raises) rest.raises = _raises;
          return rest;
        },
      ),
    ),
  ),
);

// =============================================================================
// reserved `class` keyword detector
// =============================================================================
//
// Agency's `class Foo { ... }` definition syntax was removed. `new Foo()`
// expressions remain valid for instantiating JS classes imported from
// TypeScript. This parser detects a top-level `class Name` token sequence
// and commits to a fatal error pointing migrators at the new pattern.
//
// Why throw instead of returning `failure(...)`:
//   `nodeParser` is an `or(...)` of statement-level parsers. A plain
//   `failure(...)` from this parser would be shadowed by any sibling that
//   manages to consume more of the input (e.g. `valueAccessParser` will
//   happily parse `class` as an identifier and the user sees a confusing
//   downstream error). Once we see `class <whitespace+>`, the input is
//   unambiguously a class definition attempt — wrap with `parseError`
//   over an always-failing inner parser to throw a `TarsecError` that
//   bypasses `or()` backtracking entirely. `parseAgency` already catches
//   `TarsecError` and surfaces it as a normal parse diagnostic.

export const reservedClassParser: Parser<never> = (input: string) => {
  // Probe: `class` followed by one-or-more space/tab and an identifier.
  // many1 of " \t" (not `space`, which is single, and not `spaces`, which
  // permits newlines) tolerates `class Foo`, `class  Foo`, `class\tFoo`
  // without firing on `class\nFoo` or treating `classify` as a hit.
  const probe = seqC(str("class"), many1(oneOf(" \t")), many1WithJoin(varNameChar));
  if (!probe(input).success) {
    return failure("", input);
  }
  // Probe matched — commit to a fatal error. `fail(...)` always returns
  // a failed ParserResult, which makes `parseError` throw a `TarsecError`
  // carrying our actionable message. The cast is needed because
  // `parseError` is typed as `Parser<{}>` (it doesn't know its inner
  // parser always fails); the call never returns normally.
  return parseError(RESERVED_CLASS_MESSAGE, fail("class definition"))(input) as ParserResult<never>;
};

// =============================================================================
// pattern.ts — destructuring + match patterns
// =============================================================================

export const wildcardPatternParser: Parser<WildcardPattern> = label(
  "a wildcard pattern",
  withLoc(seqC(set("type", "wildcardPattern"), char("_"), not(varNameChar))),
);

export const restPatternParser: Parser<RestPattern> = label(
  "a rest pattern",
  withLoc(seqC(set("type", "restPattern"), str("..."), capture(identifierParser, "identifier"))),
);

// ---- helpers shared by binding and match array parsers ----

/**
 * At most ONE rest binder per array pattern. Position is free — `[a, ...m, b]`
 * is legal, with `a` read from the front and `b` from the back.
 *
 * Two rests have no meaning to give: nothing decides where the split between
 * them falls, so `[a, ...x, b, ...y]` would be arbitrary whichever way we
 * resolved it. Every language with sequence patterns forbids it for the same
 * reason.
 *
 * The budget is per array pattern, not per arm — a nested array is its own
 * pattern and gets its own: `[a, ...outer, [b, ...inner]]` is fine.
 */
function enforceAtMostOneRest<T extends { type: string }>(elements: readonly T[]): void {
  let seen = false;
  for (const element of elements) {
    if (element.type !== "restPattern") continue;
    if (seen) {
      // Throw to surface the message past surrounding `or` combinators,
      // which would otherwise swallow it as "all parsers failed".
      //
      // A TarsecError specifically, not a bare Error: `parseAgency` catches
      // the former and renders it as an ordinary parse failure, and lets
      // anything else escape as an uncaught exception. Users got fifteen
      // frames of tarsec internals and no file or line.
      const message = "an array pattern may have at most one rest binder (`...name`)";
      throw new TarsecError({
        line: 0,
        column: 0,
        length: 1,
        message,
        prettyMessage: message,
      });
    }
    seen = true;
  }
}

// ---- binding pattern parsers ----

const _bindingPatternParser: Parser<BindingPattern> = memo(
  "bindingPatternParser",
  or(
    lazy(() => arrayBindingPatternParser),
    lazy(() => objectBindingPatternParser),
    restPatternParser,
    // wildcard MUST come before variableNameParser so `_` doesn't match as identifier
    wildcardPatternParser,
    variableNameParser,
  ) as Parser<BindingPattern>,
);
export const bindingPatternParser: Parser<BindingPattern> = _bindingPatternParser;

export const arrayBindingPatternParser: Parser<ArrayPattern> = label(
  "an array binding pattern",
  (input: string): ParserResult<ArrayPattern> => {
    const parser = withLoc(
      seqC(
        set("type", "arrayPattern"),
        char("["),
        optionalSpacesOrNewline,
        captureCaptures(
          commaDelimitedListCaptures(
            lazy(() => bindingPatternParser),
            ARRAY_PATTERN_LIST,
            "elements",
            "elementTrivia",
          ),
        ),
        optionalSpacesOrNewline,
        char("]"),
      ),
    );
    const result = parser(input);
    if (!result.success) return result;
    enforceAtMostOneRest(result.result.elements);
    return result;
  },
);

const _objectPatternShorthandParser: Parser<ObjectPatternShorthand> = (input: string) => {
  const r = variableNameParser(input);
  if (!r.success) return r;
  return success({ type: "objectPatternShorthand" as const, name: r.result.value }, r.rest);
};

// Shared helpers for binding and match object-property parsers. The two
// only differ by the inner value parser (bindingPatternParser vs
// matchPatternParser). Both produce a subset of MatchPattern; the binding
// parser cannot produce a resultPattern or a typePattern, which is why
// binding position keeps `: Type` as a static annotation.
const propertyWithValueParser =
  (valueParser: Parser<ObjectPatternProperty["value"]>): Parser<ObjectPatternProperty> =>
  (input: string) => {
    const parser = seqC(
      set("type", "objectPatternProperty"),
      capture(many1WithJoin(varNameChar), "key"),
      optionalSpaces,
      char(":"),
      optionalSpaces,
      capture(valueParser, "value"),
    );
    return parser(input);
  };

/**
 * `key as name` — bind the field to a different name.
 *
 * Renaming used to be spelled `key: name`, which collided with the `: Type`
 * suffix: `{ name: string }` bound a variable CALLED string instead of testing
 * the field, one bracket away from `[name: string]` meaning the opposite.
 * `as` is the language's existing rename keyword (`import { foo as bar }`), so
 * `:` is free to always introduce a type.
 *
 * The result is an ordinary `objectPatternProperty` whose value is a binder —
 * the same node the old spelling produced — so binding, lowering and hygiene
 * need no changes. Only the surface syntax moved.
 */
const propertyWithRenameParser: Parser<ObjectPatternProperty> = (input: string) => {
  const parser = seqC(
    set("type", "objectPatternProperty"),
    capture(many1WithJoin(varNameChar), "key"),
    spaces,
    str("as"),
    not(varNameChar),
    spaces,
    capture(variableNameParser, "value"),
  );
  return parser(input) as ParserResult<ObjectPatternProperty>;
};

const objectPatternPropertyParser = (
  valueParser: Parser<ObjectPatternProperty["value"]>,
): Parser<ObjectPatternProperty | ObjectPatternShorthand | RestPattern> =>
  or(
    restPatternParser,
    // rename MUST be tried before shorthand, which would otherwise take `key`
    // and leave `as name` stranded
    propertyWithRenameParser,
    // propertyWithValue MUST be tried before shorthand — the ':' disambiguates
    propertyWithValueParser(valueParser),
    _objectPatternShorthandParser,
  );

const _bindingObjectPropertyParser: Parser<
  ObjectPatternProperty | ObjectPatternShorthand | RestPattern
> = objectPatternPropertyParser(lazy(() => bindingPatternParser));

export const objectBindingPatternParser: Parser<ObjectPattern> = label(
  "an object binding pattern",
  withLoc(
    seqC(
      set("type", "objectPattern"),
      char("{"),
      optionalSpacesOrNewline,
      captureCaptures(
        commaDelimitedListCaptures(
          _bindingObjectPropertyParser,
          OBJECT_PATTERN_LIST,
          "properties",
          "propertyTrivia",
        ),
      ),
      optionalSpacesOrNewline,
      char("}"),
    ),
  ),
);

// ---- match pattern parsers ----

// Result patterns: `success`, `success(v)`, `failure`, `failure(e)`. Must be
// placed in `_matchPatternParser` BEFORE `variableNameParser`, so `success`
// and `failure` in pattern position are intercepted before they'd parse as
// bare variable names. In expression position, `success(42)` etc. remain
// valid function calls because expression parsers do not use this parser.
type ResultPatternBase = {
  type: "resultPattern";
  kind: "success" | "failure";
  binding: string | null;
};

export const resultPatternParser: Parser<ResultPattern> = withLoc(
  (input: string): ParserResult<ResultPatternBase> => {
    // Try "success" or "failure" keyword + identifier boundary so `successful`
    // does NOT match. A soft failure here lets the outer `or` fall through to
    // `variableNameParser`.
    const kwResult = or(str("success"), str("failure"))(input);
    if (!kwResult.success) return kwResult;
    const kind = kwResult.result as "success" | "failure";
    const boundary = not(varNameChar)(kwResult.rest);
    if (!boundary.success) {
      return fail("not a result pattern keyword boundary")(input);
    }

    // Bare form: no `(` after the keyword.
    if (kwResult.rest[0] !== "(") {
      return success({ type: "resultPattern", kind, binding: null }, kwResult.rest);
    }

    // Committed to the result-pattern form: once we see `success(` or
    // `failure(`, the next token MUST be an identifier followed by `)`.
    // `parseError` runs the wrapped sequence and throws on failure, which
    // bypasses the surrounding `or` in `_matchPatternParser` — without this,
    // `success()` would silently fall through to `variableNameParser`
    // (parsing `success` as a bare identifier and leaving `()` as remainder).
    const bindingResult = parseError(
      `expected an identifier in result pattern binding (e.g. \`${kind}(name)\`); empty parens and non-identifier expressions are not allowed`,
      char("("),
      optionalSpacesOrNewline,
      capture(variableNameParser, "binding"),
      optionalSpacesOrNewline,
      char(")"),
    )(kwResult.rest);
    if (!bindingResult.success) return bindingResult;
    return success(
      {
        type: "resultPattern",
        kind,
        binding: (bindingResult.result.binding as { value: string }).value,
      },
      bindingResult.rest,
    );
  },
);

// Effect patterns: `std::read`, `std::read({ data })`. Mirrors
// resultPatternParser, but the constructor is a namespaced effect name and the
// optional binding is an object pattern over the whole interrupt (the
// scrutinee), not a single identifier. Must be placed in `_matchPatternBase`
// and `_isRhsParser` BEFORE `variableNameParser` / `typePatternParser`. Only a
// `::`-containing name is intercepted here; a bare `foo` stays a binder / type
// reference because `namespaceIdentifier` soft-fails on it.
// The character set of varNameChar as a regex, for cheap lookahead scans that
// must not pay for a combinator run.
const VAR_NAME_CHAR_RE = /[A-Za-z0-9_]/;

export const effectPatternParser: Parser<EffectPattern> = withLoc(
  (input: string): ParserResult<EffectPattern> => {
    // Namespaced name only. A soft failure here lets the outer `or` fall
    // through to variableNameParser (a bare identifier is a binder). Gated by
    // a raw character scan for `<ident>::` first: this parser sits ahead of
    // the bare-binder path in two hot or-chains (match patterns and `is`
    // right-hand sides), so the common no-`::` case must cost a scan, not a
    // namespaceIdentifier run.
    let gate = 0;
    while (gate < input.length && VAR_NAME_CHAR_RE.test(input[gate])) gate++;
    if (gate === 0 || input[gate] !== ":" || input[gate + 1] !== ":") {
      return failure(
        "expected interrupt effect with ::, e.g. std::read or myapp::deploy",
        input,
      ) as ParserResult<EffectPattern>;
    }
    const name = namespaceIdentifier(input);
    if (!name.success) return name as ParserResult<EffectPattern>;
    const effect = name.result;

    // Bare form: no `(` after the name. Spaces before a `(` still mean the
    // binding form — `std::read ({ data })` must not silently take the bare
    // branch, leave ` ({ data })` unconsumed, and die downstream with a
    // generic error instead of the committed diagnostic below. Newlines are
    // not skipped: arms are newline-separated, so a `(` on the next line is
    // the next arm's problem, not this pattern's.
    let afterName = 0;
    while (name.rest[afterName] === " " || name.rest[afterName] === "\t") afterName++;
    if (name.rest[afterName] !== "(") {
      return success({ type: "effectPattern", effect, binding: null }, name.rest);
    }

    // Committed to the effect-pattern form: once we see `<effect>(`, the
    // binding MUST be an object pattern. `parseError` bypasses the surrounding
    // `or` — without it, `std::read(data)` (a positional binding, the mistake
    // this alias exists to catch) would soft-fail, fall through to
    // variableNameParser, and die later with an error naming nothing the
    // author wrote. Mirrors resultPatternParser's commit above.
    const bindingResult = parseError(
      `an effect pattern binding must be an object pattern, e.g. \`${effect}({ data })\``,
      char("("),
      optionalSpacesOrNewline,
      capture(
        lazy(() => objectMatchPatternParser),
        "binding",
      ),
      optionalSpacesOrNewline,
      char(")"),
    )(name.rest.slice(afterName));
    if (!bindingResult.success) return bindingResult as ParserResult<EffectPattern>;
    // The capture is present whenever parseError returned success — a missing
    // one would be a loud crash here, not a silent downgrade to the bare
    // pattern (which would drop the binding and its value-matcher checks).
    return success(
      {
        type: "effectPattern",
        effect,
        binding: bindingResult.result.binding as ObjectPattern,
      },
      bindingResult.rest,
    );
  },
) as Parser<EffectPattern>;

// A type in pattern position: `is string`, `is Person`, `is number[]`, and
// the match-arm suffix `pattern: Type`. Parses one non-union,
// non-intersection type — bare inline unions and intersections are
// deliberately not spellable in pattern position (use a named alias). This
// must be intersectionItemParser, not unionItemParser: the intersection
// separator `&` would otherwise half-consume the expression operator `&&`
// in `x is string && y` and strand the parse mid-token.
export const typePatternParser: Parser<TypePattern> = withLoc(
  map(intersectionItemParser, (typeHint) => ({
    type: "typePattern" as const,
    pattern: null,
    typeHint,
  })),
) as Parser<TypePattern>;

// The right-hand side of the `is` operator. Same alternatives as
// _matchPatternParser EXCEPT the bare-identifier binder, which is retired
// after `is`: a top-level bare identifier there is always a type reference
// (see the type-patterns spec, "How is Type coexists with binder patterns").
// Literals and result patterns run first so `is null` / `is true` /
// `is success` keep their existing meanings; typePatternParser is last and
// catches type names (`string`, `Person`, `number[]`).
const _isRhsParser = (input: string): ParserResult<MatchPattern> => {
  const parser = or(
    lazy(() => arrayMatchPatternParser),
    lazy(() => objectMatchPatternParser),
    restPatternParser,
    wildcardPatternParser,
    nullParser,
    booleanParser,
    unitLiteralParser,
    resultPatternParser,
    // effectPatternParser MUST come before typePatternParser: after `is`, a
    // bare identifier is a type reference, and typePatternParser would take
    // `std` as a type name and strand `::read`. Safe unconditionally — the type
    // grammar has no `::`, so an effect pattern can never shadow a type.
    effectPatternParser,
    numberParser,
    _stringParser,
    typePatternParser,
  );
  return parser(input) as ParserResult<MatchPattern>;
};
export const isRhsParser: Parser<MatchPattern> = _isRhsParser;

const _matchPatternBase = (input: string): ParserResult<MatchPattern> => {
  // NOTE: cannot reuse simpleLiteralParser directly because it tries
  // numberParser before variableNameParser, and numberParser is greedy on `_`
  // (e.g. `_foo` would parse as `{type: "number", value: ""}` with rest `foo`).
  // We must place variableNameParser before numberParser here.
  const parser = or(
    lazy(() => arrayMatchPatternParser),
    lazy(() => objectMatchPatternParser),
    restPatternParser,
    // wildcard MUST come before variableNameParser so `_` doesn't match as identifier
    wildcardPatternParser,
    nullParser,
    booleanParser,
    unitLiteralParser,
    // resultPatternParser MUST come before variableNameParser so `success` /
    // `failure` are intercepted before they'd parse as bare identifiers.
    resultPatternParser,
    // effectPatternParser matches a `::`-containing name (`std::read`), which a
    // bare identifier can never be, so it must run before variableNameParser
    // to intercept the effect name before it'd parse as a binder.
    effectPatternParser,
    variableNameParser,
    numberParser,
    _stringParser,
  );
  return parser(input) as ParserResult<MatchPattern>;
};

/** Pattern shapes a `: Type` suffix may follow. The suffix attaches to a whole
 *  pattern, never to an object field — `{ name: n }: {name: string}` is the
 *  spelling, and there is no per-field form. */
function takesTypeSuffix(pattern: MatchPattern): boolean {
  return (
    pattern.type === "variableName" ||
    pattern.type === "objectPattern" ||
    pattern.type === "arrayPattern" ||
    pattern.type === "wildcardPattern"
  );
}

/**
 * A match pattern, plus an optional `: Type` suffix.
 *
 * The suffix used to be arm-level only, which meant `["cat", p: SafePath]` did
 * not parse — you could type the whole arm but not a piece of it. Wiring it in
 * HERE makes it available wherever a pattern appears, at any depth, because
 * nested elements and property values both come through this parser.
 *
 * Written as parse-base-then-peek rather than as another `or` alternative on
 * purpose. An alternative that began by parsing a pattern would left-recurse
 * (this parser calling itself at the same position), and even guarded against
 * that it would re-parse every nested element twice — once speculatively for
 * the suffix form, once for the plain one. Peeking costs one optional parse of
 * `:` and nothing else.
 */
const _matchPatternParser = (input: string): ParserResult<MatchPattern> => {
  const base = _matchPatternBase(input);
  if (!base.success) return base;
  const pattern = base.result as MatchPattern;
  if (!takesTypeSuffix(pattern)) return base;
  const suffix = armTypeSuffixParser(base.rest);
  if (!suffix.success) return base;
  return success(
    {
      type: "typePattern" as const,
      // `_: Type` is a test with nothing to bind, matching wildcardSuffixParser.
      pattern: pattern.type === "wildcardPattern" ? null : (pattern as BindingPattern),
      typeHint: (suffix.result as { typeHint: VariableType }).typeHint,
      loc: "loc" in pattern ? pattern.loc : undefined,
    } as MatchPattern,
    suffix.rest,
  );
};
export const matchPatternParser: Parser<MatchPattern> = _matchPatternParser;

export const arrayMatchPatternParser: Parser<ArrayPattern> = label(
  "an array match pattern",
  (input: string): ParserResult<ArrayPattern> => {
    const parser = withLoc(
      seqC(
        set("type", "arrayPattern"),
        char("["),
        optionalSpacesOrNewline,
        captureCaptures(
          commaDelimitedListCaptures(
            lazy(() => matchPatternParser) as Parser<ArrayPattern["elements"][number]>,
            ARRAY_PATTERN_LIST,
            "elements",
            "elementTrivia",
          ),
        ),
        optionalSpacesOrNewline,
        char("]"),
      ),
    );
    const result = parser(input);
    if (!result.success) return result;
    enforceAtMostOneRest(result.result.elements);
    return result;
  },
);

// A property value uses the is-RHS rule: a bare identifier is a TYPE, not a
// binder. `{ name: string }` tests the field; `{ name as n }` renames it.
const _matchObjectPropertyParser: Parser<
  ObjectPatternProperty | ObjectPatternShorthand | RestPattern
> = objectPatternPropertyParser(lazy(() => isRhsParser));

export const objectMatchPatternParser: Parser<ObjectPattern> = label(
  "an object match pattern",
  withLoc(
    seqC(
      set("type", "objectPattern"),
      char("{"),
      optionalSpacesOrNewline,
      captureCaptures(
        commaDelimitedListCaptures(
          _matchObjectPropertyParser,
          OBJECT_PATTERN_LIST,
          "properties",
          "propertyTrivia",
        ),
      ),
      optionalSpacesOrNewline,
      char("}"),
    ),
  ),
);
