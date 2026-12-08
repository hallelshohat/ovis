import { expect, test } from "bun:test";
import { bashCall, commandSegments, heredocLanguage, outputBody, type CommandSegment } from "./bashCall.ts";

function joined(segments: CommandSegment[]): string {
  return segments.map((segment) => segment.kind === "shell" ? segment.text : segment.body).join("\n");
}

test("reads a Bash call's command and labels", () => {
  expect(bashCall({ name: "Bash", input: '{"command":"ls -la","description":"List files","timeout":300000,"run_in_background":true}' }))
    .toEqual({ command: "ls -la", description: "List files", timeoutMs: 300000, background: true });
  expect(bashCall({ name: "exec_command", input: '{"cmd":"pwd","timeout_ms":5000}' }))
    .toEqual({ command: "pwd", description: null, timeoutMs: 5000, background: false });
});

test("leaves calls it cannot read to the plain view", () => {
  expect(bashCall({ name: "Read", input: '{"command":"x"}' })).toBeNull();
  expect(bashCall({ name: "Bash", input: "not json" })).toBeNull();
  expect(bashCall({ name: "Bash", input: '{"command":3}' })).toBeNull();
  expect(bashCall({ name: "Bash", input: '{"command":["ls"]}' })).toBeNull();
  expect(bashCall({ name: "Bash", input: '{"command":"ls"}', arguments_omitted: true })).toBeNull();
});

const HEREDOC = "gh pr view 66 --json body\npython3 - <<'EOF'\nimport json\nprint(1)\nEOF\necho done";

const CASES = [
  HEREDOC,
  'echo "a << b" && echo $((1<<2))',
  "cat <<EOF\nno end",
  "cat <<-EOF > a.yaml\n\tkey: 1\n\tEOF",
  "cat <<A <<B\none\nA\ntwo\nB\nls",
  "grep x <<< \"$v\"",
  "cat <<EOF\nEOF",
  "cat <<EOF\n\nEOF\n",
  "",
];

test("splits a heredoc body from the shell text around it", () => {
  expect(commandSegments(HEREDOC)).toEqual([
    { kind: "shell", text: "gh pr view 66 --json body\npython3 - <<'EOF'" },
    { kind: "heredoc", body: "import json\nprint(1)", terminator: "EOF", language: "python" },
    { kind: "shell", text: "EOF\necho done" },
  ]);
});

test("finds no heredoc in a string, an arithmetic shift or a here-string", () => {
  expect(commandSegments('echo "a << b" && echo $((1<<2))')).toEqual([{ kind: "shell", text: 'echo "a << b" && echo $((1<<2))' }]);
  expect(commandSegments("grep x <<< \"$v\"")).toEqual([{ kind: "shell", text: "grep x <<< \"$v\"" }]);
});

test("keeps a heredoc with no terminator as shell text", () => {
  expect(commandSegments("cat <<EOF\nno end")).toEqual([{ kind: "shell", text: "cat <<EOF\nno end" }]);
});

test("matches a <<- terminator after its leading tabs and guesses the language from the target file", () => {
  expect(commandSegments("cat <<-EOF > a.yaml\n\tkey: 1\n\tEOF")).toEqual([
    { kind: "shell", text: "cat <<-EOF > a.yaml" },
    { kind: "heredoc", body: "\tkey: 1", terminator: "EOF", language: "yaml" },
    { kind: "shell", text: "\tEOF" },
  ]);
});

test("reads two heredocs on one line in order", () => {
  expect(commandSegments("cat <<A <<B\none\nA\ntwo\nB\nls")).toEqual([
    { kind: "shell", text: "cat <<A <<B" },
    { kind: "heredoc", body: "one", terminator: "A", language: null },
    { kind: "shell", text: "A" },
    { kind: "heredoc", body: "two", terminator: "B", language: null },
    { kind: "shell", text: "B\nls" },
  ]);
});

test("joining the segments gives the command back", () => {
  for (const command of CASES) expect(joined(commandSegments(command))).toBe(command);
});

test("guesses a heredoc's language from its program", () => {
  expect(heredocLanguage("gh pr view 66 --jq .body | python3.12 - <<'EOF'")).toBe("python");
  expect(heredocLanguage("node <<EOF")).toBe("js");
  expect(heredocLanguage("sqlite3 db.sqlite <<SQL")).toBe("sql");
  expect(heredocLanguage("cat > ~/x/config.json <<EOF")).toBe("json");
  expect(heredocLanguage("tee -a notes.md <<EOF")).toBe("markdown");
  expect(heredocLanguage("cat <<EOF")).toBeNull();
});

test("drops the Exit code head line from output", () => {
  expect(outputBody("Exit code 1\nboom")).toBe("boom");
  expect(outputBody("ok")).toBe("ok");
});
