import { describe, expect, it } from "bun:test";
import { trimPatchContext } from "@pierre/diffs";

import { contentsMatchPatch, diffChanges, diffFindLines } from "./repoDiffFind.ts";

const MONEY = [
  "diff --git a/src/money.ts b/src/money.ts",
  "index 3f1c2aa..9b7d410 100644",
  "--- a/src/money.ts",
  "+++ b/src/money.ts",
  "@@ -1,5 +1,6 @@",
  " export type Cents = number;",
  " ",
  " export function toCents(amount: number): Cents {",
  "-  return amount * 100;",
  "+  const scaled = Math.abs(amount) * 100;",
  "+  return Math.sign(amount) * scaled;",
  " }",
  "",
].join("\n");

describe("changes in a diff", () => {
  it("counts a run of removed and added lines as one change, each hunk's runs apart", () => {
    const patch = [
      "diff --git a/a.ts b/a.ts",
      "--- a/a.ts",
      "+++ b/a.ts",
      "@@ -1,6 +1,6 @@",
      "-first",
      "+first!",
      " two",
      " three",
      "+inserted",
      " four",
      "-five",
      " six",
      "@@ -40,2 +40,3 @@",
      " forty",
      "+forty-one",
      " forty-two",
      "",
    ].join("\n");
    expect(diffChanges(diffFindLines(patch)).map((line) => `${line.kind} ${line.side}:${line.line}`)).toEqual([
      "deletion old:1",
      "addition new:4",
      "deletion old:5",
      "addition new:41",
    ]);
    expect(diffChanges(diffFindLines(null))).toEqual([]);
  });
});

describe("whole files against their patch", () => {
  const old = "export type Cents = number;\n\nexport function toCents(amount: number): Cents {\n  return amount * 100;\n}\n";
  const next = "export type Cents = number;\n\nexport function toCents(amount: number): Cents {\n  const scaled = Math.abs(amount) * 100;\n  return Math.sign(amount) * scaled;\n}\n";
  const lines = diffFindLines(MONEY);

  it("takes the files the patch was read from, with CRLF endings too", () => {
    expect(contentsMatchPatch(lines, old, next)).toBe(true);
    expect(contentsMatchPatch(lines, old.replaceAll("\n", "\r\n"), next.replaceAll("\n", "\r\n"))).toBe(true);
  });

  it("refuses a file edited, shifted or cut since the patch", () => {
    expect(contentsMatchPatch(lines, old, next.replace("return Math.sign", "return Math.trunc"))).toBe(false);
    expect(contentsMatchPatch(lines, old, `// a line added above\n${next}`)).toBe(false);
    expect(contentsMatchPatch(lines, old.replace("return amount * 100;", "return amount * 999;"), next)).toBe(false);
    expect(contentsMatchPatch(lines, old, "export type Cents = number;\n")).toBe(false);
  });

  it("refuses a file changed between, before or after the hunks, where the rows are collapsed", () => {
    const base = Array.from({ length: 40 }, (_, index) => `line ${index + 1}`);
    const edited = base.map((line, index) => (index === 4 ? "line five" : line));
    const patch = [
      "diff --git a/a.txt b/a.txt", "--- a/a.txt", "+++ b/a.txt",
      "@@ -2,7 +2,7 @@", " line 2", " line 3", " line 4", "-line 5", "+line five", " line 6", " line 7", " line 8", "",
    ].join("\n");
    const hunkLines = diffFindLines(patch);
    const text = (rows: string[]) => `${rows.join("\n")}\n`;
    expect(contentsMatchPatch(hunkLines, text(base), text(edited))).toBe(true);
    // the reviewer's cases: line 35 edited, a line appended after the final hunk, the old side's line 1 changed
    expect(contentsMatchPatch(hunkLines, text(base), text(edited.map((line, index) => (index === 34 ? "line 35 changed" : line))))).toBe(false);
    expect(contentsMatchPatch(hunkLines, text(base), text([...edited, "appended"]))).toBe(false);
    expect(contentsMatchPatch(hunkLines, text(["first", ...base.slice(1)]), text(edited))).toBe(false);
    // a line between two hunks
    const two = [
      "diff --git a/a.txt b/a.txt", "--- a/a.txt", "+++ b/a.txt",
      "@@ -4,3 +4,3 @@", " line 4", "-line 5", "+line five", " line 6",
      "@@ -30,3 +30,4 @@", " line 30", "+inserted", " line 31", " line 32", "",
    ].join("\n");
    const twice = [...edited.slice(0, 30), "inserted", ...edited.slice(30)];
    expect(contentsMatchPatch(diffFindLines(two), text(base), text(twice))).toBe(true);
    expect(contentsMatchPatch(diffFindLines(two), text(base), text(twice.map((line, index) => (index === 19 ? "line 20 changed" : line))))).toBe(false);
    // only the final newline differs: no change to show
    expect(contentsMatchPatch(hunkLines, text(base), edited.join("\n"))).toBe(true);
  });

  it("takes a new file and a deleted one against their one side", () => {
    const added = ["diff --git a/n.txt b/n.txt", "new file mode 100644", "--- /dev/null", "+++ b/n.txt", "@@ -0,0 +1,2 @@", "+one", "+two", ""].join("\n");
    expect(contentsMatchPatch(diffFindLines(added), "", "one\ntwo\n")).toBe(true);
    expect(contentsMatchPatch(diffFindLines(added), "", "one\ntwo\nthree\n")).toBe(false);
  });
});
