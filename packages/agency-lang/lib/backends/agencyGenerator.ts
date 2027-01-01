import process from "process";
import {
  AgencyComment,
  AgencyMultiLineComment,
  AgencyNode,
  AgencyProgram,
  Assignment,
  Comprehension,
  DebuggerStatement,
  Hole,
  InterruptStatement,
  Literal,
  MultiLineStringLiteral,
  NewLine,
  ObjectType,
  ObjectProperty,
  ParallelBlock,
  Scope,
  ScopeType,
  SeqBlock,
  StringLiteral,
  TypeAlias,
  VariableType,
  formatUnitLiteral,
  isExpressionNode,
} from "../types.js";
import { LineComment } from "../types/base.js";
import { ListTrivia, TriviaNode, isTrailingListTrivia } from "../types/dataStructures.js";

/** One rendered list item. `leadingLines` are whole lines that print above
 *  it (an object-type property's `@validate` tags); the shared renderer
 *  indents them, so callers hand back plain text. */
type RenderedListItem = {
  leadingLines?: string[];
  code: string;
};

type RenderListWithTriviaOptions<T> = {
  items: T[];
  trivia: ListTrivia[] | undefined;
  open: string;
  close: string;
  renderItem: (item: T, index: number) => RenderedListItem;
  separator: (index: number, itemCount: number) => string;
};

import { AccessChainElement, ValueAccess } from "../types/access.js";
import { declaredName } from "../types/hole.js";
import { CodeLiteral } from "../types/codeLiteral.js";
import { LEGAL_IDENTIFIER } from "../parsers/parsers.js";
import { comprehensionPrefixString } from "../types/comprehension.js";
import { BlockArgument } from "../types/blockArgument.js";
import { AgencyArray, AgencyObject, AgencyObjectKV } from "../types/dataStructures.js";
import {
  FunctionCall,
  FunctionDefinition,
  FunctionParameter,
  markerKeywordsOf,
} from "../types/function.js";
import { GraphNodeDefinition } from "../types/graphNode.js";
import { IfElse } from "../types/ifElse.js";
import {
  ImportNameType,
  NamedImport,
  ImportNodeStatement,
  ImportStatement,
} from "../types/importStatement.js";
import { ExportFromStatement } from "../types/exportFromStatement.js";
import { EffectDeclaration } from "../types/effectDeclaration.js";
import { MatchBlock, MatchBlockCase } from "../types/matchBlock.js";
import { ReturnStatement } from "../types/returnStatement.js";
import { GotoStatement } from "../types/gotoStatement.js";
import { ForLoop } from "../types/forLoop.js";
import { WhileLoop } from "../types/whileLoop.js";
import { variableTypeToString, effectSetToSource } from "./typescriptGenerator/typeToString.js";
import { AgencyConfig, BUILTIN_VARIABLES } from "@/config/config.js";
import { mergeConfig } from "@/config/merge.js";
import { MessageThread } from "@/types/messageThread.js";
import { Skill } from "@/types/skill.js";
import {
  BinOpArgument,
  BinOpExpression,
  Operator,
  PRECEDENCE,
  PREFIX_OPS,
  bindsTighterThanCast,
} from "@/types/binop.js";
import { expressionToString } from "@/utils/node.js";
import { Keyword } from "@/types/keyword.js";
import { type HandleBlock, writtenHandleBlock } from "@/types/handleBlock.js";
import { FinalizeBlock } from "@/types/finalizeBlock.js";
import { GuardBlock } from "@/types/guardBlock.js";
import { Tag, isDecoratorTag } from "@/types/tag.js";
import { NewExpression } from "@/types/newExpression.js";
import {
  ArrayPattern,
  BindingPattern,
  EffectPattern,
  MatchPattern,
  ObjectPattern,
  ObjectPatternProperty,
  ObjectPatternShorthand,
  RestPattern,
  ResultPattern,
  TypePattern,
  WildcardPattern,
} from "@/types/pattern.js";

type TypeRenderPolicy = "source" | "display";

// Escape the characters that have special meaning inside a string
// literal so the formatter's output round-trips through the parser.
// Mirror the escapes recognized by `stringTextSegmentParserFor` in
// `parsers.ts`. Only the *same* delimiter is escaped — the other two
// quote characters are left literal because Agency strings allow them
// to appear unescaped inside.
export function escapeStringText(s: string, delim: '"' | "'" | "`"): string {
  let out = "";
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === delim) {
      out += "\\" + delim;
      continue;
    }
    switch (c) {
      case "\\":
        out += "\\\\";
        break;
      case "\n":
        out += "\\n";
        break;
      case "\t":
        out += "\\t";
        break;
      case "\r":
        out += "\\r";
        break;
      case "\0":
        out += "\\0";
        break;
      case "$":
        // Only `${` starts an interpolation. Escape a bare `$` only
        // when followed by `{` so a literal `$5` stays as `$5`.
        if (s[i + 1] === "{") {
          out += "\\$";
        } else {
          out += "$";
        }
        break;
      default:
        out += c;
    }
  }
  return out;
}

/** Re-escape `${` -> `\${` and `"""` -> `\"""` when printing a triple-quoted
 * (raw) string's text. The parser decodes both escapes to literal text;
 * without re-escaping here, the formatter would emit a bare `${` and silently
 * turn a literal back into a live interpolation on the next parse, or a bare
 * `"""` and close the string early. Everything else stays raw — triple-quoted
 * strings do not escape backslashes, newlines, or single quotes. Uses
 * split/join so `$` in the replacement is not treated as a special pattern. */
function escapeMultiLineText(s: string): string {
  return s.split("${").join("\\${").split('"""').join('\\"""');
}

/** Statement types the single-statement arm grammar accepts in addition
 *  to expressions — matchBlockParserCase's inline alternation. */
const INLINE_ARM_STATEMENT_TYPES: readonly string[] = [
  "returnStatement",
  "gotoStatement",
  "assignment",
];

export class AgencyGenerator {
  protected graphNodes: GraphNodeDefinition[] = [];
  protected generatedStatements: string[] = [];
  protected generatedTypeAliases: string[] = [];
  protected typeAliases: Record<string, VariableType> = {};
  protected functionsUsed: Set<string> = new Set();
  protected importNodes: ImportStatement[] = [];
  protected importedNodes: ImportNodeStatement[] = [];
  /** Comments / blank lines at the very top of the file that must stay
   *  above the (sorted) imports block — e.g. file-level `// @tc-nocheck`,
   *  shebangs, module docstrings. Populated by `partitionImports()`. */
  protected importHeaderNodes: AgencyNode[] = [];
  /** Comments attached to each import statement (no blank line between
   *  them and the import). Travel with the import when imports get
   *  sorted, so `// @tc-ignore` above an import keeps suppressing it. */
  protected importAttachedComments: Map<ImportStatement | ImportNodeStatement, AgencyNode[]> =
    new Map();
  protected functionDefinitions: Record<string, FunctionDefinition> = {};
  protected currentScope: Scope[] = [{ type: "global" }];
  protected agencyConfig: AgencyConfig = {};

  private indentLevel: number = 0;
  private indentSize: number = 2;
  private debug: boolean = !!process.env.AGENCY_DEBUG;

  /**
   * When true, imports render in-place (in their original source position)
   * rather than being hoisted to the top of the file and sorted. Used by
   * `agency literate weave`, which needs to render the file in source
   * order so the prose / code alternation matches what the author wrote.
   */
  protected preserveOrder: boolean = false;

  constructor(args: { config?: AgencyConfig; preserveOrder?: boolean; debug?: boolean } = {}) {
    this.agencyConfig = mergeConfig(this.configDefaults(), args.config || {});
    this.preserveOrder = args.preserveOrder ?? false;
    // Explicit override for callers whose output must not vary with the
    // environment (agency doc); default keeps the AGENCY_DEBUG behavior.
    this.debug = args.debug ?? this.debug;
    if (this.agencyConfig.verbose) {
      console.log("Generator config:", this.agencyConfig);
    }
  }

  protected trace(methodName: string, result: string): string {
    if (!this.debug || result === "") return result;
    return `[${methodName}]${result}[/${methodName}]`;
  }

  configDefaults(): Partial<AgencyConfig> {
    return {};
  }

  generate(program: AgencyProgram): {
    output: string;
  } {
    // Pass 1: Collect all type aliases
    for (const node of program.nodes) {
      if (node.type === "typeAlias") {
        this.processTypeAlias(node);
      }
    }

    // Pass 2: Collect all node names
    for (const node of program.nodes) {
      if (node.type === "graphNode") {
        this.processGraphNodeName(node);
      }
    }

    // Partition the node stream: pull out the header (top-of-file
    // comments/blanks) and each import statement (with any comments
    // directly attached to it). This lets the imports block be sorted
    // while preserving `// @tc-ignore` / `// @tc-nocheck` placement.
    // Skipped in preserveOrder mode (literate weave) because the whole
    // point there is to leave nodes exactly where the author put them.
    // A local, never a write-back. The caller may own this tree — a `Code`
    // value from a `static const` is deep-frozen, and assigning to
    // `program.nodes` throws. Passes 3, 4 and 5 below read `nodes`; passes
    // 1 and 2 above ran before the partition and read `program.nodes`.
    const nodes = this.preserveOrder ? program.nodes : this.partitionImports(program.nodes);

    // Pass 3: Collect all node imports
    for (const node of nodes) {
      if (node.type === "importNodeStatement") {
        this.importedNodes.push(node);
      }
    }

    // Pass 4: Generate code for tools
    for (const node of nodes) {
      if (node.type === "function") {
        this.generatedStatements.push(this.processTool(node));
        this.collectFunctionSignature(node);
      }
    }

    this.preprocessAST();

    // Types that should have a blank line before/after them at the top level
    const BLOCK_TYPES = new Set(["graphNode", "function", "typeAlias"]);
    const NO_SPACE_TYPES = new Set(["comment", "multiLineComment", "tag", "newLine"]);

    // Pass 5: Process all nodes and generate code
    const stmtPairs: { type: string; code: string }[] = [];
    for (const node of nodes) {
      const result = this.processNode(node);
      if (result !== "" || node.type === "newLine") {
        // Collapse runs of blank lines to one. Import hoisting can leave
        // two newLine nodes adjacent (the hoisted import sat between
        // them), and re-parsing sees a different blank count than the
        // one printed — each fmt pass would then shift blank lines
        // instead of converging. One blank is the canonical form.
        const prev = stmtPairs[stmtPairs.length - 1];
        if (node.type === "newLine" && prev !== undefined && prev.type === "newLine") {
          continue;
        }
        stmtPairs.push({ type: node.type, code: result });
      }
    }
    // Join top-level statements: blank line between block declarations,
    // single newline between simple statements
    const stmtLines: string[] = [];
    for (let i = 0; i < stmtPairs.length; i++) {
      if (i > 0) {
        const prev = stmtPairs[i - 1];
        const curr = stmtPairs[i];
        if (
          (BLOCK_TYPES.has(prev.type) && !NO_SPACE_TYPES.has(curr.type)) ||
          (BLOCK_TYPES.has(curr.type) && !NO_SPACE_TYPES.has(prev.type))
        ) {
          stmtLines.push(""); // blank line
        }
      }
      stmtLines.push(stmtPairs[i].code);
    }

    const output: string[] = [];

    // In preserveOrder mode, imports already rendered in-place via
    // processNodeInner, so we skip both the top-of-file header reflow
    // and the sorted import block.
    if (!this.preserveOrder) {
      this.addIfNonEmpty(this.renderImportHeader(), output);
      const importsBlock = this.sortAndRenderImports();
      if (importsBlock.trim() !== "") {
        output.push(importsBlock);
        // Exactly one blank line after the import block. partitionImports
        // swallowed the import-region newLine nodes, so this is the only
        // source of that separation — one per pass, convergent.
        output.push("");
      }
    }
    this.addIfNonEmpty(this.generatedTypeAliases.join("\n"), output);
    this.addIfNonEmpty(stmtLines.join("\n"), output);

    return {
      output: output.join("\n"),
    };
  }

