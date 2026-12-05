import type { ListTrivia } from "./dataStructures.js";
import { AgencyMultiLineComment, AgencyNode, FunctionCall, VariableType } from "../types.js";
import { ValueAccess } from "./access.js";
import { BaseNode } from "./base.js";
import { Hole } from "./hole.js";
import { FunctionParameter } from "./function.js";
import { Literal, MultiLineStringLiteral } from "./literals.js";
import { Tag } from "./tag.js";

export type GraphNodeDefinition = BaseNode & {
  type: "graphNode";
  /** A Hole only inside a template (`node #name(...)`); always a string in
   *  a compilable program. */
  nodeName: string | Hole;
  parameters: FunctionParameter[];
  /** Comments between parameters in the signature. */
  parameterTrivia?: ListTrivia[];
  body: AgencyNode[];
  returnType?: VariableType | null;
  returnTypeValidated?: boolean;
  exported?: boolean;
  /** `public node`: another agent can reach this node once the program is
   *  served with `agency serve agent`. See
   *  docs/dev/hosting/agent-connections.md. */
  public?: boolean;
  tags?: Tag[];
  docComment?: AgencyMultiLineComment;
  docString?: MultiLineStringLiteral;
  /** Declared effect set this node may raise (`raises <...>`).
   *  Absent = unconstrained (may raise anything). */
  raises?: VariableType;
};

export type NodeCall = {
  type: "nodeCall";
  nodeName: string;
  arguments: (Literal | ValueAccess | FunctionCall)[];
};
