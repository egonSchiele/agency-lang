// Whether a shell line the bash parser cannot read runs a search program.
// Such a line has no words to look at, only its text.

const SEARCH_PROGRAM = "(?:grep|egrep|fgrep|zgrep|rg|ag|ack)";

/** Where a command can start: the start of the text or a line, after an
 *  operator, a substitution, or a word that runs the command after it. */
const COMMAND_START = [
  "^",
  "[;&|({\\n`]",
  "(?:^|\\s)(?:do|then|else|if|elif|while|until|time|command|exec|sudo|env|nohup|!)\\s",
  "(?:^|[\\s;&|])xargs(?:\\s+-\\S+(?:\\s+(?:\\d+|\\{\\}))?)*\\s",
  "-exec(?:dir)?\\s",
].join("|");

/** What may come before the program: assignments, a `\`, and a folder. */
const PREFIX = "\\s*(?:\\w+=\\S*\\s+)*\\\\?(?:[\\w.~-]*\\/)*";

const GIT_GREP = "git\\s+(?:-C\\s+\\S+\\s+)?grep";

const RUNS_SEARCH = new RegExp(
  `(?:${COMMAND_START})${PREFIX}(?:${SEARCH_PROGRAM}|${GIT_GREP})(?=\\s|$)`,
);

/** A heredoc whose delimiter is quoted: `<<'EOF'`, `<<-"EOF"`, `<<\EOF`. */
const QUOTED_HEREDOC = /<<-?\s*(?:'([^'\n]+)'|"([^"\n]+)"|\\([^\s;&|()<>]+))/g;

/** True when the text names a search program where a command can start. */
export function _textRunsSearch(source: string): boolean {
  return RUNS_SEARCH.test(withoutQuotedHeredocs(source));
}

/** The text without the body of each heredoc bash reads as plain text. It
 *  is most often a commit message or a PR body, and one that mentions grep
 *  runs nothing. An unquoted heredoc stays: bash runs the `$(...)` in it. */
function withoutQuotedHeredocs(source: string): string {
  const kept: string[] = [];
  let open: string[] = [];
  for (const line of source.split("\n")) {
    if (open.length > 0) {
      // Bodies come in the order their heredocs were opened. `<<-` allows
      // tabs before the end line.
      if (line.replace(/^\t+/, "") === open[0]) open = open.slice(1);
      continue;
    }
    kept.push(line);
    open = [...line.matchAll(QUOTED_HEREDOC)].map((match) => match[1] ?? match[2] ?? match[3]);
  }
  return kept.join("\n");
}