  /**
   * Split the node stream into three pieces:
   *
   *   1. `importHeaderNodes` — contiguous comments/blank lines at the
   *      very top of the file (before any code or any import-attached
   *      comment). These render unchanged above the sorted imports block.
   *   2. Imports + comments attached to each one — tracked in
   *      `importAttachedComments`. A comment is "attached" iff it sits
   *      directly above its import with no blank line between them. This
   *      keeps `// @tc-ignore` above an import even when the import is
   *      moved by sorting.
   *   3. Everything else — returned as the new node stream for the
   *      remaining passes to process normally.
   *
   * Imports themselves are kept in `program.nodes` (returned here) so the
   * existing collection pass for `importNodes` / `importedNodes` still
   * sees them. The render path skips them because `processNode` for an
   * import returns "".
   */
  private partitionImports(nodes: AgencyNode[]): AgencyNode[] {
    const isImport = (n: AgencyNode): boolean =>
      n.type === "importStatement" || n.type === "importNodeStatement";
    const isComment = (n: AgencyNode): boolean =>
      n.type === "comment" || n.type === "multiLineComment";

    // 1) Eat top-of-file header. The header is the contiguous run of
    //    comment lines at the very top, terminated by either:
    //      - a blank line (newLine) — included in the header so the
    //        visual separation between header and imports is preserved,
    //      - any other node (code, import) — header ends just before it.
    //
    //    A blank line *terminates* header eating. Comments below the
    //    blank line are NOT header; they participate in import-comment
    //    attachment instead. This is what lets a user park `// @tc-ignore`
    //    above an import: separate it from the header region with a
    //    blank line, and it travels with its import when imports are
    //    sorted.
    let i = 0;
    const header: AgencyNode[] = [];
    while (i < nodes.length) {
      const n = nodes[i];
      if (isComment(n)) {
        header.push(n);
        i++;
        continue;
      }
      if (n.type === "newLine") {
        header.push(n);
        i++;
        break; // blank line ends the header
      }
      break; // any other node — header ends here
    }

    // 2) Everything eaten as header stays at the top. We do NOT pop the
    //    trailing comments back to attach them to the first import: the
    //    whole contiguous top-of-file region is sacred (per spec: comments
    //    at the top of the file stay at the top). For `@tc-ignore` to
    //    travel with an import, the user separates it from the header
    //    region with a blank line.
    this.importHeaderNodes = header;

    // 3) Process the rest: for any imports, pull off their directly-
    //    preceding comments (no blank line between). Comments separated
    //    by a blank line stay in the stream.
    const rest: AgencyNode[] = [];
    let commentBuf: AgencyNode[] = [];
    // Whitespace inside the import REGION (between imports, and between
    // the last import and the first real statement) belongs to the
    // sorted-block renderer, which emits its own group separators and
    // exactly one blank line after the block. Keeping those newLine
    // nodes in `rest` double-counts them with the renderer's — and
    // since the group separators re-parse as newLine nodes, each fmt
    // pass would add one more blank line. Swallowing them here is what
    // makes formatting CONVERGE (the round-trip gate's idempotence
    // invariant pins this).
    let inImportRegion = true;
    while (i < nodes.length) {
      const n = nodes[i];
      if (isComment(n)) {
        commentBuf.push(n);
        i++;
        continue;
      }
      if (n.type === "newLine") {
        if (inImportRegion && commentBuf.length === 0) {
          i++;
          continue;
        }
        // Blank line — any buffered comments are not "attached" to a
        // following import; flush them back into the stream.
        rest.push(...commentBuf, n);
        commentBuf = [];
        inImportRegion = false;
        i++;
        continue;
      }
      if (isImport(n)) {
        this.importAttachedComments.set(n as ImportStatement | ImportNodeStatement, commentBuf);
        commentBuf = [];
        rest.push(n);
        i++;
        continue;
      }
      // Other code — comment buffer wasn't attached to an import.
      rest.push(...commentBuf, n);
      commentBuf = [];
      inImportRegion = false;
      i++;
    }
    rest.push(...commentBuf);
    return rest;
  }

  /**
   * Render the top-of-file header (comments + blank lines that sit above
   * the imports block). Returns an empty string when there are none.
   */
  private renderImportHeader(): string {
    if (this.importHeaderNodes.length === 0) return "";
    const lines: string[] = [];
    for (const n of this.importHeaderNodes) {
      const code = this.processNode(n);
      if (code !== "" || n.type === "newLine") lines.push(code);
    }
    return lines.join("\n");
  }

  addIfNonEmpty(str: string, lines: string[]): void {
    if (str.trim() !== "") {
      lines.push(str);
    }
  }

  protected preprocessAST(): void {}

  protected generateBuiltins(): string {
    return "";
  }

  protected generateImports(): string {
    return "";
  }

  protected preprocess(): string {
    return "";
  }

  protected postprocess(): string {
    return "";
  }

  protected collectFunctionSignature(node: FunctionDefinition): void {
    this.functionDefinitions[declaredName(node.functionName)] = node;
  }

  protected processGraphNodeName(node: GraphNodeDefinition): void {}

  public processNode(node: AgencyNode): string {
    const result = this.processNodeInner(node);
    const traced = this.trace(node.type, result);
    return this.appendTrailingComment(traced, node.trailingComment);
  }

  private processNodeInner(node: AgencyNode): string {
    switch (node.type) {
      case "typeAlias":
        return this.processTypeAlias(node);
      case "effectDeclaration":
        return this.processEffectDeclaration(node);
      case "assignment":
        return this.processAssignment(node);
      case "function":
        return this.processFunctionDefinition(node);
      case "functionCall":
        return this.processFunctionCall(node);
      case "valueAccess":
        return this.processValueAccess(node);
      case "comment":
        return this.processComment(node);
      case "multiLineComment":
        return this.processMultiLineComment(node);
      case "matchBlock":
        return this.processMatchBlock(node);
      case "number":
      case "unitLiteral":
      case "multiLineString":
      case "string":
      case "variableName":
      case "boolean":
      case "null":
        return this.generateLiteral(node);
      case "returnStatement":
        return this.processReturnStatement(node);
      case "gotoStatement":
        return this.processGotoStatement(node);
      case "debuggerStatement":
        return this.processDebuggerStatement(node);
      case "agencyArray":
        return this.processAgencyArray(node);
      case "agencyObject":
        return this.processAgencyObject(node);
      case "decoratorCallField":
        throw new Error("Decorator call metadata has no Agency source form.");
      case "graphNode":
        return this.processGraphNode(node);
      case "importStatement":
        if (this.preserveOrder) return this.processImportStatement(node);
        this.importNodes.push(node);
        return "";
      case "importNodeStatement":
        if (this.preserveOrder) return this.processImportNodeStatement(node);
        // Pass 3 (build) already collected node imports from
        // program.nodes; without this guard each one renders TWICE in
        // the sorted block, and the duplicates compound on every fmt
        // pass (found by the round-trip gate on imports.agency).
        if (!this.importedNodes.includes(node)) {
          this.importedNodes.push(node);
        }
        return "";
      case "exportFromStatement":
        return this.processExportFromStatement(node);
      case "forLoop":
        return this.processForLoop(node);
      case "whileLoop":
        return this.processWhileLoop(node);
      case "ifElse":
        return this.processIfElse(node);
      case "newLine":
        return this.processNewLine(node);
      case "rawCode":
        return node.value;
      case "messageThread":
        return this.processMessageThread(node);
      case "handleBlock":
        return this.processHandleBlock(node);
      case "finalizeBlock":
        return this.processFinalizeBlock(node);
      case "guardBlock":
        return this.processGuardBlock(node);
      case "comprehension":
        return this.processComprehension(node);
      case "withModifier":
        return `${this.processNode(node.statement)} with ${node.handlerName}`;
      case "staticStatement":
        return `static ${this.processNode(node.statement)}`;
      case "skill":
        return this.processSkill(node);
      case "binOpExpression":
        return this.processBinOpExpression(node);
      case "keyword":
        return this.processKeyword(node);
      case "tag":
        return this.formatTag(node);
      case "tryExpression":
        // remove extra indentation
        return `try ${this.processNode(node.call).trim()}`;
      case "newExpression":
        return this.processNewExpression(node);
      case "schemaExpression":
        return `schema(${this.renderTypeSource(node.typeArg)})`;
      case "regex":
        return `re/${node.pattern}/${node.flags}`;
      case "interruptStatement":
        return this.processInterruptStatement(node);
      case "objectPattern":
      case "arrayPattern":
      case "restPattern":
      case "wildcardPattern":
      case "resultPattern":
      case "effectPattern":
        return this.formatPattern(node);
      case "isExpression":
        return `${this.processNode(node.expression).trim()} is ${this.formatIsRhs(node.pattern)}`;
      case "castExpression": {
        const inner = this.processNode(node.expression).trim();
        const operand = node.expression.type === "binOpExpression" ? `(${inner})` : inner;
        return `${operand} as ${this.renderTypeSource(node.targetType)}${node.checked ? "!" : ""}`;
      }
      case "parallelBlock":
        return this.processParallelBlock(node);
      case "seqBlock":
        return this.processSeqBlock(node);
      case "hole":
        return this.formatHole(node);
      case "codeLiteral":
        return this.processCodeLiteral(node);
      case "splice":
        // Spaces inside the parens are the canonical form: `$( f(x) )`.
        // The expression prints through the ordinary node printer, so
        // nested calls and code-literal arguments format normally. Trimmed
        // because processNode applies the enclosing indentation, which in
        // body position would land inside the parens as `$(   f(x) )`.
        return `$( ${this.processNode(node.expression).trim()} )`;
      default:
        throw new Error(`Unhandled Agency node type: ${(node as any).type}`);
    }
  }

