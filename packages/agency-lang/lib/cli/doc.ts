import { SymbolTable } from "@/symbolTable.js";
import type { CompilationUnit } from "@/compilationUnit.js";
import { declaredName } from "../types/hole.js";
import { AgencyConfig } from "@/config/config.js";
import { AgencyGenerator, generateAgency } from "@/backends/agencyGenerator.js";
import { readFile } from "./commands.js";
import { parseAgency } from "../parser.js";
import { hashFile } from "@/compiler/buildManifest.js";
import { findRecursively } from "@/utils/findRecursively.js";
import { variableTypeToString } from "@/backends/typescriptGenerator/typeToString.js";
import { AgencyMultiLineComment, AgencyProgram, Assignment } from "@/types.js";
import { positionalTagArguments, type Tag } from "@/types/tag.js";
import { TypeAlias, VariableType } from "@/types/typeHints.js";
import { EffectDeclaration } from "@/types/effectDeclaration.js";
import { FunctionDefinition, FunctionParameter } from "@/types/function.js";
import { GraphNodeDefinition } from "@/types/graphNode.js";
import { TypescriptPreprocessor, strandedTags } from "@/preprocessors/typescriptPreprocessor.js";
import { buildCompilationUnit } from "@/compilationUnit.js";
import { typeCheck } from "@/typeChecker/index.js";
import {
  constantBindings,
  docStringWithConstantsWritten,
} from "@/typeChecker/docStringConstants.js";
import type { ValueArgBindings } from "@/typeChecker/valueParamSubstitution.js";
import type { InterruptEffect } from "@/symbolTable.js";
import type { Capability } from "@/host/host.js";
import { heading, codeFence, bold, markdownTable, section } from "@/utils/markdown.js";
import { docStringText } from "@/utils/docStringText.js";
import { paramDocs, stripBoundParams, type ParamDoc } from "@/utils/paramDocs.js";
import { HIDDEN_TAG, isHidden } from "@/utils/hiddenTag.js";
import {
  OwnedPathError,
  acquireDocLock,
  buildDocFreshnessContext,
  buildDocLedgerEntry,
  captureDepSnapshot,
  docRenderKey,
  isDocEntryFresh,
  isSafeSourceRel,
  loadDocLedger,
  outputPathFor,
  releaseDocLock,
  resolveOwnedOutputPath,
  saveDocLedger,
  type DepSnapshot,
  type DocLedgerEntry,
} from "./docLedger.js";
import * as fs from "fs";
import * as path from "path";

// Maps a symbol name to the relative .md path where it's documented
type SymbolRegistry = Record<string, string>;

type DocContext = {
  baseUrl?: string;
  sourceRelPath?: string;
  symbolRegistry: SymbolRegistry;
  currentMdPath?: string;
  config: AgencyConfig;
  /** In directory mode, this page's view of the run's one table. Otherwise,
   *  or when the run's table could not be built, built on first use for
   *  this page alone. */
  symbolTable?: SymbolTable;
  /** When set, formatTypeLinked records every registry lookup it makes:
   *  name → target md path, or null for "rendered unlinked". This is the
   *  cache's evidence for re-checking links against next run's registry. */
  linkRecorder?: Record<string, string | null>;
};

/** A parse failure inside a doc run. Thrown (never process.exit) so the
 *  lock's finally can unwind — commands.ts's exiting parse() would leave
 *  a permanent stale lock on an ordinary syntax error. */
class DocParseError extends Error {}

function parseDocSource(contents: string, config: AgencyConfig): AgencyProgram {
  const result = parseAgency(contents, config, true);
  if (!result.success) {
    throw new DocParseError(
      result.message
        ? `Failed to parse Agency program: ${result.message}`
        : `Failed to parse Agency program. ${contents.slice(0, 400)}`,
    );
  }
  return result.result;
}

