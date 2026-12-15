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

/** True when the text names a search program where a command can start. A
 *  script typed into the line counts, since its lines look like commands. */
export function _textRunsSearch(source: string): boolean {
  return RUNS_SEARCH.test(source);
}