  protected formatHole(node: Hole): string {
    const sigil = node.splice ? "#..." : "#";
    // A name outside the identifier grammar must print back with quotes
    // or the round trip breaks.
    const name = LEGAL_IDENTIFIER.test(node.name) ? node.name : `"${node.name}"`;
    const annotation = node.typeAnnotation ? `: ${this.renderTypeSource(node.typeAnnotation)}` : "";
    return `${sigil}${name}${annotation}`;
  }

  protected processInterruptStatement(node: InterruptStatement): string {
    const args = this.renderArgList(node.arguments, undefined, node.argumentTrivia);
    // `raise` lowers to an interruptStatement; viaRaise drives the keyword.
    const keyword = node.viaRaise ? "raise" : "interrupt";
    if (node.effect === "unknown") {
      return this.indentStr(`${keyword}${args}`);
    }
    return this.indentStr(`${keyword} ${node.effect}${args}`);
  }

  protected needsParensLeft(child: BinOpArgument, parentOp: Operator): boolean {
    if (child.type !== "binOpExpression") return false;
    // For right-associative ops like **, (2 ** 3) ** 4 needs parens on the left
    if (parentOp === "**") return PRECEDENCE[child.operator] <= PRECEDENCE[parentOp];
    return PRECEDENCE[child.operator] < PRECEDENCE[parentOp];
  }

  protected needsParensRight(child: BinOpArgument, parentOp: Operator): boolean {
    if (child.type === "castExpression") {
      return bindsTighterThanCast(parentOp);
    }
    // A prefix operator binds to the atom before `is` takes it, so
    // `!value is string` reads as `(!value) is string`.
    if (child.type === "isExpression") {
      return PREFIX_OPS.includes(parentOp);
    }
    if (child.type !== "binOpExpression") {
      return false;
    }
    return PRECEDENCE[child.operator] <= PRECEDENCE[parentOp];
  }

  protected startScope(scope: Scope): void {
    this.currentScope.push(scope);
  }

  protected endScope(): void {
    this.currentScope.pop();
  }

  protected getCurrentScope(): Scope {
    return this.currentScope[this.currentScope.length - 1];
  }

  protected isAgencyFunction(
    functionName: string,
    context: "valueAccess" | "functionArg" | "topLevelStatement",
  ): boolean {
    if (context === "valueAccess") {
      return false;
    }
    return !!this.functionDefinitions[functionName];
  }

  // Indent helpers

  private indent(level = this.indentLevel): string {
    return " ".repeat(level * this.indentSize);
  }

  private increaseIndent(): void {
    this.indentLevel++;
  }

  private decreaseIndent(): void {
    this.indentLevel--;
  }

  private indentStr(str: string): string {
    return `${this.indent()}${str}`;
  }

  // Wrapping helpers

  /** `renderItems` is a callback, not an array, because a multi-line item has
   *  to be built at the depth it will actually print at. Rewriting an
   *  already-rendered item's lines instead would reach inside triple-quoted
   *  strings, whose newlines are data rather than layout, and silently change
   *  the program. So the items are rendered once to measure, and rendered
   *  again after the indent increases if the list turns out to wrap. */
  private wrapList(
    renderItems: () => string[],
    prefix: string,
    open: string,
    close: string,
    suffix: string = "",
  ): string {
    const items = renderItems();
    const inline = `${prefix}${open}${items.join(", ")}${close}${suffix}`;
    // An empty list never wraps: wrapping zero items prints `(\n\n)`,
    // which the parser rejects (found by the round-trip gate on a
    // zero-param def with a long return+raises clause). Length overflow
    // on an empty list has nothing to move to another line anyway.
    if (items.length === 0) return inline;
    if (this.indentStr(inline).length <= 80) return inline;
    this.increaseIndent();
    const lines = renderItems().map((item) => this.indentStr(`${item},`));
    this.decreaseIndent();
    return `${prefix}${open}\n${lines.join("\n")}\n${this.indent()}${close}${suffix}`;
  }

  private renderParams(parameters: FunctionParameter[], policy: TypeRenderPolicy): string[] {
    return parameters.map((p) => {
      const prefix = p.variadic ? "..." : "";
      // `baseUrl | url`: the aliases a runtime caller may use, printed back
      // as written.
      const name = [p.name, ...(p.aliases ?? [])].join(" | ");
      const defaultText = this.paramDefaultOf(p);
      const defaultSuffix = defaultText === null ? "" : ` = ${defaultText}`;
      if (p.typeHint) {
        const typeStr = this.renderType(p.typeHint, policy);
        const bang = p.validated ? "!" : "";
        return `${prefix}${name}: ${typeStr}${bang}${defaultSuffix}`;
      } else {
        return `${prefix}${name}${defaultSuffix}`;
      }
    });
  }

  // Type system methods

  private renderTypeSource(type: VariableType): string {
    return variableTypeToString(type, this.typeAliases, true, {
      objectType: (objectType, printChild) => {
        if (!objectType.trivia?.length && !this.objectTypeHasPropertyMetadata(objectType)) {
          return undefined;
        }
        return this.renderObjectTypeSource(objectType, printChild);
      },
    });
  }

  private renderTypeDisplay(type: VariableType): string {
    return variableTypeToString(type, this.typeAliases, true, {
      objectType: (objectType, printChild) => {
        if (!this.objectTypeHasPropertyMetadata(objectType)) {
          return undefined;
        }
        return this.renderObjectTypeSource({ ...objectType, trivia: undefined }, printChild);
      },
    });
  }

  private objectTypeHasPropertyMetadata(objectType: ObjectType): boolean {
    return objectType.properties.some(
      (property) => !!property.tags?.length || !!property.description,
    );
  }

  private renderType(type: VariableType, policy: TypeRenderPolicy): string {
    return policy === "source" ? this.renderTypeSource(type) : this.renderTypeDisplay(type);
  }

  private stringifyProp(prop: ObjectProperty, printChild: (child: VariableType) => string): string {
    const isUnionWithNull =
      prop.value.type === "unionType" &&
      prop.value.types.some((t) => t.type === "primitiveType" && t.value === "null");

    if (isUnionWithNull) {
      const nonNullTypes = (prop.value as any).types.filter(
        (t: VariableType) => !(t.type === "primitiveType" && t.value === "null"),
      );
      const unionWithoutNull: VariableType =
        nonNullTypes.length === 1 ? nonNullTypes[0] : { type: "unionType", types: nonNullTypes };
      let str = `${prop.key}?: ${printChild(unionWithoutNull)}`;
      if (prop.description) {
        str += ` # ${prop.description}`;
      }
      return str;
    }

    let str = `${prop.key}: ${printChild(prop.value)}`;
    if (prop.description) {
      str += ` # ${prop.description}`;
    }
    return str;
  }

  /** One trivia node as its own source line. */
  protected renderTriviaNode(node: TriviaNode): string {
    if (node.type === "newLine") {
      return "";
    }
    if (node.type === "comment") {
      return this.processComment(node);
    }
    return this.processMultiLineComment(node);
  }

  /** Comments that print on their own line ABOVE item `anchorIndex`. */
  protected beforeTriviaAt(trivia: ListTrivia[] | undefined, anchorIndex: number): TriviaNode[] {
    return (trivia ?? [])
      .filter((entry) => entry.anchorIndex === anchorIndex && entry.placement !== "trailing")
      .flatMap((entry) => entry.comments);
  }

  /** Comments that print at the END of item `anchorIndex`'s line. */
  protected trailingTriviaAt(trivia: ListTrivia[] | undefined, anchorIndex: number): LineComment[] {
    return (trivia ?? [])
      .filter(isTrailingListTrivia)
      .filter((entry) => entry.anchorIndex === anchorIndex)
      .flatMap((entry) => entry.comments);
  }

  /** Render one multiline list, owning indentation and both comment
   *  placements. Callers supply how to render an item and where separators
   *  go; they must not place comments themselves. */
  protected renderListWithTrivia<T>(args: RenderListWithTriviaOptions<T>): string {
    this.increaseIndent();
    const lines: string[] = [];

    for (let index = 0; index < args.items.length; index++) {
      for (const node of this.beforeTriviaAt(args.trivia, index)) {
        lines.push(this.renderTriviaNode(node));
      }

      const item = args.renderItem(args.items[index], index);
      for (const leadingLine of item.leadingLines ?? []) {
        lines.push(this.indentStr(leadingLine));
      }
      const separator = args.separator(index, args.items.length);
      let line = this.indentStr(`${item.code}${separator}`);
      for (const comment of this.trailingTriviaAt(args.trivia, index)) {
        line = this.appendTrailingComment(line, comment);
      }
      lines.push(line);
    }

    for (const node of this.beforeTriviaAt(args.trivia, args.items.length)) {
      lines.push(this.renderTriviaNode(node));
    }

    this.decreaseIndent();
    return `${args.open}\n${lines.join("\n")}\n${this.indentStr(args.close)}`;
  }

  protected aliasedTypeToString(aliasedType: VariableType, policy: TypeRenderPolicy): string {
    if (policy === "display") {
      if (aliasedType.type === "objectType") {
        return this.renderObjectTypeSource({ ...aliasedType, trivia: undefined }, (child) =>
          this.renderTypeDisplay(child),
        );
      }
      return this.renderTypeDisplay(aliasedType);
    }
    if (aliasedType.type === "objectType") {
      return this.renderObjectTypeSource(aliasedType, (child) => this.renderTypeSource(child));
    }
    return this.renderTypeSource(aliasedType);
  }