export function generateDoc(
  config: AgencyConfig,
  inputPath: string,
  outputDir: string,
  ignoreDirs: string[] = [],
  baseUrlOverride?: string,
): void {
  const rawBaseUrl = baseUrlOverride || config.doc?.baseUrl;
  const baseUrl = rawBaseUrl?.replace(/\/+$/, "");

  // BOTH branches lock: single-file mode bypasses the cache (no ledger,
  // no freshness, no reconciliation) but writes into the same physical
  // output directory, so it must not interleave with a directory run.
  fs.mkdirSync(outputDir, { recursive: true });
  const outDirReal = fs.realpathSync(outputDir);
  const lock = acquireDocLock(outDirReal);
  try {
    if (fs.statSync(inputPath).isDirectory()) {
      generateDocDirectory(config, inputPath, outDirReal, ignoreDirs, baseUrl);
    } else {
      const baseName = path.basename(inputPath).replace(/\.agency$/, ".md");
      // Same owned-output boundary as directory mode: without it, a
      // symlink planted at out/<name>.md would be followed and an
      // external file overwritten.
      const resolved = resolveOwnedOutputPath(outDirReal, baseName);
      if (resolved.leafIsSymlink) {
        throw new OwnedPathError(`refusing to write documentation through a symlink: ${baseName}`);
      }
      const program = preprocessProgram(parseDocSource(readFile(inputPath), config), config);
      warnStrayHidden(strayHiddenLines(program), path.basename(inputPath));
      generateDocForFile(
        inputPath,
        resolved.abs,
        {
          baseUrl,
          sourceRelPath: path.basename(inputPath),
          symbolRegistry: {},
          config,
        },
        program,
      );
    }
  } catch (e) {
    if (e instanceof DocParseError) {
      // process.exit skips finally, so release explicitly first
      // (releasing twice is a token-checked no-op).
      releaseDocLock(lock);
      console.error(e.message);
      process.exit(1);
    }
    throw e; // finally releases on this path
  } finally {
    releaseDocLock(lock);
  }
}

/**
 * Each stale page's dependency snapshot, then one symbol table for all of
 * them. The order matters: building the table is what reads the
 * dependencies, so a snapshot taken after it could describe files the table
 * never saw. `runTable` is null when there is nothing to render or the
 * shared build failed; each page then builds its own table.
 */
function snapshotThenBuildTable(
  staleFiles: string[],
  config: AgencyConfig,
  stdlibDir: string,
): { preRenderByFile: Record<string, DepSnapshot>; runTable: SymbolTable | null } {
  const preRenderByFile: Record<string, DepSnapshot> = {};
  for (const filePath of staleFiles) {
    preRenderByFile[filePath] = captureDepSnapshot(filePath, config, stdlibDir);
  }
  // Every page's captureDepSnapshot must run above this line. The build
  // reads the dependencies, and the snapshot has to describe what it read.
  const runTable = staleFiles.length > 0 ? SymbolTable.buildForRun(staleFiles, config) : null;
  return { preRenderByFile, runTable };
}

/**
 * Directory mode with the incremental cache. The flow's invariants:
 *
 *  - Freshness and ownership are separate evidence. Identity or
 *    render-key changes mark every page stale but RETAIN prior entries —
 *    they are what authorizes deleting obsolete pages. Only a ledger that
 *    failed validation (authority=false) deletes nothing.
 *  - The registry is rebuilt every run in TRAVERSAL ORDER (collisions are
 *    last-writer-wins; fresh files contribute their cached symbols, stale
 *    files their parsed ones). Never sort the traversal.
 *  - Rendering is unchanged from the uncached path: each stale page goes
 *    through today's generateDocForFile with its own per-page context.
 *    One symbol table is built for all stale pages, and each page gets
 *    `viewFrom` of it, which equals a table built from that page alone.
 *    Fresh pages build nothing.
 */
