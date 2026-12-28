import { AgencyConfig } from "@/config/config.js";
import { runBundledAgent } from "./runBundledAgent.js";
import { SymbolTable } from "../symbolTable.js";
import type { FileSymbols, InterruptEffect } from "../symbolTable.js";
import { existsSync, readFileSync } from "fs";
import { validatePolicy } from "../runtime/policy.js";
import { parseAgency } from "../parser.js";
import { buildCompilationUnit } from "../compilationUnit.js";
import { typeCheck } from "../typeChecker/index.js";
import { expandSplices } from "../preprocessors/expandSplices.js";
import { formatSpliceDiagnostic } from "../compiler/splice/report.js";
import path from "path";

export function uniqueInterruptEffects(
  fileSymbols: FileSymbols | undefined,
  interruptEffectsByFunction: Record<string, InterruptEffect[]>,
): string[] {
  // The symbol table only records *direct* interrupts (literal `interrupt`
  // statements in a function/node body). Transitive interrupts — e.g. a node
  // that calls `read()`, where `read` itself throws `std::read` — are computed
  // by the type checker. Merge both so the policy agent sees the full set.
  const kinds: string[] = [];
  for (const sym of Object.values(fileSymbols ?? {})) {
    if (sym.kind !== "function" && sym.kind !== "node") continue;
    const transitive = interruptEffectsByFunction[sym.name] ?? sym.interruptEffects ?? [];
    for (const ik of transitive) {
      if (!kinds.includes(ik.effect)) kinds.push(ik.effect);
    }
  }
  return kinds;
}

/** The lines to print when one of `files` has a splice. This command does
 *  not run generators, so the effects of generated code are missing from the
 *  policy, and the user has to be told. Empty when no file has a splice. */
export function spliceWarnings(files: string[], config: AgencyConfig): string[] {
  const refused = files.flatMap((file) => {
    const parsed = parseAgency(readFileSync(file, "utf-8"), config, false);
    if (!parsed.success) {
      return [];
    }
    // No options, so a splice is refused and nothing runs.
    const expanded = expandSplices(parsed.result, file);
    return expanded.ok ? [] : [formatSpliceDiagnostic(expanded.diagnostic, file)];
  });
  if (refused.length === 0) {
    return [];
  }
  return [
    ...refused,
    "warning: the policy may be missing the interrupt effects of generated code.",
  ];
}

export async function policyGen(
  config: AgencyConfig,
  file: string,
  options: { output?: string; existing?: string },
): Promise<void> {
  const absoluteFile = path.resolve(file);
  if (!existsSync(absoluteFile)) {
    console.error(`File not found: ${file}`);
    process.exit(1);
  }

  const outputPath = path.resolve(options.output ?? "policy.json");
  if (existsSync(outputPath) && outputPath !== path.resolve(options.existing ?? "")) {
    console.error(
      `Output file already exists: ${outputPath}. Use -p to edit an existing policy, or -o to specify a different output path.`,
    );
    process.exit(1);
  }

  const symbolTable = SymbolTable.build(absoluteFile, config);
  const fileSymbols = symbolTable.getFile(absoluteFile);
  for (const line of spliceWarnings(symbolTable.filePaths(), config)) {
    console.error(line);
  }

  // Run the type checker so we get *transitive* interrupt effects (the symbol
  // table only knows about direct `interrupt` statements; calls into stdlib
  // functions like `read()` need the type checker's transitive analysis).
  const source = readFileSync(absoluteFile, "utf-8");
  const parseResult = parseAgency(source, config);
  let interruptEffectsByFunction: Record<string, InterruptEffect[]> = {};
  if (parseResult.success) {
    const info = buildCompilationUnit(parseResult.result, symbolTable, absoluteFile, source);
    const result = typeCheck(parseResult.result, config, info);
    interruptEffectsByFunction = result.interruptEffectsByFunction;
  }
  const interruptEffects = uniqueInterruptEffects(fileSymbols, interruptEffectsByFunction);

  if (interruptEffects.length === 0) {
    console.log("No interrupt effects found in this agent. No policy needed.");
    return;
  }

  let existingPolicyJson = "";
  if (options.existing) {
    const existingPath = path.resolve(options.existing);
    if (!existsSync(existingPath)) {
      console.error(`Existing policy file not found: ${options.existing}`);
      process.exit(1);
    }
    existingPolicyJson = readFileSync(existingPath, "utf-8");
    const result = validatePolicy(JSON.parse(existingPolicyJson));
    if (!result.success) {
      console.error(`Invalid existing policy: ${result.error}`);
      process.exit(1);
    }
  }

  const agentArgs = [
    JSON.stringify(interruptEffects),
    outputPath,
    ...(existingPolicyJson ? [existingPolicyJson] : []),
  ];

  return runBundledAgent(config, "policy", agentArgs);
}
