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
 *  environment, else why it has no rule. The code in a string
 *  interpolation, `"\(.title)"`, is checked as the rest is. The `#` check
 *  reads the whole text, interpolations included. */
export function _jqProblem(expression: string): string {
  if (expression.includes("#")) {
    return "a --jq expression with a `#` (a comment) has no rule";
  }
  return codeProblem(expression);
}

/** Why the code of an expression, or of an interpolation in it, has no
 *  rule, or "". */
function codeProblem(expression: string): string {
  const parts = splitStrings(expression);
  if (parts === null) {
    return "a --jq expression with an unclosed string or interpolation has no rule";
  }
  for (const match of parts.code.matchAll(NAME)) {
    const problem = nameProblem(parts.code, match[0], match.index ?? 0);
    if (problem !== "") {
      return problem;
    }
  }
  const problems = parts.interpolations.map(codeProblem).filter((problem) => problem !== "");
  return problems[0] ?? "";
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

/** An expression split at its strings: the code with every string's text
 *  taken out (`"a b"` becomes `""`), so a name inside a string is not read
 *  as a call, and the code of each interpolation in those strings. */
type JqParts = {
  code: string;
  interpolations: string[];
};

/** A string read from just after its opening quote: the index of its
 *  closing quote, and the code of each interpolation in it. */
type JqString = {
  end: number;
  interpolations: string[];
};

/** `expression` split at its strings. null when a string or an
 *  interpolation is never closed. */
function splitStrings(expression: string): JqParts | null {
  let code = "";
  const interpolations: string[] = [];
  let index = 0;
  while (index < expression.length) {
    if (expression[index] !== '"') {
      code += expression[index];
      index++;
      continue;
    }
    const string = readString(expression, index + 1);
    if (string === null) {
      return null;
    }
    code += '""';
    interpolations.push(...string.interpolations);
    index = string.end + 1;
  }
  return { code, interpolations };
}

/** The string whose text starts at `start`. A backslash and the character
 *  after it are one escape, so `"\\(.a)"` is a backslash and then text,
 *  and only `\(` opens an interpolation: `"\\\(.a)"` is a backslash and
 *  then one. null when the string or an interpolation never closes. */
function readString(expression: string, start: number): JqString | null {
  const interpolations: string[] = [];
  let index = start;
  while (index < expression.length) {
    const character = expression[index];
    if (character === '"') {
      return { end: index, interpolations };
    }
    if (character === "\\" && expression[index + 1] === "(") {
      const close = interpolationEnd(expression, index + 2);
      if (close === null) {
        return null;
      }
      interpolations.push(expression.slice(index + 2, close));
      index = close + 1;
      continue;
    }
    index += character === "\\" ? 2 : 1;
  }
  return null;
}

/** The index of the `)` that closes an interpolation whose code starts at
 *  `start`: the parentheses in the code are balanced, and a string in it
 *  is stepped over whole. null when it never closes. */
function interpolationEnd(expression: string, start: number): number | null {
  let depth = 0;
  let index = start;
  while (index < expression.length) {
    const character = expression[index];
    if (character === '"') {
      const string = readString(expression, index + 1);
      if (string === null) {
        return null;
      }
      index = string.end + 1;
      continue;
    }
    if (character === ")" && depth === 0) {
      return index;
    }
    if (character === "(") {
      depth++;
    } else if (character === ")") {
      depth--;
    }
    index++;
  }
  return null;
}
