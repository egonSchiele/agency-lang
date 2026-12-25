// Type declarations for the .mjs resolver hook used in tests.
export type ResolveResult = {
  url: string;
  format: string | null;
  shortCircuit?: boolean;
};

export type ResolveContext = {
  conditions?: string[];
  importAttributes?: Record<string, string>;
  parentURL?: string;
};

export type NextResolve = (
  specifier: string,
  context: ResolveContext,
) => ResolveResult | Promise<ResolveResult>;

export type ResolveHook = (
  specifier: string,
  context: ResolveContext,
  nextResolve: NextResolve,
) => ResolveResult | Promise<ResolveResult>;

/** The hook that looks in the agency-lang install first, or only once the
 *  ordinary lookup has failed. */
export function resolverFor(installFirst: boolean): ResolveHook;

export function initialize(data: { installFirst: boolean }): void;

export const resolve: ResolveHook;
