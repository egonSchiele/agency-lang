/**
 * The root policy, budget, resume request, and entry node a CLI command
 * carries to the Agency program it spawns, as env vars the runtime reads
 * (`installRunPolicyHandler`, `rootBudget`, `runCliEntry`). Always cleared
 * first: a child's behavior comes from this invocation's flags, never from a
 * parent shell or an outer run.
 */
import {
  AGENCY_ENTRY_NODE,
  AGENCY_OUTPUT_FILE,
  AGENCY_PROCESS_TITLE,
  AGENCY_SEED_MESSAGES,
  AGENCY_MAX_COST,
  AGENCY_MAX_TIME,
  AGENCY_ONLY,
  AGENCY_RUN_POLICY,
  AGENCY_RUN_POLICY_INTERACTIVE,
  AGENCY_RUN_POLICY_INTERACTIVE_ON,
  AGENCY_RUN_POLICY_WAIT,
  AGENCY_SAVE_HELD_CHECKPOINT,
  AGENCY_CARRIER_ON,
  AGENCY_RESUME_EDITS,
  AGENCY_RESUME_FILE,
  AGENCY_RESUME_FORCE,
  AGENCY_RESUME_OVERRIDES,
  RUN_VARIABLES,
  type RunVariable,
} from "@/constants.js";
import type { ResumeCarrier } from "./resumeCarrier.js";

export type RootCarriers = {
  /** `--agency-only`: the program is not trusted. */
  agencyOnly?: boolean;
  policy?: { policyJson: string; interactive?: boolean; waitForResponse?: boolean };
  /** `spawn.interrupts.preemptivelyCreateCheckpoint` from the config. */
  saveHeldCheckpoint?: boolean;
  /** `resolveBudget`'s shape: dollars and milliseconds as strings. */
  budget?: { maxCost?: string; maxTime?: string };
  resume?: ResumeCarrier;
  /** The node to start, from `agency run file.agency:node`. Unset means `main`. */
  entryNode?: string;
  /** The process title, from `--name` or the input file's name. */
  title?: string;
  /** The seed, from `--messages`: a path, or `-`. */
  seedMessages?: string;
  /** The output file, from `--detach`. */
  outputFile?: string;
};

/** A carrier whose value is one string, copied as it is. A new carrier of
 *  this kind is one row here. */
type TextCarrier = {
  field: "title" | "seedMessages" | "outputFile" | "entryNode";
  variable: RunVariable;
};

const TEXT_CARRIERS: TextCarrier[] = [
  { field: "title", variable: AGENCY_PROCESS_TITLE },
  { field: "seedMessages", variable: AGENCY_SEED_MESSAGES },
  { field: "outputFile", variable: AGENCY_OUTPUT_FILE },
  { field: "entryNode", variable: AGENCY_ENTRY_NODE },
];

/** A carrier that is on or absent. A new one is one row here. */
type SwitchCarrier = {
  field: "agencyOnly" | "saveHeldCheckpoint";
  variable: RunVariable;
};

const SWITCH_CARRIERS: SwitchCarrier[] = [
  { field: "agencyOnly", variable: AGENCY_ONLY },
  { field: "saveHeldCheckpoint", variable: AGENCY_SAVE_HELD_CHECKPOINT },
];

export function withRootCarriers(
  env: NodeJS.ProcessEnv,
  carriers: RootCarriers,
): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...env };
  for (const variable of RUN_VARIABLES) {
    delete out[variable];
  }
  return Object.assign(out, carriedVariables(carriers));
}

/** The variables `carriers` sets. The type allows only names in
 *  `RUN_VARIABLES`, so a carrier missing from that list does not compile. */
function carriedVariables(carriers: RootCarriers): Partial<Record<RunVariable, string>> {
  const out: Partial<Record<RunVariable, string>> = {};
  for (const { field, variable } of TEXT_CARRIERS) {
    const value = carriers[field];
    if (value !== undefined) {
      out[variable] = value;
    }
  }
  for (const { field, variable } of SWITCH_CARRIERS) {
    if (carriers[field]) {
      out[variable] = AGENCY_CARRIER_ON;
    }
  }
  if (carriers.policy !== undefined) {
    out[AGENCY_RUN_POLICY] = carriers.policy.policyJson;
    if (carriers.policy.interactive) {
      out[AGENCY_RUN_POLICY_INTERACTIVE] = AGENCY_RUN_POLICY_INTERACTIVE_ON;
    }
    if (carriers.policy.waitForResponse) {
      out[AGENCY_RUN_POLICY_WAIT] = AGENCY_CARRIER_ON;
    }
  }
  if (carriers.budget?.maxCost !== undefined) {
    out[AGENCY_MAX_COST] = carriers.budget.maxCost;
  }
  if (carriers.budget?.maxTime !== undefined) {
    out[AGENCY_MAX_TIME] = carriers.budget.maxTime;
  }
  if (carriers.resume !== undefined) {
    out[AGENCY_RESUME_FILE] = carriers.resume.checkpointFile;
    out[AGENCY_RESUME_OVERRIDES] = carriers.resume.overridesJson;
    if (carriers.resume.editsJson !== "[]") {
      out[AGENCY_RESUME_EDITS] = carriers.resume.editsJson;
    }
    if (carriers.resume.force) {
      out[AGENCY_RESUME_FORCE] = AGENCY_CARRIER_ON;
    }
  }
  return out;
}