  private renderObjectTypeSource(
    objectType: ObjectType,
    printChild: (child: VariableType) => string,
  ): string {
    return this.renderListWithTrivia({
      items: objectType.properties,
      trivia: objectType.trivia,
      open: "{",
      close: "}",
      // `@validate(...)` / `@jsonSchema(...)` annotations render on their
      // own lines above the property, matching source layout.
      renderItem: (prop) => ({
        leadingLines: (prop.tags ?? []).map((tag) => this.formatTag(tag).trim()),
        code: this.stringifyProp(prop, printChild),
      }),
      separator: (index, count) => (index === count - 1 ? "" : ";"),
    });
  }

  protected processEffectDeclaration(node: EffectDeclaration): string {
    // Empty `{}` renders inline; non-empty payloads go through the shared
    // object-type renderer (which already decides inline vs. multi-line).
    const body =
      node.payloadType.properties.length === 0
        ? "{}"
        : this.aliasedTypeToString(node.payloadType, "source");
    return (
      this.formatDocComment(node) +
      this.formatAttachedTags(node) +
      this.indentStr(`effect ${node.effect} ${body}`)
    );
  }

  protected processTypeAlias(node: TypeAlias): string {
    this.typeAliases[node.aliasName] = node.aliasedType;
    const aliasedTypeStr = this.aliasedTypeToString(node.aliasedType, "source");
    const exportPrefix = node.exported ? "export " : "";
    // An effectSet declaration uses the `effectSet` keyword; its RHS is an
    // effect set rendered via `effectSetTypeToString` so `<*>` (stored as the
    // `any` primitive) round-trips as `<*>` rather than `any`.
    if (node.isEffectSet) {
      return (
        this.formatDocComment(node) +
        this.indentStr(
          `${exportPrefix}effectSet ${node.aliasName} = ${this.effectSetTypeToString(node.aliasedType)}`,
        )
      );
    }
    const typeParamsStr = this.formatTypeParams(node.typeParams, "source");
    const valueParamsStr = this.formatValueParams(node.valueParams, "source");
    return (
      this.declarationAnnotationPrefixOf(node) +
      this.indentStr(
        this.composeTypeAliasAssignment(
          `${exportPrefix}type ${node.aliasName}${typeParamsStr}${valueParamsStr}`,
          aliasedTypeStr,
        ),
      )
    );
  }

  private composeTypeAliasAssignment(prefix: string, rhs: string): string {
    return rhs.startsWith("\n") ? `${prefix} =${rhs}` : `${prefix} = ${rhs}`;
  }

  /**
   * Format the `<T, U = string, ...>` chunk of a generic alias declaration.
   * Returns an empty string when there are no type params.
   */
  private formatTypeParams(params: TypeAlias["typeParams"], policy: TypeRenderPolicy): string {
    if (!params || params.length === 0) return "";
    const parts = params.map((p) => {
      if (!p.default) return p.name;
      const def = this.renderType(p.default, policy);
      return `${p.name} = ${def}`;
    });
    return `<${parts.join(", ")}>`;
  }

  /**
   * Format the `(low: number, high: number = 10)` chunk of a
   * value-parameterized alias declaration. Returns an empty string when
   * there are no value params.
   */
  private formatValueParams(params: TypeAlias["valueParams"], policy: TypeRenderPolicy): string {
    if (!params || params.length === 0) return "";
    const parts = params.map((p) => {
      const typeStr = this.renderType(p.type, policy);
      const base = `${p.name}: ${typeStr}`;
      if (p.default === undefined) return base;
      return `${base} = ${this.processNode(p.default).trim()}`;
    });
    return `(${parts.join(", ")})`;
  }

  // Assignment and literals

  protected processAssignment(node: Assignment): string {
    const tags = this.formatAttachedTags(node);
    const chainStr =
      node.accessChain?.map((ce) => this.processAccessChainElement(ce)).join("") ?? "";
    const bangSuffix = node.validated ? "!" : "";
    // Destructuring pattern takes precedence over the bare variableName.
    const lhs = node.pattern
      ? this.formatPattern(node.pattern)
      : node.typeHint
        ? `${node.variableName}${chainStr}: ${this.renderTypeSource(node.typeHint)}${bangSuffix}`
        : `${node.variableName}${chainStr}`;
    // `secret KEY = env("API_KEY")`: the parser gave it `const` and the type
    // `string | null`, and neither is written in the source.
    if (node.secret) {
      const call = this.processNode(node.value).trim();
      return (
        this.formatDocComment(node) + tags + this.indentStr(`secret ${node.variableName} = ${call}`)
      );
    }
    const exportPrefix = node.exported ? "export " : "";
    const optimizePrefix = node.optimize ? "optimize " : "";
    const staticPrefix = node.static ? "static " : "";
    const declPrefix = node.declKind ? `${node.declKind} ` : "";
    let valueCode = "";
    if (node.value.type === "binOpExpression") {
      valueCode = this.processBinOpExpression(node.value, true).trim();
    } else if ((node.value as AgencyNode).type === "ifElse") {
      // An `ifElse` in value position is an `if ... then ... else` expression
      // (a statement `if` is never an assignment value), so print the
      // single-line `then` form rather than a braced block.
      valueCode = this.formatIfExpression(node.value as AgencyNode as IfElse);
    } else {
      valueCode = this.processNode(node.value).trim();
    }
    return (
      this.formatDocComment(node) +
      tags +
      this.indentStr(
        `${exportPrefix}${optimizePrefix}${staticPrefix}${declPrefix}${lhs} = ${valueCode}`,
      )
    );
  }

  /**
   * Format a pattern AST node back into Agency pattern syntax. Used by the
   * formatter (it sees the un-lowered AST). Handles binding patterns and
   * match patterns; for match patterns, literal sub-nodes are formatted via
   * the existing literal/expression code paths.
   */
  protected formatPattern(pattern: BindingPattern | MatchPattern): string {
    switch (pattern.type) {
      case "objectPattern":
        return this.formatObjectPattern(pattern);
      case "arrayPattern":
        return this.formatArrayPattern(pattern);
      case "restPattern":
        return `...${(pattern as RestPattern).identifier}`;
      case "wildcardPattern":
        return "_";
      case "resultPattern": {
        const rp = pattern as ResultPattern;
        return rp.binding === null ? rp.kind : `${rp.kind}(${rp.binding})`;
      }
      case "effectPattern": {
        const ep = pattern as EffectPattern;
        return ep.binding === null ? ep.effect : `${ep.effect}(${this.formatPattern(ep.binding)})`;
      }
      case "typePattern": {
        // A test-only type pattern (no binder) has THREE spellings, one per
        // context, and this is the general one:
        //
        //   after `is`   -> the bare type; the caller wrote the operator
        //                   (formatIsRhs)
        //   an arm       -> `is Type`, the canonical arm spelling
        //                   (formatArmCaseValue)
        //   nested       -> `_: Type`, here
        //
        // The bare form is only safe where an operator precedes it. Printed
        // bare inside an array or object pattern it re-parses as a BINDER
        // named after the type, which matches anything — a formatter pass
        // would quietly turn a validated rule into an unvalidated one.
        const tp = pattern as TypePattern;
        const typeStr = this.renderTypeSource(tp.typeHint);
        return tp.pattern === null
          ? `_: ${typeStr}`
          : `${this.formatPattern(tp.pattern)}: ${typeStr}`;
      }
      default:
        // variableName / literals — defer to existing rendering
        return this.processNode(pattern as AgencyNode).trim();
    }
  }

  /**
   * The right side of the `is` operator. A test-only type pattern prints as
   * the bare type here, because the operator is already on the page —
   * `x is string`, not `x is _: string`.
   */
  private formatIsRhs(pattern: MatchPattern): string {
    if (pattern.type === "typePattern") {
      const tp = pattern as TypePattern;
      if (tp.pattern === null) {
        return this.renderTypeSource(tp.typeHint);
      }
    }
    return this.formatPattern(pattern);
  }

  /**
   * An arm's left side. Type patterns print differently here than after the
   * `is` operator: the test-only form needs the `is` keyword written out
   * (`is string =>`), and since `is Type` and `_: Type` parse to the same
   * node, `_: Type` intentionally normalizes to `is Type`.
   */
  private formatArmCaseValue(caseValue: MatchPattern): string {
    if (caseValue.type === "typePattern") {
      const tp = caseValue as TypePattern;
      return tp.pattern === null
        ? `is ${this.renderTypeSource(tp.typeHint)}`
        : this.formatPattern(tp);
    }
    return this.processNode(caseValue as AgencyNode).trim();
  }

  private formatObjectPattern(node: ObjectPattern): string {
    const parts = node.properties.map((p) => {
      if (p.type === "objectPatternShorthand") {
        return (p as ObjectPatternShorthand).name;
      }
      if (p.type === "restPattern") {
        return `...${p.identifier}`;
      }
      const prop = p as ObjectPatternProperty;
      // If the value is just `variableName` matching the key, emit shorthand.
      if (prop.value.type === "variableName" && prop.value.value === prop.key) {
        return prop.key;
      }
      // A binder value is a RENAME, and renames are spelled with `as`. Printed
      // with a colon it would come back as a type test against a type named
      // after the binder.
      if (prop.value.type === "variableName") {
        return `${prop.key} as ${prop.value.value}`;
      }
      // A property value follows the is-RHS rule: the `key:` is already the
      // separator, so a test-only type prints bare — `{ name: string }`, not
      // `{ name: _: string }`.
      return `${prop.key}: ${this.formatIsRhs(prop.value)}`;
    });
    return (
      this.renderListIfTrivia(parts, node.propertyTrivia, "{", "}") ?? `{ ${parts.join(", ")} }`
    );
  }

  private formatArrayPattern(node: ArrayPattern): string {
    const parts = node.elements.map((el) => this.formatPattern(el));
    return this.renderListIfTrivia(parts, node.elementTrivia, "[", "]") ?? `[${parts.join(", ")}]`;
  }

  protected generateLiteral(literal: Literal): string {
    switch (literal.type) {
      case "number":
        return literal.value;
      case "unitLiteral":
        return formatUnitLiteral(literal);
      case "string":
        return this.generateStringLiteral(literal);
      case "variableName":
        return literal.value;
      case "multiLineString":
        return this.generateMultiLineStringLiteral(literal);
      case "boolean":
        return literal.value ? "true" : "false";
      case "null":
        return "null";
      default:
        return "";
    }
  }

