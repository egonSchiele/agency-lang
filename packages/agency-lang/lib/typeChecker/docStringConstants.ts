import type { AgencyNode, Expression } from "../types.js";
import type { FunctionDefinition } from "../types/function.js";
import type { GraphNodeDefinition } from "../types/graphNode.js";
import type {
  InterpolationSegment,
  MultiLineStringLiteral,
  PromptSegment,
} from "../types/literals.js";
import { expressionToString } from "../utils/node.js";
import { diagnostic } from "./diagnostics.js";
import { topLevelAssignments } from "./staticInitRules.js";
import type { TypeCheckError } from "./types.js";
import {
  literalToText,
  substituteValueArgsInExpression,
  type ValueArgBindings,
} from "./valueParamSubstitution.js";

/**
 * A docstring becomes the tool description, which is fixed when the file is
 * compiled. So a docstring can interpolate a constant declared in the same
 * file, and the compiler writes the constant's text in its place:
 *
 *   const toolVersion = "2.0"
 *
 *   def greet(name: string): string {
 *     """Greets someone. Version ${toolVersion}."""
 *     return "hello ${name}"
 *   }
 *
 * gives the description "Greets someone. Version 2.0.". Nothing has to run
 * when the file loads.
 */

/**
 * The file's constants whose text is known: each `const` or `static const`
 * set to a string, number, or boolean. A string may interpolate an earlier
 * constant. Duration and money literals (`30s`, `$5`) are left out, because
 * their value is a bare number of milliseconds or dollars. So is a constant
 * checked with `!`, whose value is a Result.
 *
 * A name the top level sets more than once is left out too. In
 *
 *   const v = "first"
 *   let v = "second"
 *
 * the program reads "second", so "first" is not the text of `v`.
 *
 * The record has no prototype, because it is read by names from the
 * program, and one of them may be `constructor`.
 */
export function constantBindings(programNodes: AgencyNode[]): ValueArgBindings {
  const assignments = topLevelAssignments(programNodes);
  const names = assignments.map((assignment) => assignment.variableName);
  const setOnce = (name: string) => names.indexOf(name) === names.lastIndexOf(name);
  const bindings: ValueArgBindings = Object.create(null);
  for (const assignment of assignments) {
    if (assignment.declKind !== "const" || assignment.validated) {
      continue;
    }
    if (!setOnce(assignment.variableName)) {
      continue;
    }
    const value = substituteValueArgsInExpression(assignment.value as Expression, bindings);
    if (literalToText(value) !== undefined) {
      bindings[assignment.variableName] = asInterpolated(value);
    }
  }
  return bindings;
}

/** A number literal with the text an interpolation gives it when the
 *  program runs: `10.50` is "10.5" and `.5` is "0.5". So `${price}` reads
 *  the same in a docstring as in any other string. */
function asInterpolated(value: Expression): Expression {
  if (value.type !== "number") {
    return value;
  }
  return { ...value, value: String(Number(value.value)) };
}

/** The docstring with each constant's text in place of its name. Any other
 *  interpolation stays as it is. `agency doc` and `describe` print this, so
 *  a reader sees the text the model sees. */
export function docStringWithConstantsWritten(
  docString: MultiLineStringLiteral,
  bindings: ValueArgBindings,
): MultiLineStringLiteral {
  return substituteValueArgsInExpression(docString, bindings) as MultiLineStringLiteral;
}

/** The docstring's text, with each constant's text in place of its name.
 *  `docStringRefusals` has refused a docstring that holds anything else. */
export function docStringWithConstants(
  docString: MultiLineStringLiteral,
  bindings: ValueArgBindings,
): string {
  const text = literalToText(docStringWithConstantsWritten(docString, bindings));
  if (text === undefined) {
    throw new Error("A doc string with an interpolation that is not a constant reached codegen.");
  }
  return text;
}

/**
 * Errors for what a function's docstring cannot interpolate: a parameter
 * (AG6002), and anything else that is not a constant (AG6047).
 *
 * A parameter is looked for first. In `def f(max: string)`, `${max}` means
 * the parameter even when the file has a constant named `max`.
 *
 * This needs only the tree, so the compile paths call it before codegen even
 * when the type checker is off, as they do for `unwrapRefusals`. A node's
 * docstring never reaches generated code, so it is not checked here: see
 * `nodeDocStringErrors`.
 */
export function docStringRefusals(programNodes: AgencyNode[]): TypeCheckError[] {
  const bindings = constantBindings(programNodes);
  return programNodes
    .filter((node): node is FunctionDefinition => node.type === "function")
    .flatMap((def) => docStringErrors(def, bindings));
}

/**
 * The same errors for a node's docstring. The rule is one rule for every
 * docstring, so the type checker reports these too. The compile paths do
 * not: a node's docstring never reaches generated code, so nothing can go
 * wrong when the type checker is off.
 */
export function nodeDocStringErrors(programNodes: AgencyNode[]): TypeCheckError[] {
  const bindings = constantBindings(programNodes);
  return programNodes
    .filter((node): node is GraphNodeDefinition => node.type === "graphNode")
    .flatMap((def) => docStringErrors(def, bindings));
}

function docStringErrors(
  def: FunctionDefinition | GraphNodeDefinition,
  bindings: ValueArgBindings,
): TypeCheckError[] {
  return interpolations(def).flatMap((segment) => {
    const location = segment.loc ?? def.docString?.loc ?? null;
    const written = expressionToString(segment.expression);
    if (namesParameter(segment, def)) {
      return [diagnostic("docStringParamInterpolation", { param: written }, location)];
    }
    if (namesConstant(segment, bindings)) {
      return [];
    }
    return [diagnostic("docStringNotConstant", { expr: written }, location)];
  });
}

function interpolations(def: FunctionDefinition | GraphNodeDefinition): InterpolationSegment[] {
  const segments: PromptSegment[] = def.docString?.segments ?? [];
  return segments.filter((segment) => segment.type === "interpolation");
}

function namesParameter(
  { expression }: InterpolationSegment,
  def: FunctionDefinition | GraphNodeDefinition,
): boolean {
  return (
    expression.type === "variableName" &&
    def.parameters.some((param) => param.name === expression.value)
  );
}

function namesConstant({ expression }: InterpolationSegment, bindings: ValueArgBindings): boolean {
  return expression.type === "variableName" && bindings[expression.value] !== undefined;
}
