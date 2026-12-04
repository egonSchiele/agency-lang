// The check on a `gh --jq` expression. gh runs it with gojq, and jq can
// read the environment (`env.GITHUB_TOKEN`, `$ENV`), so an approved gh read
// could print any variable with no std::env question. A denylist of `env`
// would be a denylist over a small language, so this is an allowlist: every
// name the expression calls must be a builtin that only shapes the data it
// is given. An expression it can't read with certainty has no rule.

/** jq builtins and keywords that read nothing but their input. Left out on
 *  purpose: `env`, `$ENV`, `input_filename`, `$__loc__`, `builtins`,
 *  `get_search_list`, `def`, `import`, `include`, and anything not listed. */
const SAFE_JQ_NAMES: string[] = [
  // keywords
  "and",
  "or",
  "not",
  "if",
  "then",
  "elif",
  "else",
  "end",
  "as",
  "reduce",
  "foreach",
  "try",
  "catch",
  "true",
  "false",
  "null",
  "empty",
  "error",
  // paths and structure
  "length",
  "utf8bytelength",
  "keys",
  "keys_unsorted",
  "values",
  "has",
  "in",
  "inside",
  "contains",
  "map",
  "map_values",
  "path",
  "paths",
  "leaf_paths",
  "getpath",
  "del",
  "to_entries",
  "from_entries",
  "with_entries",
  "select",
  "recurse",
  "first",
  "last",
  "nth",
  "limit",
  "until",
  "while",
  "repeat",
  "range",
  "add",
  "any",
  "all",
  "flatten",
  "reverse",
  "sort",
  "sort_by",
  "group_by",
  "unique",
  "unique_by",
  "min",
  "max",
  "min_by",
  "max_by",
  "indices",
  "index",
  "rindex",
  "transpose",
  "walk",
  "combinations",
  "splits",
  "tostream",
  "fromstream",
  "truncate_stream",
  "type",
  "arrays",
  "objects",
  "iterables",
  "booleans",
  "numbers",
  "strings",
  "nulls",
  "scalars",
  "abs",
  "toarray",
  // numbers, strings and dates
  "floor",
  "ceil",
  "round",
  "sqrt",
  "pow",
  "log",
  "tostring",
  "tonumber",
  "infinite",
  "nan",
  "isinfinite",
  "isnan",
  "isnormal",
  "startswith",
  "endswith",
  "ltrimstr",
  "rtrimstr",
  "trim",
  "ltrim",
  "rtrim",
  "explode",
  "implode",
  "split",
  "join",
  "ascii_downcase",
  "ascii_upcase",
  "ascii",
  "test",
  "match",
  "capture",
  "scan",
  "sub",
  "gsub",
  "tojson",
  "fromjson",
  "todate",
  "fromdate",
  "todateiso8601",
  "fromdateiso8601",
  "dateadd",
  "datesub",
  "date",
  "now",
  "mktime",
  "gmtime",
  "localtime",
  "strftime",
  "strptime",
];

/** The `@` formats, which only write their input as text. */
const SAFE_JQ_FORMATS: string[] = [
  "text",
  "json",
  "html",
  "uri",
  "csv",
  "tsv",
  "sh",
  "base64",
  "base64d",
  "base32",
  "base32d",
];

const NAME = /[A-Za-z_][A-Za-z0-9_]*/g;

/** "" when gh may run `expression` with no question about the
 *  environment, else why it has no rule. */
export function _jqProblem(expression: string): string {
  if (expression.includes("#")) {
    return "a --jq expression with a `#` (a comment) has no rule";
  }
  if (expression.includes("\\(")) {
    return "a --jq expression with string interpolation has no rule";
  }
  const code = withoutStrings(expression);
  if (code === null) {
    return "a --jq expression with an unclosed string has no rule";
  }
  for (const match of code.matchAll(NAME)) {
    const problem = nameProblem(code, match[0], match.index ?? 0);
    if (problem !== "") {
      return problem;
    }
  }
  return "";
}

/** Why one name in the code has no rule, or "". */
function nameProblem(code: string, name: string, at: number): string {
  const before = at > 0 ? code[at - 1] : "";
  if (/[0-9A-Za-z_]/.test(before)) {
    // The tail of a number (`1e3`) or of a longer name already read.
    return "";
  }
  if (before === ".") {
    // A field: `.title`, `.files[].path`.
    return "";
  }
  if (before === "$") {
    return name === "ENV" || name.startsWith("__") ? `\`$${name}\` reads outside the data` : "";
  }
  if (before === "@") {
    return SAFE_JQ_FORMATS.includes(name) ? "" : `\`@${name}\` is not a jq format with a rule`;
  }
  if (isObjectKey(code, at, name.length)) {
    return "";
  }
  return SAFE_JQ_NAMES.includes(name) ? "" : `\`${name}\` is not a jq builtin with a rule`;
}

/** Whether the name at `at` is a key in an object being built: `{title:
 *  .title}` or the shorthand `{title, url}`, which reads the field. Inside
 *  `{ }`, right after `{` or `,`, and followed by `:`, `,` or `}`. */
function isObjectKey(code: string, at: number, length: number): boolean {
  if (innermostOpen(code, at) !== "{") {
    return false;
  }
  const before = code.slice(0, at).trimEnd();
  const after = code.slice(at + length).trimStart();
  const opens = before.endsWith("{") || before.endsWith(",");
  const closes =
    (after.startsWith(":") && !after.startsWith("::")) ||
    after.startsWith(",") ||
    after.startsWith("}");
  return opens && closes;
}

/** The innermost bracket open at `at`: `{`, `[`, `(`, or "" for none. */
function innermostOpen(code: string, at: number): string {
  const stack: string[] = [];
  const pairs: Record<string, string> = { "}": "{", "]": "[", ")": "(" };
  for (const character of code.slice(0, at)) {
    if (character === "{" || character === "[" || character === "(") {
      stack.push(character);
    } else if (pairs[character] !== undefined && stack[stack.length - 1] === pairs[character]) {
      stack.pop();
    }
  }
  return stack[stack.length - 1] ?? "";
}

/** The expression with every string's text taken out (`"a b"` becomes
 *  `""`), so a name inside a string is not read as a call. null when a
 *  string is never closed. */
function withoutStrings(expression: string): string | null {
  let out = "";
  let inString = false;
  for (let index = 0; index < expression.length; index++) {
    const character = expression[index];
    if (!inString) {
      out += character;
      inString = character === '"';
      continue;
    }
    if (character === "\\") {
      index++;
      continue;
    }
    if (character === '"') {
      out += character;
      inString = false;
    }
  }
  return inString ? null : out;
}