  private generateStringLiteral(node: StringLiteral): string {
    const delim = node.delimiter ?? '"';
    let result = delim;
    for (const segment of node.segments) {
      if (segment.type === "text") {
        result += escapeStringText(segment.value, delim);
      } else if (segment.type === "interpolation") {
        // processNode (not expressionToString) so nested function calls with
        // block arguments and quoted string literals round-trip correctly.
        result += `\${${this.processNode(segment.expression).trim()}}`;
      }
    }
    result += delim;
    return result;
  }

  /**
   * Render a docstring body for re-emission under the formatter's
   * current indent level. Strips the common leading indentation
   * ("dedent") rather than every line's leading whitespace, so inner
   * structure — ```code fences```, indented bullet sub-items, sample
   * snippets — survives a round-trip. The caller wraps the returned
   * lines in `"""` ... `"""` and re-indents.
   */
  private formatDocStringLines(content: string): string[] {
    // Drop leading/trailing blank lines but PRESERVE indentation on
    // the lines themselves — `.trim()` would strip the first line's
    // leading spaces and skew the min-indent measurement below.
    const stripped = content.replace(/^\n+|\s+$/g, "");
    const rawLines = stripped.split("\n");
    const minIndent = rawLines
      .filter((l) => l.trim() !== "")
      .reduce((min, l) => {
        const leading = l.match(/^[ \t]*/)?.[0].length ?? 0;
        return leading < min ? leading : min;
      }, Infinity);
    const stripBy = minIndent === Infinity ? 0 : minIndent;
    return rawLines.map((l) => (l.trim() === "" ? "" : l.slice(stripBy)));
  }

  private generateMultiLineStringLiteral(node: MultiLineStringLiteral): string {
    let result = '"""';
    for (const segment of node.segments) {
      if (segment.type === "text") {
        result += escapeMultiLineText(segment.value);
      } else if (segment.type === "interpolation") {
        result += `\${${this.processNode(segment.expression).trim()}}`;
      }
    }
    result += '"""';
    return result;
    /* .split("\n")
      .map((line) => this.indentStr(line.trim()))
      .join("\n"); */
  }

  // Function methods

  // Delegates to `effectSetToSource` (the single source of truth); kept for
  // subclass call sites.
  protected effectSetTypeToString(type: VariableType): string {
    return effectSetToSource(type, this.typeAliases);
  }

  // Render a ` raises ...` clause for a def/node signature, or "" when absent.
  protected formatRaisesClause(raises: VariableType | undefined): string {
    if (!raises) return "";
    return ` raises ${this.effectSetTypeToString(raises)}`;
  }

  /** Build the signature line(s) for a `def`/`node` — the given `prefix`,
   *  wrapped params, return type, and `raises` clause — with `opener`
   *  appended (`" {"` for a full definition, `""` for a signature-only
   *  render). The params wrap onto their own lines via `wrapList` when they
   *  don't fit. */
  private buildSignature(
    prefix: string,
    node: FunctionDefinition | GraphNodeDefinition,
    opener: string,
    policy: TypeRenderPolicy,
  ): string {
    const returnTypeBang = node.returnTypeValidated ? "!" : "";
    const returnTypeStr = node.returnType
      ? ": " + this.renderType(node.returnType, policy) + returnTypeBang
      : "";
    const raisesStr = this.formatRaisesClause(node.raises);
    return this.renderParenList(
      () => this.renderParams(node.parameters, policy),
      policy === "source" ? node.parameterTrivia : undefined,
      prefix,
      `${returnTypeStr}${raisesStr}${opener}`,
    );
  }

  /** The signature of a `def`/`node`/`type` with no export keyword, no
   *  markers, no docs, and no body — used by `agency doc` and by
   *  `std::agency`'s `describe`. For defs/nodes this is
   *  `name(params): ReturnType raises <...>` (params wrap the way the
   *  formatter wraps source); for type aliases it is the declaration line
   *  `type Name<...> = ...`, produced here rather than by printing the
   *  node and stripping keywords, so all three kinds share one canonical
   *  signature path. */
  signatureOf(node: FunctionDefinition | GraphNodeDefinition | TypeAlias): string {
    if (node.type === "typeAlias") {
      // Mirror processTypeAlias' registration so alias-typed members
      // referenced later print consistently.
      this.typeAliases[node.aliasName] = node.aliasedType;
      if (node.isEffectSet) {
        return `effectSet ${node.aliasName} = ${this.effectSetTypeToString(node.aliasedType)}`;
      }
      const typeParamsStr = this.formatTypeParams(node.typeParams, "display");
      const valueParamsStr = this.formatValueParams(node.valueParams, "display");
      return this.composeTypeAliasAssignment(
        `type ${node.aliasName}${typeParamsStr}${valueParamsStr}`,
        this.aliasedTypeToString(node.aliasedType, "display"),
      );
    }
    const name = declaredName(node.type === "function" ? node.functionName : node.nodeName);
    return this.buildSignature(name, node, "", "display");
  }

  /** The declared return type of a `def`/`node`, printed the way
   *  `signatureOf` prints it, or null when none is declared. */
  returnTypeOf(node: FunctionDefinition | GraphNodeDefinition): string | null {
    return node.returnType ? this.renderType(node.returnType, "display") : null;
  }

  /** A parameter's declared type, printed the way `signatureOf` prints
   *  it, or null when none is declared. */
  paramTypeOf(param: FunctionParameter): string | null {
    return param.typeHint ? this.renderType(param.typeHint, "display") : null;
  }

  /** A parameter's default as Agency source, such as `0` or `null`, or
   *  null when it has none. */
  paramDefaultOf(param: FunctionParameter): string | null {
    return param.defaultValue ? this.processNode(param.defaultValue).trim() : null;
  }

  /** Render the annotations that precede a type alias declaration. */
  declarationAnnotationPrefixOf(node: TypeAlias): string {
    return this.formatDocComment(node) + this.formatAttachedTags(node);
  }

  protected processFunctionDefinition(node: FunctionDefinition): string {
    const tags = this.formatAttachedTags(node);
    const { body } = node;

    const prefixes: string[] = [];
    if (node.exported) {
      prefixes.push("export");
    }
    prefixes.push(...markerKeywordsOf(node.markers), "def");
    const prefix = `${prefixes.join(" ")} ${declaredName(node.functionName)}`;
    if (node.noBody) {
      const declaration = this.indentStr(this.buildSignature(prefix, node, "", "source"));
      return this.formatDocComment(node) + tags + declaration;
    }
    const signature = this.buildSignature(prefix, node, " {", "source");

    let result = this.indentStr(`${signature}\n`);

    this.increaseIndent();

    if (node.docString) {
      let content = "";
      for (const seg of node.docString.segments) {
        if (seg.type === "text") {
          content += escapeMultiLineText(seg.value);
        } else {
          content += `\${${this.processNode(seg.expression).trim()}}`;
        }
      }
      const docLines = [`"""`, ...this.formatDocStringLines(content), `"""`];
      const docStr = docLines.map((line) => this.indentStr(line)).join("\n");
      result += `${docStr}\n`;
    }

    const bodyStr = this.renderBody(body);
    if (bodyStr.trim() !== "") {
      result += bodyStr;
    }

    this.decreaseIndent();

    result += this.indentStr(`}`);

    return this.formatDocComment(node) + tags + result;
  }

  protected processFunctionCall(node: FunctionCall): string {
    const tags = this.formatAttachedTags(node);
    const expr = this.generateFunctionCallExpression(node, "topLevelStatement");
    return tags + this.indentStr(`${expr}`);
  }

  // Render each argument to a string array
  protected renderArgs(args: FunctionCall["arguments"], block?: BlockArgument): string[] {
    const rendered = args.map((arg) => {
      if (arg.type === "namedArgument") {
        return `${arg.name}: ${this.processNode(arg.value).trim()}`;
      }
      if (arg.type === "splat") {
        return `...${this.processNode(arg.value).trim()}`;
      }
      return this.processNode(arg).trim();
    });
    if (block?.inline) {
      const returnStmt = block.body[0] as ReturnStatement;
      const exprStr = this.processNode(returnStmt.value!).trim();
      let params = "";
      if (block.params.length === 1) {
        params = block.params[0].name;
      } else if (block.params.length > 1) {
        params = `(${block.params.map((p) => p.name).join(", ")})`;
      }
      rendered.push(`\\${params} -> ${exprStr}`);
    }
    return rendered;
  }

  /** A list of already-rendered items laid out across lines with its
   *  comments, or `undefined` when there are none. Callers keep their own
   *  inline or wrapping behavior for the no-comment case, so trivia-free
   *  output is untouched; a comment cannot share a line with what follows
   *  it, so its presence forces the multiline form. */
  protected renderListIfTrivia(
    rendered: string[],
    trivia: ListTrivia[] | undefined,
    open: string,
    close: string,
  ): string | undefined {
    if (!trivia?.length) {
      return undefined;
    }
    return this.renderListWithTrivia({
      items: rendered,
      trivia,
      open,
      close,
      renderItem: (code) => ({ code }),
      separator: (index, count) => (index === count - 1 ? "" : ","),
    });
  }

  /** The one way a parenthesized `( ... )` list is printed. Without trivia
   *  it keeps `wrapList`'s compact/wrapping behavior exactly; with trivia it
   *  goes multiline. `rendered` must already be in canonical print order —
   *  for a call that means `renderArgs` has appended any inline block last,
   *  matching how `extractInlineBlock` remapped the anchors. */
  protected renderParenList(
    renderItems: () => string[],
    trivia: ListTrivia[] | undefined,
    prefix: string,
    suffix: string,
  ): string {
    if (!trivia?.length) {
      return this.wrapList(renderItems, prefix, "(", ")", suffix);
    }
    const body = this.renderListIfTrivia(renderItems(), trivia, "(", ")");
    return `${prefix}${body}${suffix}`;
  }

  /** A parenthesized argument list that normally stays on one line
   *  (access chains, `interrupt`, `guard`). Trivia forces the multiline
   *  form, since a `//` comment cannot share a line with what follows it. */
  protected renderArgList(
    args: FunctionCall["arguments"],
    block?: BlockArgument,
    trivia?: ListTrivia[],
  ): string {
    const rendered = this.renderArgs(args, block);
    if (trivia?.length) {
      return this.renderParenList(() => rendered, trivia, "", "");
    }
    return `(${rendered.join(", ")})`;
  }

