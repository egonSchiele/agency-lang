// THIS FILE WAS AUTO-GENERATED
// Source: lib/templates/cli/evaluate.mustache
// Any manual changes will be lost.
import { apply } from "typestache";

export const template = `import * as program from {{{programUrl:string}}};
import { runNodeCall } from {{{runnerUrl:string}}};

runNodeCall(program, JSON.parse({{{callJson:string}}}));
`;

export type TemplateType = {
  programUrl: string;
  runnerUrl: string;
  callJson: string;
};

const render = (args: TemplateType) => {
  return apply(template, args);
}

export default render;
    