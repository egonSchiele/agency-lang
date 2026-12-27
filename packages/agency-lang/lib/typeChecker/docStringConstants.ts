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
 * The record has no prototype, because it is read by names from the
 * program, and one of them may be `constructor`.
 */
export function constantBindings(programNodes: AgencyNode[]): ValueArgBindings {
  const bindings: ValueArgBindings = Object.create(null);
  for (const assignment of topLevelAssignments(programNodes)) {
    if (assignment.declKind !== "const" || assignment.validated) {
      continue;
    }
    const value = substituteValueArgsInExpression(assignment.value as Expression, bindings);
    if (literalToText(value) !== undefined) {
      bindings[assignment.variableName] = value;
    }
  }
  return bindings;
}

/** The docstring's text, with each constant's text in place of its name.
 *  `docStringRefusals` has refused a docstring that holds anything else. */
export function docStringWithConstants(
  docString: MultiLineStringLiteral,
  bindings: ValueArgBindings,
): string {
  const text = literalToText(substituteValueArgsInExpression(docString, bindings));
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
 * docstring never reaches generated code, so it is not checked here.
 */
export function docStringRefusals(programNodes: AgencyNode[]): TypeCheckError[] {
  const bindings = constantBindings(programNodes);
  return programNodes
    .filter((node): node is FunctionDefinition => node.type === "function")
    .flatMap((def) => [
      ...docStringParamRefusals(def),
      ...interpolations(def)
        .filter((segment) => !namesParameter(segment, def) && !namesConstant(segment, bindings))
        .map((segment) =>
          diagnostic(
            "docStringNotConstant",
            { expr: expressionToString(segment.expression) },
            segment.loc ?? def.docString?.loc ?? null,
          ),
        ),
    ]);
}

/** AG6002: a docstring that interpolates a parameter of its own function or
 *  node, whose value is not known until a call. */
export function docStringParamRefusals(
  def: FunctionDefinition | GraphNodeDefinition,
): TypeCheckError[] {
  return interpolations(def)
    .filter((segment) => namesParameter(segment, def))
    .map((segment) =>
      diagnostic(
        "docStringParamInterpolation",
        { param: expressionToString(segment.expression) },
        segment.loc ?? def.docString?.loc ?? null,
      ),
    );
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