  protected generateFunctionCallExpression(
    node: FunctionCall,
    context: "valueAccess" | "functionArg" | "topLevelStatement",
  ): string {
    let asyncPrefix = "";
    if (node.async === true) {
      asyncPrefix = "async ";
    } else if (node.async === false) {
      asyncPrefix = "await ";
    }

    const block = node.block;
    const inlineBlock = block?.inline ? block : undefined;
    let result = this.renderParenList(
      () => this.renderArgs(node.arguments, inlineBlock),
      node.argumentTrivia,
      `${asyncPrefix}${declaredName(node.functionName)}`,
      "",
    );

    if (block && !block.inline) {
      let asClause = "as ";
      if (block.params.length < 1) {
        asClause = "";
      } else if (block.params.length === 1) {
        asClause = `as ${block.params[0].name} `;
      } else if (block.params.length > 1) {
        asClause = `as (${block.params.map((p) => p.name).join(", ")}) `;
      }

      this.increaseIndent();
      const bodyStr = this.renderBody(block.body);
      this.decreaseIndent();

      result += ` ${asClause}{\n${bodyStr}${this.indentStr("}")}`;
    }

    return result;
  }

  // Data structures

  protected processAgencyArray(node: AgencyArray): string {
    // With no interleaved comments, keep the compact `wrapList` formatting
    // (which may render on a single line). Trivia forces the multi-line form
    // so each comment gets its own line.
    if (!node.trivia?.length) {
      // Built inside the callback, not before it: `wrapList` may increase the
      // indent and ask again, and an item that spans lines has to be built at
      // the depth it will print at.
      return this.wrapList(
        () => node.items.map((item) => this.renderArrayItem(item)),
        "",
        "[",
        "]",
      );
    }

    return this.renderListWithTrivia({
      items: node.items,
      trivia: node.trivia,
      open: "[",
      close: "]",
      renderItem: (item) => ({ code: this.renderArrayItem(item) }),
      separator: (index, count) => (index === count - 1 ? "" : ","),
    });
  }

  private renderArrayItem(item: AgencyArray["items"][number]): string {
    if (item.type === "splat") {
      return `...${this.processNode(item.value).trim()}`;
    }
    return this.processNode(item).trim();
  }

  protected processAgencyObject(node: AgencyObject): string {
    if (node.entries.length === 0 && !node.trivia?.length) {
      return `{}`;
    }
    return this.renderListWithTrivia({
      items: node.entries,
      trivia: node.trivia,
      open: "{",
      close: "}",
      renderItem: (entry) => ({ code: this.renderObjectEntry(entry) }),
      separator: (index, count) => (index === count - 1 ? "" : ","),
    });
  }

  private renderObjectEntry(entry: AgencyObject["entries"][number]): string {
    if ("type" in entry && entry.type === "splat") {
      return `...${this.processNode(entry.value).trim()}`;
    }
    const kv = entry as AgencyObjectKV;
    const valueCode = this.processNode(kv.value).trim();
    return kv.computedKey
      ? `[${this.processNode(kv.computedKey).trim()}]: ${valueCode}`
      : `${this.addQuotesToKey(kv.key)}: ${valueCode}`;
  }

  /** A key is written bare only when it is an identifier. Anything else,
   *  such as `$ref` or `b-c`, keeps its quotes, or it would not parse back. */
  private addQuotesToKey(key: string): string {
    if (LEGAL_IDENTIFIER.test(key)) {
      return key;
    }
    return `"${key}"`;
  }

  // Access expressions

  protected processValueAccess(node: ValueAccess): string {
    let code = this.processNode(node.base).trim();
    // A compound base only exists because the source parenthesized it
    // (`(a ?? b).toUpperCase()` parses via parenAccess). Printing it bare
    // re-associates the chain onto the base — semantic corruption (the
    // edgar `??` case) or unparseable output (`(new Foo()).bump()`
    // prints as `new Foo().bump()`, which newExpressionParser cannot
    // re-parse). This is an ALLOWLIST of self-delimiting primaries that
    // are safe bare, so a future looser-binding expression kind fails
    // CLOSED (a redundant pair of parens) instead of open (corrupted
    // output) — review finding on the original deny-list version.
    const SAFE_BARE_BASES = [
      "variableName",
      "functionCall",
      "valueAccess",
      "number",
      "string",
      "multiLineString",
      "boolean",
      "regex",
      "unitLiteral",
      "agencyArray",
      "agencyObject",
      "schemaExpression",
      "hole",
    ];
    // `try f()?` is the one compound base that prints bare: the parser
    // reads a `?` after a try operand as applying to the try. With an
    // `async` or `await` prefix on the access the parentheses stay, because
    // `await try f()?` would put the prefix on the operand instead.
    const tryThenUnwrap =
      node.base.type === "tryExpression" &&
      node.chain[0]?.kind === "unwrap" &&
      node.async === undefined;
    if (!SAFE_BARE_BASES.includes(node.base.type) && !tryThenUnwrap) {
      code = `(${code})`;
    }
    for (const element of node.chain) {
      code += this.processAccessChainElement(element);
    }
    return this.indentStr(this.asyncAwaitPrefix(code, node.async));
  }

  /** Print `[| ... |]`. An expr-kind body that fits one line prints
   *  inline; everything else prints multi-line with the body one indent
   *  level deeper and `|]` aligned with the statement. The body text is
   *  the SHARED canonical print (printCodeLiteralBody), so what fmt
   *  shows and what codegen embeds are the same text — and yes, fmt
   *  REFORMATS bodies deliberately: a literal body is held to the same
   *  standard a template file is. */
  protected processCodeLiteral(node: CodeLiteral): string {
    const body = printCodeLiteralBody(node);
    if (node.kind === "expr" && !body.includes("\n")) {
      return this.indentStr(`[| ${body} |]`);
    }
    this.increaseIndent();
    const indented = body
      .split("\n")
      .map((line) => (line === "" ? "" : this.indentStr(line)))
      .join("\n");
    this.decreaseIndent();
    return `${this.indentStr("[|")}\n${indented}\n${this.indentStr("|]")}`;
  }

  protected asyncAwaitPrefix(code: string, async?: boolean): string {
    if (async === true) {
      return `async ${code}`;
    } else if (async === false) {
      return `await ${code}`;
    }
    return code;
  }

  // Control flow

  protected processMatchBlock(node: MatchBlock): string {
    const exprCode = this.processNode(node.expression).trim();
    let result = this.indentStr(`match(${exprCode}) {\n`);

    this.increaseIndent();

    for (const caseNode of node.cases) {
      if (caseNode.type === "comment") {
        result += this.processComment(caseNode) + "\n";
        continue;
      }

      if (caseNode.type === "newLine") {
        result += this.processNewLine(caseNode);
        continue;
      }

      const pattern =
        caseNode.caseValue === "_" ? "_" : this.formatArmCaseValue(caseNode.caseValue);

      const guardCode = caseNode.guard ? ` if (${this.processNode(caseNode.guard).trim()})` : "";

      const arm = this.armPrintsInline(caseNode)
        ? this.renderInlineMatchArm(caseNode, pattern, guardCode)
        : this.renderBlockMatchArm(caseNode, pattern, guardCode);
      result += this.appendTrailingComment(arm, caseNode.trailingComment) + "\n";
    }

    this.decreaseIndent();

    result += this.indentStr(`}`);

    return result;
  }

  /** One arm, without its final newline — a complete construct an
   *  attached comment can follow. */
  private renderInlineMatchArm(
    caseNode: MatchBlockCase,
    pattern: string,
    guardCode: string,
  ): string {
    const stmt = caseNode.body[0];
    // The `|>` lines of a long chain go one level past the arm, so they do
    // not read as arms of their own.
    let stmtCode =
      stmt.type === "binOpExpression"
        ? this.processBinOpExpression(stmt, true, 1)
        : this.processNode(stmt).trim();
    // `=> { ... }` is always parsed as a block, never an object literal
    // (JS-arrow rule — see matchArmBlockParser). An inline arm whose
    // sole statement is an object literal must therefore stay
    // parenthesized so it round-trips as an expression, not a block.
    if (stmt.type === "agencyObject") {
      stmtCode = `(${stmtCode})`;
    }
    return this.indentStr(`${pattern}${guardCode} => ${stmtCode}`);
  }

  private renderBlockMatchArm(
    caseNode: MatchBlockCase,
    pattern: string,
    guardCode: string,
  ): string {
    let result = this.indentStr(`${pattern}${guardCode} => {\n`);
    this.increaseIndent();
    result += this.renderBody(caseNode.body);
    this.decreaseIndent();
    result += this.indentStr("}");
    return result;
  }

  /** Whether a one-statement arm body may print inline (`=> stmt`)
   *  rather than as a `{ ... }` block.
   *
   *  The author's form wins: an arm written as a block prints as a block
   *  (`blockBody`, set by the parser), an arm written inline prints
   *  inline. The shape tests below only decide for cases with NO
   *  recorded form — ASTs built programmatically — where inline is only
   *  safe for the shapes the single-statement arm grammar accepts;
   *  anything else must take block form or the printed arm will not
   *  re-parse (#708). */
  protected armPrintsInline(caseNode: { body: AgencyNode[]; blockBody?: true }): boolean {
    if (caseNode.body.length !== 1) {
      return false;
    }
    if (caseNode.blockBody === true) {
      return false;
    }
    const stmt = caseNode.body[0];
    if (INLINE_ARM_STATEMENT_TYPES.includes(stmt.type)) {
      return true;
    }
    return isExpressionNode(stmt);
  }

  protected processForLoop(node: ForLoop): string {
    const iterableCode = this.processNode(node.iterable).trim();
    const itemVarStr =
      typeof node.itemVar === "string" ? node.itemVar : this.formatPattern(node.itemVar);
    const vars = node.indexVar ? `${itemVarStr}, ${node.indexVar}` : itemVarStr;
    let result = this.indentStr(`for (${vars} in ${iterableCode}) {\n`);

    this.increaseIndent();
    result += this.renderBody(node.body);
    this.decreaseIndent();

    result += this.indentStr(`}`);

    return result;
  }

  protected processWhileLoop(node: WhileLoop): string {
    const conditionCode = this.processNode(node.condition).trim();
    let result = this.indentStr(`while (${conditionCode}) {\n`);

    this.increaseIndent();
    result += this.renderBody(node.body);
    this.decreaseIndent();

    result += this.indentStr(`}`);

    return result;
  }

