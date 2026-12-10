// `agency logs export`'s own flags, turned into `logsExport`'s options.
// The command is a row in `lib/cli/logsQuery/register.ts`.
import { DEFAULT_SERVICE_NAME, logsExport } from "@/logsQuery/export.js";
import { refusal, type QueryDeps, type QueryResult } from "@/logsQuery/shared.js";
import type { ExportDeps } from "@/otel/exportLog.js";
import type { TraceSelectionFlags } from "@/runDirectory/traceSelection.js";

type Parsed<T> = { value: T } | { error: string };

/** A flag's values, as commander gives a repeatable flag. */
type FlagValue = string | boolean | string[] | undefined;

export type ExportCommandDeps = QueryDeps &
  ExportDeps & { env: Record<string, string | undefined> };

export const EXPORT_OPTIONS = [
  {
    flags: "--endpoint <url>",
    description: "Where to send: the full URL, such as https://host/v1/traces",
  },
  {
    flags: "--header <name=value>",
    description: "A header to send, such as Authorization=Bearer …; repeat for more",
    repeatable: true,
  },
  {
    flags: "--header-env <name=VARIABLE>",
    description:
      "A header whose value is in an environment variable, so a key stays out of shell history; repeat for more",
    repeatable: true,
  },
  { flags: "--no-content", description: "Send no prompts, replies, tool arguments or results" },
  {
    flags: "--service-name <name>",
    description: `The service name the traces carry (default ${DEFAULT_SERVICE_NAME})`,
  },
  { flags: "--dry-run", description: "Print the OTLP requests as JSON instead of sending them" },
];

function listOf(value: FlagValue): string[] {
  return Array.isArray(value) ? value : typeof value === "string" ? [value] : [];
}

function split(flag: string, text: string): Parsed<[string, string]> {
  const at = text.indexOf("=");
  if (at <= 0) {
    return { error: `${flag} needs name=value, not "${text}"` };
  }
  return { value: [text.slice(0, at).trim(), text.slice(at + 1)] };
}

/** The headers `--header` and `--header-env` name, or why not. */
export function headersFrom(args: {
  header: string[];
  headerEnv: string[];
  env: Record<string, string | undefined>;
}): Parsed<Record<string, string>> {
  const headers: Record<string, string> = {};
  for (const text of args.header) {
    const parsed = split("--header", text);
    if ("error" in parsed) {
      return parsed;
    }
    headers[parsed.value[0]] = parsed.value[1];
  }
  for (const text of args.headerEnv) {
    const parsed = split("--header-env", text);
    if ("error" in parsed) {
      return parsed;
    }
    const [name, variable] = parsed.value;
    const value = args.env[variable.trim()];
    if (value === undefined || value === "") {
      return {
        error: `--header-env ${name}: the environment variable ${variable.trim()} is not set`,
      };
    }
    headers[name] = value;
  }
  return { value: headers };
}

export function runExport(
  common: TraceSelectionFlags & { log?: string; json: boolean },
  own: Record<string, FlagValue>,
  deps: ExportCommandDeps,
): Promise<QueryResult> {
  const headers = headersFrom({
    header: listOf(own.header),
    headerEnv: listOf(own.headerEnv),
    env: deps.env,
  });
  if ("error" in headers) {
    return Promise.resolve(refusal(headers.error));
  }
  const serviceName = typeof own.serviceName === "string" ? own.serviceName : DEFAULT_SERVICE_NAME;
  return logsExport(
    {
      ...common,
      endpoint: typeof own.endpoint === "string" ? own.endpoint : undefined,
      headers: headers.value,
      content: own.content === false ? "none" : "full",
      serviceName,
      dryRun: own.dryRun === true,
    },
    deps,
  );
}
