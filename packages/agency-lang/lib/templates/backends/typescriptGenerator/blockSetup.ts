// THIS FILE WAS AUTO-GENERATED
// Source: lib/templates/backends/typescriptGenerator/blockSetup.mustache
// Any manual changes will be lost.
import { apply } from "typestache";

export const template = `const __bsetup = setupFunction(__run);
const __bstack = __bsetup.stack;
const __self = __bstack.locals;
const {{{frameVar}}} = __bstack;
// Claim site: this block just pulled its frame via setupFunction. A
// mismatched claim on resume replay is a frame desync and throws.
claimFrameForScope(__bstack, {{{scopeName}}}, {{{moduleId}}}, __run.log);
__storeArguments(__bstack, { {{#params}}{{{this.paramNameQuoted}}}: {{{this.paramName}}}, {{/params}} }, [], __run.callRecord?.argTags);
const runner = new Runner(__ctx, __bstack, { state: __bstack, moduleId: {{{moduleId}}}, scopeName: {{{scopeName}}}, stack: __run.stack, threads: __run.threads });
{{{finalizeDecl}}}try {
{{{body}}}
runner.refuseSkippedCalls(__run);
return runner.halted ? runner.haltResult : undefined;
} catch (__blockError) {
// An abort stopped this block. Like a function, the block returns an
// AbortedResult instead of throwing on: the marker plus the block's own
// saved draft. This is how a saveDraft placed directly inside a guard
// block reaches the guard. Other errors keep throwing as before.
if (__blockError instanceof AgencyAbort) {
  {{{abortReturn}}}
}
throw __blockError;
} finally {
{{{rebindRelease}}}// Release this block's own frame from the SAME stack \`setupFunction\`
// pushed onto (\`__bsetup.stateStack\`), NOT \`__ctx.stateStack\`. When this
// block runs inside a parallel/fork/race branch (e.g. as a callback
// fired from \`onToolCallEnd\` during runPrompt's tool dispatch), the
// run's stack is the branch stack — distinct from \`__ctx.stateStack\`.
// Popping \`__ctx.stateStack\` would corrupt the parent's frame chain
// (the parent's runPrompt frame disappears, the next iteration's
// \`pr.parallel\` reads \`lastFrame()\` as undefined, and crashes with
// "Cannot read properties of undefined (reading 'getOrCreateBranch')").
// By identity, not a top-of-stack pop: another scope may be running on
// this stack at the same time (StateStack.release).
__bsetup.stateStack.release(__bstack);
}`;

export type TemplateType = {
  frameVar: string | boolean | number;
  scopeName: string | boolean | number;
  moduleId: string | boolean | number;
  params: {
    paramNameQuoted: string | boolean | number;
    paramName: string | boolean | number;
  }[];
  finalizeDecl: string | boolean | number;
  body: string | boolean | number;
  abortReturn: string | boolean | number;
  rebindRelease: string | boolean | number;
};

const render = (args: TemplateType) => {
  return apply(template, args);
}

export default render;
    