function generateDocDirectory(
  config: AgencyConfig,
  inputPath: string,
  outDirReal: string,
  ignoreDirs: string[],
  baseUrl: string | undefined,
): void {
  const inputDirReal = fs.realpathSync(path.resolve(inputPath));
  const { ledger: prior, authority } = loadDocLedger(outDirReal);
  const renderKey = docRenderKey(config, baseUrl ?? "");
  const sortedIgnore = [...ignoreDirs].sort();
  const identityMatches =
    prior !== null &&
    prior.identity.inputDir === inputDirReal &&
    sameStringList(prior.identity.ignoreDirs, sortedIgnore);
  const allStale = !authority || !identityMatches || prior!.renderKey !== renderKey;

  const files = [...findRecursively(inputDirReal, ".agency", [], ignoreDirs)];
  const ctx = buildDocFreshnessContext(inputDirReal, outDirReal);

  type FileInfo = { filePath: string; rel: string; mdRelPath: string; fresh: boolean };
  const infos: FileInfo[] = files.map(({ path: filePath }) => {
    const rel = path.relative(inputDirReal, filePath);
    // Traversal from the realpath'd root cannot produce escaping keys,
    // but the safety predicate stays load-bearing: an unsafe rel is
    // rendered without ever becoming a ledger key.
    const safe = isSafeSourceRel(rel);
    const entry = safe ? prior?.entries[rel] : undefined;
    return {
      filePath,
      rel,
      mdRelPath: rel.replace(/\.agency$/, ".md"),
      fresh: !allStale && entry !== undefined && isDocEntryFresh(rel, entry, ctx),
    };
  });

  // Pass 1 — the symbol registry, in traversal order. Fresh files
  // contribute their cached registrySymbols without being parsed; that is
  // the cache's entire point (parsing is ~80% of a doc run). The source
  // hash is captured AT PARSE TIME so the entry builder can detect an
  // editor save landing mid-render and refuse to cache the stale page.
  const symbolRegistry: SymbolRegistry = {};
  const parsedPrograms = new Map<string, AgencyProgram>();
  const sourceHashAtParse = new Map<string, string>();
  const parseFor = (filePath: string): AgencyProgram => {
    sourceHashAtParse.set(filePath, hashFile(filePath) ?? "");
    const program = preprocessProgram(parseDocSource(readFile(filePath), config), config);
    parsedPrograms.set(filePath, program);
    return program;
  };
  for (const info of infos) {
    if (info.fresh) {
      for (const name of prior!.entries[info.rel].registrySymbols) {
        symbolRegistry[name] = info.mdRelPath;
      }
    } else {
      for (const name of extractRegistrySymbols(parseFor(info.filePath))) {
        symbolRegistry[name] = info.mdRelPath;
      }
    }
  }

  // Link re-check: a fresh page stays fresh only if every registry lookup
  // it recorded still answers identically (including "still unresolved"
  // for null records). This is what makes cross-closure link changes —
  // a symbol moving, appearing, or winning a name collision in a file the
  // page never imports — impossible to serve stale. The page's registry
  // contribution stays as-cached: re-registering after the loop would
  // flip last-writer-wins collision outcomes.
  for (const info of infos) {
    if (!info.fresh) continue;
    const recorded = prior!.entries[info.rel].linkTargets;
    const changed = Object.entries(recorded).some(
      ([name, target]) => (symbolRegistry[name] ?? null) !== target,
    );
    if (changed) {
      info.fresh = false;
      parseFor(info.filePath);
    }
  }

  // Pass 2 — render stale pages exactly as the uncached path does.
  const { preRenderByFile, runTable } = snapshotThenBuildTable(
    infos.filter((info) => !info.fresh).map((info) => info.filePath),
    config,
    ctx.stdlibDir,
  );
  const newEntries: Record<string, DocLedgerEntry> = {};
  for (const info of infos) {
    if (info.fresh) {
      const entry = prior!.entries[info.rel];
      newEntries[info.rel] = entry;
      warnStrayHidden(entry.strayHiddenLines ?? [], info.rel);
      continue;
    }
    const resolved = resolveOwnedOutputPath(outDirReal, info.mdRelPath, {
      createParents: true,
    });
    if (resolved.leafIsSymlink) {
      throw new OwnedPathError(
        `refusing to write documentation through a symlink: ${info.mdRelPath}`,
      );
    }
    const preRender = preRenderByFile[info.filePath];
    const linkRecorder: Record<string, string | null> = {};
    const program = parsedPrograms.get(info.filePath)!;
    const strayLines = strayHiddenLines(program);
    warnStrayHidden(strayLines, info.rel);
    const written = generateDocForFile(
      info.filePath,
      resolved.abs,
      {
        baseUrl,
        sourceRelPath: info.rel,
        symbolRegistry,
        currentMdPath: info.mdRelPath,
        config,
        linkRecorder,
        symbolTable: runTable?.viewFrom(info.filePath) ?? undefined,
      },
      program,
    );
    if (isSafeSourceRel(info.rel)) {
      newEntries[info.rel] = buildDocLedgerEntry({
        sourceRel: info.rel,
        ctx,
        config,
        registrySymbols: extractRegistrySymbols(program),
        linkTargets: linkRecorder,
        strayHiddenLines: strayLines,
        writtenBytes: written,
        sourceHashAtParse: sourceHashAtParse.get(info.filePath),
        preRender,
      });
    }
  }

  // Reconciliation: prior-owned pages absent from the new desired set.
  // Deletion authority is the validated prior ledger; the path is always
  // recomputed from the key (never the stored outputPath field), and a
  // symlinked ancestor skips the delete entirely. A leaf symlink is
  // unlinked as a link, never followed.
  if (authority) {
    const desired = new Set(Object.keys(newEntries).map(outputPathFor));
    for (const rel of Object.keys(prior!.entries)) {
      const outRel = outputPathFor(rel);
      if (desired.has(outRel)) continue;
      let target;
      try {
        target = resolveOwnedOutputPath(outDirReal, outRel);
      } catch {
        continue;
      }
      // Delete only what a generated page can be — a regular file, or a
      // leaf symlink (removed as a link). Anything else (e.g. a directory
      // now occupying the path) is not ours; skip rather than crash.
      let leaf: fs.Stats;
      try {
        leaf = fs.lstatSync(target.abs);
      } catch {
        continue; // already gone
      }
      if (!leaf.isFile() && !leaf.isSymbolicLink()) {
        continue;
      }
      fs.rmSync(target.abs, { force: true });
    }
  }

  saveDocLedger(outDirReal, {
    version: 1,
    outputDir: outDirReal,
    identity: { inputDir: inputDirReal, ignoreDirs: sortedIgnore },
    renderKey,
    entries: newEntries,
  });
}

