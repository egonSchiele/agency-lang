import { BaseNode } from "./base.js";
import { Expression } from "../types.js";

export type BinOpArgument = Expression;

export type Operator =
  | "+"
  | "-"
  | "*"
  | "/"
  | "%"
  | "**"
  | "=="
  | "==="
  | "!="
  | "!=="
  | "+="
  | "-="
  | "*="
  | "/="
  | "??="
  | "||="
  | "&&="
  | "<"
  | ">"
  | "<="
  | ">="
  | "&&"
  | "||"
  | "!"
  // Unary minus (`-x`). Distinct from binary `-` so consumers can tell
  // `{ operator: "unary-", left: { type: "boolean", value: true }, right: x }` from `a - b`.
  | "unary-"
  | "typeof"
  | "void"
  | "++"
  | "--"
  | "instanceof"
  | "in"
  | "=~"
  | "!~"
  | "??"
  | "|>"
  | "catch";

/** Operators that mutate their left operand. Compound assigns (`+=` etc.)
 *  and postfix `++`/`--` all desugar to writes back to the left side, so a
 *  target that cannot be reassigned cannot be their left side either. */
export const MUTATING_OPERATORS: Operator[] = [
  "+=",
  "-=",
  "*=",
  "/=",
  "&&=",
  "||=",
  "??=",
  "++",
  "--",
];

export const PRECEDENCE: Record<string, number> = {
  "|>": -1,
  catch: 0,
  "??": 1,
  "||": 1,
  "&&": 2,
  "==": 3,
  "===": 3,
  "!=": 3,
  "!==": 3,
  "=~": 3,
  "!~": 3,
  instanceof: 4,
  in: 4,
  "<": 4,
  ">": 4,
  "<=": 4,
  ">=": 4,
  "+": 5,
  "-": 5,
  "*": 6,
  "/": 6,
  "%": 6,
  "**": 7,
  "+=": 0,
  "-=": 0,
  "*=": 0,
  "/=": 0,
  "??=": 0,
  "||=": 0,
  "&&=": 0,
  "++": 9,
  "--": 9,
  "!": 8,
  "unary-": 8,
  typeof: 8,
  void: 8,
};

/** TypeScript gives `as` the precedence of the relational operators. */
const CAST_LEVEL = PRECEDENCE["<"];

/** True when `op` binds tighter than a cast would in TypeScript, so
 *  `a op b as T` must not be read as `a op (b as T)`. */
export function bindsTighterThanCast(op: Operator): boolean {
  return PRECEDENCE[op] >= CAST_LEVEL;
}

/** The prefix operators the parser desugars to `{ op, left: true, right }`. */
export const PREFIX_OPS: Operator[] = ["!", "unary-", "typeof", "void"];

export type BinOpExpression = BaseNode & {
  type: "binOpExpression";
  operator: Operator;
  left: Expression;
  right: Expression;
};
