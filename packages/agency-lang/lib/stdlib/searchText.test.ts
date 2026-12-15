import { describe, it, expect } from "vitest";
import { _textRunsSearch } from "./searchText.js";

// Lines the bash parser cannot read, so only their text says what they run.
describe("_textRunsSearch", () => {
  it.each([
    "for f in a b; do grep -n $f package.json; done",
    "if grep -q foo package.json; then echo y; fi",
    "grep -rn foo lib --include=*.{ts,tsx}",
    "\\grep -rn foo lib",
    "time grep -rn foo lib",
    "diff <(grep foo a) <(grep foo b)",
    'D=$(ls -d lib); grep -rn "foo" $D',
    "D=$(ls -d lib)\ngrep -rn foo $D",
    "X=$(rg -l foo lib)",
    "find lib -exec grep -l foo {} \\;",
    "git ls-files | xargs -n 1 grep foo; for x in a; do :; done",
    "LC_ALL=C grep foo a; for x in a; do :; done",
    "for d in a b; do git -C $d grep foo; done",
    "for d in a b; do /usr/bin/grep foo $d; done",
    "cat <<'EOF' > notes.md\nhello\nEOF\ngrep hello notes.md",
    "cat <<EOF\n$(grep foo a.txt)\nEOF",
  ])("finds the search in %j", (line) => {
    expect(_textRunsSearch(line)).toBe(true);
  });

  it.each([
    "for f in a b; do cp $f out/; done",
    'for f in a b; do git commit -m "fix grep in $f"; done',
    "for p in rg ag; do brew install $p; done",
    "for p in a; do man grep; which rg; done",
    "for d in a; do cd ag && ls; done",
    "for d in a; do ls ./grep; done",
    // The body of a quoted heredoc is text: a commit message or a PR body.
    `git commit -m "$(cat <<'EOF'\nFix search\n\nRun \`grep -rn foo lib\` to check.\nEOF\n)"`,
    `git commit -m "$(cat <<'EOF'\nFix search (grep now works)\nEOF\n)"`,
    `gh pr create --body "$(cat <<"BODY"\ngrep is faster\nBODY\n)"`,
    "cat <<-\\END > notes.md\n\tgrep foo\n\tEND",
    "cat <<'A' <<'B'\ngrep a\nA\ngrep b\nB",
    "cat <<'EOF'\ngrep in a body that never ends",
  ])("finds none in %j", (line) => {
    expect(_textRunsSearch(line)).toBe(false);
  });
});