function sameStringList(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

/** Does this declaration get a section? Shared by the render sections and
 *  the link registry so the two cannot drift. Underscore names are
 *  compiler plumbing (`_guard`), not caller surface. */
function isDocumented(
  name: string,
  exported: boolean | undefined,
  tags: Tag[] | undefined,
): boolean {
  return exported === true && !name.startsWith("_") && !isHidden(tags);
}

/** The names this file renders a `###` section for — exactly the set a
 *  link may resolve to; a name here with no section is a broken anchor.
 *  Cached per page, so an unchanged file costs no parse. */
export function extractRegistrySymbols(program: AgencyProgram): string[] {
  const info = buildCompilationUnit(program);
  const out: string[] = [];
  for (const [name, fn] of Object.entries(info.functionDefinitions)) {
    if (isDocumented(name, fn.exported, fn.tags)) out.push(name);
  }
  for (const node of info.graphNodes) {
    const name = declaredName(node.nodeName);
    if (isDocumented(name, node.exported, node.tags)) out.push(name);
  }
  // program.nodes, not the compilation unit: only the AST node knows
  // `exported`, and the Types section renders top-level aliases.
  for (const node of program.nodes) {
    if (node.type !== "typeAlias") continue;
    if (isDocumented(node.aliasName, node.exported, node.tags)) out.push(node.aliasName);
  }
  for (const c of collectExportedConstants(program)) {
    if (isDocumented(c.variableName, true, c.tags)) out.push(c.variableName);
  }
  return out;
}

function preprocessProgram(program: AgencyProgram, config: AgencyConfig): AgencyProgram {
  const preprocessor = new TypescriptPreprocessor(program, config);
  preprocessor.attachDocComments();
  // Attach `@validate(...)` / `@jsonSchema(...)` / other tags onto their
  // target nodes (type aliases, functions, etc.) so the rendered code
  // block in the docs includes those annotations.
  preprocessor.attachTags();
  return program;
}

/**
 * The page's symbol table, as rooted at the page's own file.
 *
 * In directory mode the context already holds the page's view of the run's
 * one table, which equals a table built from the page alone. That equality
 * is the parity baseline the incremental cache relies on: a page's Throws
 * column is computed from a crawl rooted at that page. Single-file mode, and
 * a run whose shared table could not be built, build the table here.
 */
function symbolTableFor(filePath: string, ctx: DocContext): SymbolTable {
  if (!ctx.symbolTable) {
    ctx.symbolTable = SymbolTable.build(filePath, ctx.config);
  }
  return ctx.symbolTable;
}

function generateDocForFile(
  filePath: string,
  outputPath: string,
  ctx: DocContext,
  program: AgencyProgram,
): string {
  // A symbol table is what makes an imported function's effects visible. The
  // Throws column understated everything reached through an import without it
  // — a guard block in another module never showed up (GitHub issue 680).
  // Building it can throw on an unresolvable import, and the doc command
  // should still produce output for a file it cannot fully resolve.
  let info: CompilationUnit;
  try {
    info = buildCompilationUnit(program, symbolTableFor(filePath, ctx), filePath);
  } catch (e) {
    console.error(`[doc] no symbol table for ${filePath}; Throws may be short:`, e);
    info = buildCompilationUnit(program);
  }

  // We intentionally ignore type errors here — the doc command should produce
  // output even for files that don't fully type-check.
  let interruptEffectsByFunction: Record<string, InterruptEffect[]> = {};
  let capabilitiesByFunction: Record<string, Capability[]> = {};
  try {
    const result = typeCheck(program, ctx.config, info);
    interruptEffectsByFunction = result.interruptEffectsByFunction;
    capabilitiesByFunction = result.capabilitiesByFunction;
  } catch {
    // Fall back to no interrupt info if the type checker crashes.
  }

  const typeAliases: TypeAlias[] = [];
  const effectDecls: EffectDeclaration[] = [];
  for (const node of program.nodes) {
    if (node.type === "typeAlias") {
      typeAliases.push(node);
    } else if (node.type === "effectDeclaration") {
      effectDecls.push(node);
    }
  }
  const constants = collectExportedConstants(program);

  const title = path.basename(filePath).replace(/\.agency$/, "");
  const safeName = title.replace(/["\\\n]/g, "");
  const fmLines = [`name: "${safeName}"`];
  const description = moduleDescription(program.docComment);
  if (description) {
    fmLines.push(`description: "${description}"`);
  }
  const frontmatter = `---\n${fmLines.join("\n")}\n---`;
  const sections: string[] = [frontmatter, heading(1, title)];

  // Page-level "View source" link
  if (ctx.baseUrl && ctx.sourceRelPath) {
    // sections.push(`[View source](${ctx.baseUrl}/${toPosixPath(ctx.sourceRelPath)})`);
  }

  if (program.docComment) {
    const { body } = extractSummaryOverride(stripDocCommentMarkers(program.docComment.content));
    sections.push(body.trim());
  }

  const typeSection = generateTypeSection(typeAliases, ctx);
  if (typeSection) sections.push(typeSection);

  const effectSection = generateEffectSection(effectDecls, ctx);
  if (effectSection) sections.push(effectSection);

  const constantSection = generateConstantSection(constants, ctx);
  if (constantSection) sections.push(constantSection);

  // A docstring shows a constant's text, as the tool description does.
  const docStringConstants = constantBindings(program.nodes);
  const functions = Object.values(info.functionDefinitions);
  const functionSection = generateFunctionSection(
    functions,
    ctx,
    docStringConstants,
    interruptEffectsByFunction,
    capabilitiesByFunction,
  );
  if (functionSection) sections.push(functionSection);

  const nodeSection = generateNodeSection(
    info.graphNodes,
    ctx,
    docStringConstants,
    interruptEffectsByFunction,
    capabilitiesByFunction,
  );
  if (nodeSection) sections.push(nodeSection);
  const generatedOutput = postprocessDoc(sections.join("\n\n") + "\n");
  fs.writeFileSync(outputPath, generatedOutput);
  return generatedOutput;
}

/** Source lines of a `@hidden` that attached to no declaration — at the
 *  end of a file, or above a statement inside a body. Warning is the only
 *  way the author finds out. */
export function strayHiddenLines(program: AgencyProgram): number[] {
  return strandedTags(program.nodes)
    .filter((tag) => tag.name === HIDDEN_TAG)
    .map((tag) => (tag.loc ? tag.loc.line + 1 : 0))
    .sort((a, b) => a - b);
}

function warnStrayHidden(lines: number[], sourceRel: string): void {
  for (const line of lines) {
    const where = line > 0 ? `:${line}` : "";
    console.error(`[doc] @${HIDDEN_TAG} at ${sourceRel}${where} hides nothing; ignoring.`);
  }
}

function postprocessDoc(doc: string): string {
  return doc;
  // escape < and > for all xml
  // return doc.replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function toPosixPath(p: string): string {
  return p.split(path.sep).join("/");
}

function formatType(type: VariableType | undefined | null): string {
  if (!type) return "";
  return variableTypeToString(type, {})
    .replace(/\s*\r?\n\s*/g, " ")
    .trim();
}

export function formatTypeLinked(type: VariableType | undefined | null, ctx: DocContext): string {
  if (!type) return "";
  const plain = formatType(type);
  if (type.type !== "typeAliasVariable") return "`" + plain + "`";

  const name = type.aliasName;
  const targetMdPath = ctx.symbolRegistry[name];
  if (ctx.linkRecorder) {
    // Misses are recorded as null so a symbol APPEARING elsewhere later
    // also invalidates this page.
    ctx.linkRecorder[name] = targetMdPath ?? null;
  }
  if (!targetMdPath) return "`" + plain + "`";

  if (targetMdPath === ctx.currentMdPath) {
    return `[${name}](#${name.toLowerCase()})`;
  }

  const from = path.dirname(ctx.currentMdPath || "");
  const rel = path.relative(from, targetMdPath);
  return `[${name}](${toPosixPath(rel)}#${name.toLowerCase()})`;
}

function sourceLink(loc: { line: number } | undefined, ctx: DocContext): string {
  if (!ctx.baseUrl || !ctx.sourceRelPath || !loc) return "";
  return `([source](${ctx.baseUrl}/${toPosixPath(ctx.sourceRelPath)}#L${loc.line + 1}))`;
}

// Debug-independent on purpose: AGENCY_DEBUG makes the generator wrap
// rendered code in trace markers, which would both pollute doc pages and
// make cached output diverge from a cold run under a different
// environment (the render key deliberately excludes the environment).
const generator = new AgencyGenerator({ debug: false });

function generateParamTable(
  params: FunctionParameter[],
  ctx: DocContext,
  docs: ParamDoc[],
): string | null {
  if (params.length === 0) return null;
  const descriptions = params.map((p) => docs.find((doc) => doc.name === p.name)?.text ?? "");
  const hasDescriptions = descriptions.some(Boolean);
  const headers = ["Name", "Type", "Default"];
  if (hasDescriptions) {
    headers.push("Description");
  }
  const rows = params.map((p, index) => {
    const row = [
      paramNameCell(p),
      p.typeHint ? formatTypeLinked(p.typeHint, ctx) : "",
      generator.paramDefaultOf(p) ?? "",
    ];
    if (hasDescriptions) {
      row.push(descriptions[index]);
    }
    return row;
  });
  return `${bold("Parameters:")}\n\n${markdownTable(headers, rows)}`;
}

function formatCallableDocumentation(
  callable: FunctionDefinition | GraphNodeDefinition,
  ctx: DocContext,
  docStringConstants: ValueArgBindings,
): string {
  const description = callable.docString
    ? docStringText(docStringWithConstantsWritten(callable.docString, docStringConstants))
    : "";
  // Only remove entries represented in the table; keep misspelled or
  // otherwise unmatched parameter names visible to the author.
  const prose = stripBoundParams(
    description,
    callable.parameters.map((p) => p.name),
  );
  return section(
    prose.trim(),
    callable.docComment ? formatDocComment(callable.docComment) : null,
    generateParamTable(callable.parameters, ctx, paramDocs(description)),
  );
}

/** The Name cell: the parameter's name, then the aliases a caller from
 *  outside the program may use, as `baseUrl (also \`url\`)`. */
function paramNameCell(param: FunctionParameter): string {
  if (!param.aliases || param.aliases.length === 0) {
    return param.name;
  }
  const aliases = param.aliases.map((alias) => `\`${alias}\``).join(", ");
  return `${param.name} (also ${aliases})`;
}

function formatDocComment(comment: AgencyMultiLineComment): string {
  return stripDocCommentMarkers(comment.content).trim();
}

// Moved to lib/utils/moduleDoc.ts so std::agency's describe() shares the
// same "module summary" extraction; re-exported here for existing callers.
export {
  extractSummaryOverride,
  firstParagraph,
  firstSentence,
  sanitizeDescription,
  moduleDescription,
} from "../utils/moduleDoc.js";
import {
  extractSummaryOverride,
  moduleDescription,
  stripDocCommentMarkers,
} from "../utils/moduleDoc.js";

function formatTypeAlias(alias: TypeAlias, ctx: DocContext): string {
  const code = generateAgency(
    {
      type: "agencyProgram",
      nodes: [alias],
    },
    { debug: false },
  );
  return section(
    heading(3, alias.aliasName),
    alias.docComment ? formatDocComment(alias.docComment) : null,
    codeFence(code),
    formatValidatorsAndSchema(alias.tags),
    sourceLink(alias.loc, ctx),
  );
}

function generateTypeSection(aliases: TypeAlias[], ctx: DocContext): string | null {
  const visible = aliases.filter((a) => isDocumented(a.aliasName, a.exported, a.tags));
  if (visible.length === 0) return null;
  return section(heading(2, "Types"), ...visible.map((a) => formatTypeAlias(a, ctx)));
}

function formatEffectDeclaration(decl: EffectDeclaration, ctx: DocContext): string {
  const code = generateAgency(
    {
      type: "agencyProgram",
      nodes: [decl],
    },
    { debug: false },
  );
  return section(
    heading(3, decl.effect),
    decl.docComment ? formatDocComment(decl.docComment) : null,
    codeFence(code),
    sourceLink(decl.loc, ctx),
  );
}

function generateEffectSection(decls: EffectDeclaration[], ctx: DocContext): string | null {
  const visible = decls.filter((d) => !isHidden(d.tags));
  if (visible.length === 0) return null;
  return section(heading(2, "Effects"), ...visible.map((d) => formatEffectDeclaration(d, ctx)));
}

/**
 * Format the runtime validators + JSON-schema annotations attached to a
 * type alias (or any other tagged target). Returns `null` if no
 * `@validate(...)` or `@jsonSchema(...)` tags are present so callers
 * can elide the section.
 */
function formatValidatorsAndSchema(tags: Tag[] | undefined): string | null {
  if (!tags || tags.length === 0) return null;
  const parts: string[] = [];

  const validators: string[] = [];
  for (const t of tags) {
    if (t.name !== "validate") continue;
    for (const arg of positionalTagArguments(t)) {
      validators.push("`" + generator.processNode(arg).trim() + "`");
    }
  }
  if (validators.length > 0) {
    parts.push(`${bold("Validators:")} ${validators.join(", ")}`);
  }

  const jsonSchemaTag = tags.find((t) => t.name === "jsonSchema");
  if (jsonSchemaTag) {
    const arg = positionalTagArguments(jsonSchemaTag)[0];
    if (arg) {
      const rendered = generator.processNode(arg).trim();
      parts.push(`${bold("JSON Schema metadata:")}\n\n${codeFence(rendered, "agency")}`);
    }
  }

  return parts.length === 0 ? null : parts.join("\n\n");
}

function collectExportedConstants(program: AgencyProgram): Assignment[] {
  const out: Assignment[] = [];
  for (const node of program.nodes) {
    if (node.type === "assignment" && node.exported && node.declKind === "const") {
      out.push(node as Assignment);
    }
  }
  return out;
}

function formatConstant(c: Assignment, ctx: DocContext): string {
  // Render the declaration via the agency generator so it picks up any
  // attached `@validate(...)` / `@jsonSchema(...)` tags and the doc
  // comment.
  const code = generateAgency(
    {
      type: "agencyProgram",
      nodes: [c],
    },
    { debug: false },
  );
  return section(
    heading(3, c.variableName),
    c.docComment ? formatDocComment(c.docComment) : null,
    codeFence(code),
    c.typeHint ? `${bold("Type:")} ${formatTypeLinked(c.typeHint, ctx)}` : null,
    formatValidatorsAndSchema(c.tags),
    sourceLink(c.loc, ctx),
  );
}

function generateConstantSection(constants: Assignment[], ctx: DocContext): string | null {
  const visible = constants.filter((c) => isDocumented(c.variableName, true, c.tags));
  if (visible.length === 0) return null;
  return section(heading(2, "Constants"), ...visible.map((c) => formatConstant(c, ctx)));
}

function formatThrows(kinds: InterruptEffect[] | undefined): string | null {
  if (!kinds || kinds.length === 0) return null;
  const formatted = kinds.map((k) => "`" + (k.effect || "unknown") + "`").join(", ");
  return `${bold("Throws:")} ${formatted}`;
}

/** What a function needs from the host, its own `@capabilities` tag and
 *  those of everything it calls. The transitive list, since that is what a
 *  reader choosing a platform wants to know. */
function formatNeeds(capabilities: Capability[] | undefined): string | null {
  if (!capabilities || capabilities.length === 0) return null;
  const formatted = capabilities.map((capability) => "`" + capability + "`").join(", ");
  return `${bold("Needs:")} ${formatted}`;
}

function generateFunctionSection(
  fns: FunctionDefinition[],
  ctx: DocContext,
  docStringConstants: ValueArgBindings,
  interruptEffectsByFunction: Record<string, InterruptEffect[]>,
  capabilitiesByFunction: Record<string, Capability[]>,
): string | null {
  const visible = fns.filter((fn) =>
    isDocumented(declaredName(fn.functionName), fn.exported, fn.tags),
  );
  if (visible.length === 0) return null;
  const parts = visible.map((fn) => {
    const sig = generator.signatureOf(fn);
    return section(
      heading(3, declaredName(fn.functionName)),
      codeFence([...generator.decoratorLines(fn), sig].join("\n")),
      formatCallableDocumentation(fn, ctx, docStringConstants),
      fn.returnType ? `${bold("Returns:")} ${formatTypeLinked(fn.returnType, ctx)}` : null,
      formatThrows(interruptEffectsByFunction[declaredName(fn.functionName)]),
      formatNeeds(capabilitiesByFunction[declaredName(fn.functionName)]),
      sourceLink(fn.loc, ctx),
    );
  });
  return section(heading(2, "Functions"), ...parts);
}

function generateNodeSection(
  nodes: GraphNodeDefinition[],
  ctx: DocContext,
  docStringConstants: ValueArgBindings,
  interruptEffectsByFunction: Record<string, InterruptEffect[]>,
  capabilitiesByFunction: Record<string, Capability[]>,
): string | null {
  const visible = nodes.filter((node) =>
    isDocumented(declaredName(node.nodeName), node.exported, node.tags),
  );
  if (visible.length === 0) return null;
  const parts = visible.map((node) => {
    const sig = generator.signatureOf(node);
    return section(
      heading(3, declaredName(node.nodeName)),
      codeFence(sig),
      formatCallableDocumentation(node, ctx, docStringConstants),
      node.returnType ? `${bold("Returns:")} ${formatTypeLinked(node.returnType, ctx)}` : null,
      formatThrows(interruptEffectsByFunction[declaredName(node.nodeName)]),
      formatNeeds(capabilitiesByFunction[declaredName(node.nodeName)]),
      sourceLink(node.loc, ctx),
    );
  });
  return section(heading(2, "Nodes"), ...parts);
}
