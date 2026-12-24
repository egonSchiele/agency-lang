import { describe, expect, it } from "vitest";
import {
  blankWordlessLines,
  hasWords,
  joinClosers,
  MAX_CHUNK_CHARS,
  sentenceWindows,
  splitToFit,
} from "../src/textChunks.js";

describe("splitToFit", () => {
  it("leaves a short sentence whole", () => {
    expect(splitToFit("The build finished.")).toEqual(["The build finished."]);
  });

  it("splits a long sentence with no commas at spaces, keeping every word", () => {
    const sentence = Array.from({ length: 120 }, (_, index) => `word${index}`).join(" ");
    const pieces = splitToFit(sentence);

    expect(sentence.length).toBeGreaterThan(MAX_CHUNK_CHARS * 2);
    expect(pieces.every((piece) => piece.length <= MAX_CHUNK_CHARS)).toBe(true);
    expect(pieces.join(" ")).toBe(sentence);
  });

  it("splits at commas before spaces", () => {
    const clause = "a".repeat(40) + " " + "b".repeat(40);
    const sentence = [clause, clause, clause, clause].join(", ") + ".";
    const pieces = splitToFit(sentence, 170);

    expect(pieces).toEqual([`${clause}, ${clause},`, `${clause}, ${clause}.`]);
  });

  it("cuts a word longer than the limit", () => {
    expect(splitToFit(`${"a".repeat(25)} end.`, 10)).toEqual([
      "a".repeat(10),
      "a".repeat(10),
      "aaaaa end.",
    ]);
  });
});

describe("sentenceWindows", () => {
  it("breaks between sentences and keeps each window under the limit", () => {
    const sentence = "This sentence is exactly forty chars ok.";
    const text = Array.from({ length: 10 }, () => sentence).join(" ");
    const windows = sentenceWindows(text, 100);

    expect(windows).toEqual(Array.from({ length: 5 }, () => `${sentence} ${sentence}`));
  });
});

describe("joinClosers", () => {
  it("gives a closing mark back to the sentence it ends", () => {
    for (const mark of ["”", "’", '"', "'", ")", "]", "’”", '")']) {
      expect(joinClosers(["What?!", `${mark} she said.`])).toEqual([`What?!${mark} she said.`]);
      expect(joinClosers(["What?!", mark])).toEqual([`What?!${mark}`]);
      for (const next of [", she said.", "; then", ": then", ". Then"]) {
        expect(joinClosers(["What?!", mark + next])).toEqual([`What?!${mark}${next}`]);
      }
    }
  });

  it("leaves a mark that opens a word where it is", () => {
    for (const next of ['"Never," he said.', "'Never,' he said.", "’Twas him.", "’90s music.", '"...no."', '"…no."', '"—no."']) {
      expect(joinClosers(["Stop?!", next])).toEqual(["Stop?!", next]);
    }
  });

  it("keeps a mark that has nothing before it", () => {
    expect(joinClosers(["” she said."])).toEqual(["” she said."]);
  });

  it("takes a dash after a curly quote or a bracket as the same sentence", () => {
    for (const mark of ["”", "’", ")", "]", "’”", ")”", '”"']) {
      for (const dash of ["—", "–"]) {
        const next = `${mark}${dash}she gasped`;
        expect(joinClosers(["What?!", next])).toEqual([`What?!${next}`]);
      }
    }
  });
});

describe("hasWords", () => {
  it("is true for letters and digits in any script", () => {
    expect(["a", "7", "é", "…and", "日本"].map(hasWords)).toEqual([true, true, true, true, true]);
  });

  it("is false for punctuation and spaces", () => {
    expect(["…", "—", "•", "* * *", "?!”", ""].some(hasWords)).toBe(false);
  });
});

describe("blankWordlessLines", () => {
  it("empties a line with no words, and changes nothing else", () => {
    expect(blankWordlessLines("One.\n\n* * *\r\n\n- two\n")).toBe("One.\n\n\n\n- two\n");
  });
});
