import { describe, expect, it } from "bun:test";
import { createdPrUrls, creationRecordUrls, type CreationCalls } from "./creation.ts";

const url = "https://github.com/acme/api/pull/3";
const part = { kind: "tool", name: "Bash", summary: "Create PR", input: JSON.stringify({ command: "gh pr create --title 'Fix it' --body-file body.md" }), output: `${url}\n`, state: "ok" } as const;

const { state: _state, ...withoutState } = part;

describe("PR creation evidence", () => {
  it("recognizes successful native Codex PR creation without the Chat renderer", () => {
    const item = { type: "CommandExecution", id: "1", cwd: "/repo", command: ["sh", "-c", "gh pr create --fill"],
      parsed_cmd: [], status: "completed", aggregated_output: url, exit_code: 0 };
    const urls = (command: typeof item) => creationRecordUrls({ value: { type: "event_msg", payload: { type: "item_completed", item: command } }, calls: new Map() });
    expect(urls(item)).toEqual([url]);
    expect(urls({ ...item, exit_code: 1 })).toEqual([]);
    expect(urls({ ...item, status: "in_progress" })).toEqual([]);
  });

  it("accepts a successful create and normalizes its one result URL", () => {
    expect(createdPrUrls({ part })).toEqual([url]);
    expect(createdPrUrls({ part: { ...withoutState, name: "exec_command", input: JSON.stringify({ cmd: "gh pr create --fill\n# execution stamp" }), output: `Process exited with code 0\nFinal output:\n${url}\n` } })).toEqual([url]);
    expect(createdPrUrls({ part: { ...part, input: JSON.stringify({ command: "gh pr create \\\n --title 'Fix header & sidebar' --body-file body.md" }) } })).toEqual([url]);
  });

  it("does not mistake commands, examples or other output for creation", () => {
    for (const command of ["gh pr list --state open", "gh pr view 3", "gh api repos/actions/runner/releases/latest", "echo 'gh pr create'", "cat example.md", "gh pr create --help", "gh pr create --dry-run", "false && gh pr create", "gh pr create; gh pr list", "printf 'example\\ngh pr create'"]) {
      expect(createdPrUrls({ part: { ...part, input: JSON.stringify({ command }) } })).toEqual([]);
    }
    expect(createdPrUrls({ part: { ...part, name: "Read" } })).toEqual([]);
    expect(createdPrUrls({ part: { ...part, output: `A pull request already exists: ${url}` } })).toEqual([]);
    expect(createdPrUrls({ part: { ...part, output: `${url}\nhttps://github.com/acme/api/pull/4` } })).toEqual([]);
  });

  it("requires a completed successful result, not a failed or pending call", () => {
    expect(createdPrUrls({ part: { ...part, error: true } })).toEqual([]);
    expect(createdPrUrls({ part: { ...part, state: "pending" } })).toEqual([]);
    expect(createdPrUrls({ part: { ...part, exit_code: 1 } })).toEqual([]);
    expect(createdPrUrls({ part: { ...withoutState } })).toEqual([]);
    expect(createdPrUrls({ part: { ...withoutState, output: `Process exited with code 1\n${url}` } })).toEqual([]);
  });

  it("accepts literal punctuation in quoted arguments without accepting shell operators", () => {
    for (const title of ["'Fix header & sidebar'", '"Fix header & sidebar"', "'Fix ; | > < $ ` () {}'", '"Fix \\"quoted\\" title; sidebar"', "Fix\\&sidebar", "'Fix\n# heading'", "'Keep --help text'"]) {
      expect(createdPrUrls({ part: { ...part, input: JSON.stringify({ command: `gh pr create --title ${title} --body-file body.md` }) } })).toEqual([url]);
    }
    for (const suffix of ["'Fix header' && gh pr list", "'Fix header' ; echo done", "'Fix header' | cat", "'Fix header' > output", "\"$(cat title)\"", '"`cat title`"', "'unterminated", '"unterminated', "'Fix header'\ngh pr list"]) {
      expect(createdPrUrls({ part: { ...part, input: JSON.stringify({ command: `gh pr create --title ${suffix}` }) } })).toEqual([]);
    }
  });

  it.each(["claude", "codex", "pi"])("pairs %s calls with their own results, ignoring other tools", (provider) => {
    const calls: CreationCalls = new Map();
    const call = ({ id, command }: { id: string; command: string }) => {
      const inputs = {
        claude: { type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id, name: "Bash", input: { command } }] } },
        codex: { type: "response_item", payload: { type: "function_call", call_id: id, name: "exec_command", arguments: JSON.stringify({ cmd: command }) } },
        pi: { type: "message", message: { role: "assistant", content: [{ type: "toolCall", toolCallId: id, toolName: "bash", toolInput: { command } }] } },
      };
      return creationRecordUrls({ value: inputs[provider], calls });
    };
    const result = ({ id, failed = false }: { id: string; failed?: boolean }) => {
      const outputs = {
        claude: { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: url, is_error: failed }] } },
        codex: { type: "response_item", payload: { type: "function_call_output", call_id: id, output: `Process exited with code ${failed ? 1 : 0}\nFinal output:\n${url}` } },
        pi: { type: "message", message: { role: "toolResult", toolCallId: id, content: [{ type: "text", text: url }], isError: failed } },
      };
      return creationRecordUrls({ value: outputs[provider], calls });
    };
    expect(call({ id: "create", command: "gh pr create --fill" })).toEqual([]);
    expect(call({ id: "read", command: "gh pr list" })).toEqual([]);
    expect(result({ id: "read" })).toEqual([]);
    expect(result({ id: "create" })).toEqual([url]);
    expect(result({ id: "create" })).toEqual([]);
    call({ id: "failed", command: "gh pr create --fill" });
    expect(result({ id: "failed", failed: true })).toEqual([]);
    expect(calls.size).toBe(0);
  });
});
