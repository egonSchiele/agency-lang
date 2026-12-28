// THIS FILE WAS AUTO-GENERATED
// Source: lib/templates/backends/typescriptGenerator/finalizeClosure.mustache
// Any manual changes will be lost.
import { apply } from "typestache";

export const template = `const __finalize = async (__run: __Run{{{binderParam:string}}}): Promise<any> => AbortedResult.runFinalizeBody(__run, async (__run: __Run) => {
  const runner = new Runner(__ctx, {{{frameVar:string}}}, { state: {{{frameVar:string}}}, moduleId: {{{moduleId:string}}}, scopeName: {{{scopeName:string}}}, stack: __run.stack, threads: __run.threads });
{{{body:string}}}
  return runner.halted ? runner.haltResult : AbortedResult.FINALIZE_DID_NOT_RETURN;
});
`;

export type TemplateType = {
  binderParam: string;
  frameVar: string;
  moduleId: string;
  scopeName: string;
  body: string;
};

const render = (args: TemplateType) => {
  return apply(template, args);
}

export default render;
    