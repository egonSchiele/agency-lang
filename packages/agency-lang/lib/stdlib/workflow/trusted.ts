/**
 * The compiles that may use the trusted-modules list from `agency.json`
 * (docs/dev/runtime/trusted-modules.md). `stdlib/workflow.agency` imports
 * these from TypeScript, a path sandboxed code cannot import, so those
 * modules are reachable only through a tool list the host passed to
 * `std::workflow`. The public `compile`, `typecheck`, and `describe` in
 * `std::agency` use a list only when the run's `hostConfig` names one.
 *
 * None of them takes a list: each asks `trustedModulesFor`, so no caller
 * can widen it.
 */
import { currentRun } from "../../runtime/asyncContext.js";
import { trustedModulesFor } from "../../compiler/trustedModules.js";
import {
  compileWithTrustedModules,
  describeWithTrustedModules,
  typecheckWithTrustedModules,
} from "../agency.js";

export function _compileTrusted(source: string, dir: string, strict: boolean) {
  const trusted = trustedModulesFor(currentRun().ctx, "workflow");
  return compileWithTrustedModules(source, dir, strict, trusted);
}

export function _typecheckTrusted(source: string, dir: string, strict: boolean) {
  const trusted = trustedModulesFor(currentRun().ctx, "workflow");
  return typecheckWithTrustedModules(source, dir, strict, trusted);
}

export function _describeTrusted(source: string, dir: string, filename: string) {
  const trusted = trustedModulesFor(currentRun().ctx, "workflow");
  return describeWithTrustedModules(source, dir, filename, trusted);
}