  protected processIfElse(node: IfElse): string {
    const conditionCode = this.processNode(node.condition).trim();
    const lines = [];
    lines.push(this.indentStr(`if (${conditionCode}) {\n`));

    this.increaseIndent();
    lines.push(this.renderBody(node.thenBody));
    this.decreaseIndent();

    if (node.elseBody && node.elseBody.length > 0) {
      if (node.elseBody.length === 1 && node.elseBody[0].type === "ifElse") {
        const elseIfCode = this.processIfElse(node.elseBody[0] as IfElse);
        lines.push(this.indentStr(`} else ${elseIfCode.trimStart()}`));
        return lines.join("");
      } else {
        lines.push(this.indentStr(`} else {\n`));
        this.increaseIndent();
        lines.push(this.renderBody(node.elseBody));
        this.decreaseIndent();
      }
    }

    lines.push(this.indentStr(`}`));
    return lines.join("");
  }

  protected processReturnStatement(node: ReturnStatement): string {
    if (!node.value) return this.indentStr("return");
    const valueCode =
      (node.value as AgencyNode).type === "ifElse"
        ? this.formatIfExpression(node.value as AgencyNode as IfElse)
        : this.processNode(node.value).trim();
    return this.indentStr(`return ${valueCode}`);
  }

  /** Print an `if ... then ... else` expression (an `ifElse` in value position)
   *  as its single-line surface form so it round-trips through the parser. */
  protected formatIfExpression(node: IfElse): string {
    const cond = this.processNode(node.condition).trim();
    const thenCode = this.processNode(node.thenBody[0]).trim();
    const elseCode = this.processNode((node.elseBody ?? [])[0]).trim();
    return `if ${cond} then ${thenCode} else ${elseCode}`;
  }

  protected processGotoStatement(node: GotoStatement): string {
    const callCode = this.processNode(node.nodeCall).trim();
    return this.indentStr(`goto ${callCode}`);
  }

  protected processDebuggerStatement(node: DebuggerStatement): string {
    return this.indentStr(node.label ? `debugger(${JSON.stringify(node.label)})` : "debugger()");
  }

  // Utility methods

  /** The sole owner of line-comment source text. Do not rebuild
   *  `//${content}` anywhere else. */
  protected commentText(comment: LineComment): string {
    return `//${comment.content}`;
  }

  protected processComment(node: AgencyComment): string {
    return this.indentStr(this.commentText(node));
  }

  /** Place an attached comment after already-rendered code. Empty code has
   *  no construct to attach to, so the comment is left to its owner. */
  protected appendTrailingComment(code: string, comment: LineComment | undefined): string {
    if (!comment || code === "") {
      return code;
    }
    return `${code} ${this.commentText(comment)}`;
  }

  protected processMultiLineComment(node: AgencyMultiLineComment): string {
    if (node.isDoc) {
      if (node.isModuleDoc) {
        return this.indentStr(`/** @module${node.content}*/`);
      }
      return this.indentStr(`/**${node.content}*/`);
    }
    return this.indentStr(`/*${node.content}*/`);
  }

  protected formatDocComment(node: { docComment?: AgencyMultiLineComment }): string {
    if (!node.docComment) return "";
    return this.processMultiLineComment(node.docComment) + "\n";
  }

  protected processImportStatement(node: ImportStatement): string {
    const modulePath = node.modulePath.startsWith("std::")
      ? node.modulePath.replace(/\.agency$/, "")
      : node.modulePath;
    const suffix = ` from "${modulePath}"`;
    // Test-only imports must round-trip: dropping `test` here would silently
    // turn a working test import into a "not exported" compile error.
    const importKeyword = node.testOnly ? "import test " : "import ";

    // For single named import, use wrapList
    if (node.importedNames.length === 1 && node.importedNames[0].type === "namedImport") {
      const namedImport = node.importedNames[0];
      const names = this.renderImportNames(namedImport);
      const withTrivia = this.renderListIfTrivia(names, namedImport.nameTrivia, "{", "}");
      if (withTrivia !== undefined) {
        return this.indentStr(`${importKeyword}${withTrivia}${suffix}`);
      }
      return this.indentStr(
        this.wrapList(() => this.renderImportNames(namedImport), importKeyword, "{ ", " }", suffix),
      );
    }

    // Default/namespace/mixed imports — always inline
    const importedNames = node.importedNames.map((name) => this.processImportNameType(name));
    return this.indentStr(`${importKeyword}${importedNames.join(", ")}${suffix}`);
  }

  /** The names inside an import's `{ ... }`, with their aliases and
   *  retry-safety markers. Shared by the sole-named and mixed paths. */
  private renderImportNames(namedImport: NamedImport): string[] {
    return namedImport.importedNames.map((entry) => {
      const name = declaredName(entry);
      const alias = namedImport.aliases[name];
      const base = alias ? `${name} as ${alias}` : name;
      return this.prefixMarkedName(
        name,
        base,
        namedImport.destructiveNames,
        namedImport.idempotentNames,
      );
    });
  }

  protected processImportNameType(node: ImportNameType): string {
    switch (node.type) {
      case "namedImport": {
        const names = this.renderImportNames(node);
        // A mixed import (`import tools, { a } from ...`) reaches this path
        // too, so it has to honor trivia the same way a sole named import
        // does — otherwise the comment is dropped on the first format.
        return (
          this.renderListIfTrivia(names, node.nameTrivia, "{", "}") ?? `{ ${names.join(", ")} }`
        );
      }
      case "namespaceImport":
        return `* as ${node.importedNames}`;
      case "defaultImport":
        return `${node.importedNames}`;
    }
  }

  /** Render an imported/re-exported name with its `destructive` or
   *  `idempotent` prefix. A name carries at most one marker. */
  private prefixMarkedName(
    name: string,
    base: string,
    destructiveNames?: string[],
    idempotentNames?: string[],
  ): string {
    if (destructiveNames?.includes(name)) {
      return `destructive ${base}`;
    }
    if (idempotentNames?.includes(name)) {
      return `idempotent ${base}`;
    }
    return base;
  }

  protected processImportNodeStatement(node: ImportNodeStatement): string {
    const suffix = ` from "${node.agencyFile}"`;
    const withTrivia = this.renderListIfTrivia(node.importedNodes, node.nodeTrivia, "{", "}");
    if (withTrivia !== undefined) {
      return `import node ${withTrivia}${suffix}`;
    }
    return `import node { ${node.importedNodes.join(", ")} }${suffix}`;
  }

  protected processExportFromStatement(node: ExportFromStatement): string {
    if (node.body.kind === "starExport") {
      return this.indentStr(`export * from "${node.modulePath}"`);
    }
    const body = node.body;
    const items = body.names.map((name) => {
      const alias = body.aliases[name];
      const base = alias ? `${name} as ${alias}` : name;
      return this.prefixMarkedName(name, base, body.destructiveNames, body.idempotentNames);
    });
    const suffix = ` from "${node.modulePath}"`;
    const withTrivia = this.renderListIfTrivia(items, body.nameTrivia, "{", "}");
    if (withTrivia !== undefined) {
      return this.indentStr(`export ${withTrivia}${suffix}`);
    }
    return this.indentStr(`export { ${items.join(", ")} }${suffix}`);
  }

  private sortAndRenderImports(): string {
    type ImportEntry = { modulePath: string; render: () => string };

    const renderWithAttached = (
      node: ImportStatement | ImportNodeStatement,
      body: string,
    ): string => {
      // Sorting renders imports directly, bypassing processNode, so the
      // attached comment has to be placed here too.
      const rendered = this.appendTrailingComment(body, node.trailingComment);
      const attached = this.importAttachedComments.get(node) ?? [];
      if (attached.length === 0) {
        return rendered;
      }
      const commentLines = attached.map((c) => this.processNode(c));
      return [...commentLines, rendered].join("\n");
    };

    const stdlib: ImportEntry[] = [];
    const packages: ImportEntry[] = [];
    const relative: ImportEntry[] = [];

    for (const node of this.importNodes) {
      const entry: ImportEntry = {
        modulePath: node.modulePath,
        render: () => renderWithAttached(node, this.processImportStatement(node)),
      };
      if (node.modulePath.startsWith("std::")) {
        stdlib.push(entry);
      } else if (node.modulePath.startsWith("pkg::")) {
        packages.push(entry);
      } else {
        relative.push(entry);
      }
    }

    for (const node of this.importedNodes) {
      relative.push({
        modulePath: node.agencyFile,
        render: () => renderWithAttached(node, this.processImportNodeStatement(node)),
      });
    }

    const sort = (arr: ImportEntry[]) =>
      arr.sort((a, b) => a.modulePath.localeCompare(b.modulePath));
    sort(stdlib);
    sort(packages);
    sort(relative);

    const groups = [stdlib, packages, relative]
      .filter((g) => g.length > 0)
      .map((g) => g.map((e) => e.render()).join("\n"));
    return groups.join("\n\n");
  }

  protected processGraphNode(node: GraphNodeDefinition): string {
    const tags = this.formatAttachedTags(node);
    const { body } = node;
    const modifiers = `${node.exported ? "export " : ""}${node.public ? "public " : ""}`;
    const prefix = `${modifiers}node ${declaredName(node.nodeName)}`;
    const signature = this.buildSignature(prefix, node, " {", "source");

    let result = this.indentStr(`${signature}\n`);

    this.increaseIndent();

    if (node.docString) {
      let content = "";
      for (const seg of node.docString.segments) {
        if (seg.type === "text") {
          content += escapeMultiLineText(seg.value);
        } else {
          content += `\${${this.processNode(seg.expression).trim()}}`;
        }
      }
      const docLines = [`"""`, ...this.formatDocStringLines(content), `"""`];
      const docStr = docLines.map((line) => this.indentStr(line)).join("\n");
      result += `${docStr}\n`;
    }

    result += this.renderBody(body);

    this.decreaseIndent();

    result += this.indentStr(`}`);
    return this.formatDocComment(node) + tags + result;
  }

  protected processNewExpression(node: NewExpression): string {
    const args = node.arguments.map((a) => this.processNode(a)).join(", ");
    return `new ${node.className}(${args})`;
  }

  protected processTool(node: FunctionDefinition): string {
    return "";
  }

  protected processNewLine(_node: NewLine): string {
    return "";
  }

  protected renderBody(body: AgencyNode[]): string {
    const lines: string[] = [];
    for (const stmt of body) {
      const line = this.processNode(stmt);
      if (line !== "" || stmt.type === "newLine") {
        lines.push(line);
      }
    }
    return lines.join("\n").trimEnd() + "\n";
  }

  protected processMessageThread(node: MessageThread): string {
    this.increaseIndent();
    const bodyCodeStr = this.renderBody(node.body);
    this.decreaseIndent();
    const threadType = node.threadType;
    const params = [];
    /*     label?: Expression | null;
    summarize?: Expression | null;
    continueExpr?: Expression | null;
    sessionExpr?: Expression | null;
    hidden?: Expression | null;
*/

    const paramConfig = {
      label: node.label,
      summarize: node.summarize,
      continue: node.continueExpr,
      session: node.sessionExpr,
      hidden: node.hidden,
    };

    for (const [key, value] of Object.entries(paramConfig)) {
      if (value) {
        params.push(`${key}: ${this.processNode(value).trim()}`);
      }
    }

    // `params` is built in THREAD_ARGUMENT_ORDER, the same canonical order
    // the parser remapped the trivia anchors into.
    const withTrivia = this.renderListIfTrivia(params, node.argumentTrivia, "(", ")");
    const paramsStr = withTrivia ?? (params.length > 0 ? `(${params.join(", ")})` : "");

    return this.indentStr(`${threadType}${paramsStr} {\n${bodyCodeStr}${this.indentStr("}")}`);
  }

  protected processParallelBlock(node: ParallelBlock): string {
    this.increaseIndent();
    const bodyCodeStr = this.renderBody(node.body);
    this.decreaseIndent();
    const sharedArgs = node.shared ? [`shared: ${this.processNode(node.shared).trim()}`] : [];
    const sharedSuffix =
      this.renderListIfTrivia(sharedArgs, node.argumentTrivia, "(", ")") ??
      (node.shared ? `(${sharedArgs[0]})` : "");
    return this.indentStr(`parallel${sharedSuffix} {\n${bodyCodeStr}${this.indentStr("}")}`);
  }

  protected processSeqBlock(node: SeqBlock): string {
    this.increaseIndent();
    const bodyCodeStr = this.renderBody(node.body);
    this.decreaseIndent();
    const kw = node.destructive ? "destructive" : "seq";
    return this.indentStr(`${kw} {\n${bodyCodeStr}${this.indentStr("}")}`);
  }

  protected processHandleBlock(node: HandleBlock): string {
    const { body, handlers } = writtenHandleBlock(node);
    this.increaseIndent();
    const bodyCodeStr = this.renderBody(body);
    this.decreaseIndent();

    const rendered = handlers.map((handler) => this.renderHandler(handler));
    const handlerStr = rendered.length > 1 ? `(${rendered.join(", ")})` : rendered[0];
    return this.indentStr(`handle {\n${bodyCodeStr}${this.indentStr("}")} with ${handlerStr}`);
  }

  private renderHandler(handler: HandleBlock["handler"]): string {
    if (handler.kind === "functionRef") {
      return handler.functionName;
    }
    const handlerBang = handler.param.validated ? "!" : "";
    const paramStr = handler.param.typeHint
      ? `${handler.param.name}: ${this.renderTypeSource(handler.param.typeHint)}${handlerBang}`
      : handler.param.name;
    this.increaseIndent();
    const handlerBodyStr = this.renderBody(handler.body);
    this.decreaseIndent();
    return `(${paramStr}) {\n${handlerBodyStr}${this.indentStr("}")}`;
  }

  /** Canonical form: no parens, and the binder prints through the same
   *  param renderer blocks use. A stray `as` with no binder (the shared
   *  grammar's no-param form) canonicalizes away — printing IS the
   *  migration, like guard's legacy `as`. */
  protected processFinalizeBlock(node: FinalizeBlock): string {
    this.increaseIndent();
    const bodyCodeStr = this.renderBody(node.body);
    this.decreaseIndent();
    const rendered = this.renderParams(node.params, "source");
    let asClause = "";
    if (rendered.length === 1) {
      asClause = ` as ${rendered[0]}`;
    } else if (rendered.length > 1) {
      asClause = ` as (${rendered.join(", ")})`;
    }
    return this.indentStr(`finalize${asClause} {\n${bodyCodeStr}${this.indentStr("}")}`);
  }

  /** Canonical form: the head prints through the same argument
   *  renderer function calls use (source order for free), parens
   *  always present, never a legacy `as` — printing old syntax through
   *  the generator IS the `as`-removal migration. */
  protected processGuardBlock(node: GuardBlock): string {
    this.increaseIndent();
    const bodyCodeStr = this.renderBody(node.body);
    this.decreaseIndent();
    const argsStr = this.renderArgList(
      node.arguments as FunctionCall["arguments"],
      undefined,
      node.argumentTrivia,
    );
    return this.indentStr(`guard${argsStr} {\n${bodyCodeStr}${this.indentStr("}")}`);
  }

  protected processComprehension(node: Comprehension): string {
    const prefix = comprehensionPrefixString(node);
    const expr = this.processNode(node.expression).trim();
    const binder =
      typeof node.itemVar === "string" ? node.itemVar : this.processNode(node.itemVar).trim();
    const index = node.indexVar ? `, ${node.indexVar}` : "";
    const iterable = this.processNode(node.iterable).trim();
    const cond = node.condition ? ` if ${this.processNode(node.condition).trim()}` : "";
    return `${prefix}[${expr} for ${binder}${index} in ${iterable}${cond}]`;
  }

  protected processSkill(node: Skill): string {
    return this.indentStr(`skill "${node.filepath}"`);
  }

  /** `pipeIndent` is how many levels past the current one the `|>` lines of a
   *  wrapped chain go. */
  protected processBinOpExpression(
    node: BinOpExpression,
    assigned: boolean = false,
    pipeIndent: number = 0,
  ): string {
    const op = node.operator;

    // Unary prefix operators: !x, -x, typeof x, void x
    if (PREFIX_OPS.includes(op)) {
      const inner = this.processNode(node.right).trim();
      const operand = this.needsParensRight(node.right, op) ? `(${inner})` : inner;
      const symbol = op === "unary-" ? "-" : op;
      const sep = symbol.length === 1 ? "" : " ";
      const result = `${symbol}${sep}${operand}`;
      return assigned ? result : this.indentStr(result);
    }

    // Postfix operators: x++, x--
    if (op === "++" || op === "--") {
      const operand = this.processNode(node.left).trim();
      const result = `${operand}${op}`;
      return assigned ? result : this.indentStr(result);
    }

    const leftStr = this.processNode(node.left).trim();
    const rightStr = this.processNode(node.right).trim();
    const left = this.needsParensLeft(node.left, op) ? `(${leftStr})` : leftStr;
    const right = this.needsParensRight(node.right, op) ? `(${rightStr})` : rightStr;
    const inline = `${left} ${op} ${right}`;

    // For pipe chains, break into multiple lines if the inline version is too long
    if (op === "|>" && inline.length > 80) {
      const segments = this.flattenPipeChain(node, pipeIndent);
      const multiline = segments.join(`\n${this.indent(this.indentLevel + pipeIndent)}|> `);
      return assigned ? multiline : this.indentStr(multiline);
    }

    return assigned ? inline : this.indentStr(inline);
  }

  private flattenPipeChain(node: BinOpExpression, pipeIndent: number): string[] {
    const segments: string[] = [];
    let current: BinOpArgument = node;
    this.indentLevel += pipeIndent;
    while (current.type === "binOpExpression" && current.operator === "|>") {
      segments.unshift(this.processNode(current.right).trim());
      current = current.left;
    }
    this.indentLevel -= pipeIndent;
    segments.unshift(this.processNode(current).trim());
    return segments;
  }

  protected processAccessChainElement(node: AccessChainElement): string {
    switch (node.kind) {
      case "property":
        return `.${node.name}`;
      case "index":
        return `[${this.processNode(node.index).trim()}]`;
      case "slice": {
        const start = node.start ? this.processNode(node.start).trim() : "";
        const end = node.end ? this.processNode(node.end).trim() : "";
        return `[${start}:${end}]`;
      }
      case "methodCall":
        return `.${this.generateFunctionCallExpression(node.functionCall, "valueAccess")}`;
      case "call":
        return this.renderArgList(node.arguments, node.block, node.argumentTrivia);
      case "unwrap":
        return "?";
      default:
        throw new Error(`Unknown access chain element kind: ${(node as any).kind}`);
    }
  }

  /** A tag prints its arguments the way a call prints its own: a decorator
   *  tag's arguments are call arguments (named ones included), and the
   *  reserved tags' static arguments are a subset of that grammar. */
  protected formatTag(tag: Tag): string {
    if (tag.arguments.length === 0) {
      return this.indentStr(tag.parentheses === true ? `@${tag.name}()` : `@${tag.name}`);
    }
    const args = this.renderArgList(tag.arguments, undefined, tag.argumentTrivia);
    return this.indentStr(`@${tag.name}${args}`);
  }

  /** A def's decorator tags, one line each, as the author wrote them. Reads
   *  `decorators` (where the lowering moves them) and any decorator tags
   *  still on `tags`, so an unlowered tree prints the same lines. `agency
   *  doc` puts these above the signature. */
  decoratorLines(fn: FunctionDefinition): string[] {
    const tags = [...(fn.decorators ?? []), ...(fn.tags ?? []).filter(isDecoratorTag)];
    return tags.map((tag) => this.formatTag(tag).trim());
  }

  protected formatAttachedTags(node: { tags?: Tag[] }): string {
    if (!node.tags?.length) return "";
    return node.tags.map((tag: Tag) => this.formatTag(tag)).join("\n") + "\n";
  }

  protected processKeyword(node: Keyword): string {
    return this.indentStr(`${node.value}`);
  }
}

/** The canonical printed body of a code literal, WITHOUT the brackets.
 *  Shared by the formatter (which wraps it in `[| |]`) and codegen
 *  (which embeds it for runtime reconstruction), so what fmt shows and
 *  what the generated program reconstructs are the same text. */
export function printCodeLiteralBody(node: CodeLiteral): string {
  return generateAgency({ type: "agencyProgram", nodes: node.nodes }).trimEnd();
}

export function generateAgency(
  program: AgencyProgram,
  opts: { preserveOrder?: boolean; debug?: boolean } = {},
): string {
  const generator = new AgencyGenerator({
    preserveOrder: opts.preserveOrder,
    debug: opts.debug,
  });
  return (
    generator
      .generate(program)
      .output.trim()
      .replace(/[ \t]+$/gm, "") + "\n"
  );
}

/**
 * Formatter-exact source rendering of a single expression — the same
 * renderer interpolations use, so string quotes and escapes are preserved.
 * NOT `expressionToString` (lib/utils/node.ts), which drops string quotes.
 */
export function generateExpression(expr: AgencyNode): string {
  return new AgencyGenerator({}).processNode(expr).trim();
}
