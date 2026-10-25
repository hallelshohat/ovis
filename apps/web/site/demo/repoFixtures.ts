/** The demo repository's diff, branches and pull request. */
import type { RepoBranchComparison, RepoDiffFile, RepoDiffRefs } from "../../../../packages/protocol/protocol.ts";
import type { PullRequestView } from "../../../../packages/protocol/pull-request.ts";

export const DEMO_FILES = ["src/routes/payments.ts", "src/lib/idempotency.ts", "src/metrics.ts", "src/pages/Reports.tsx", "src/money.ts", "src/money.test.ts", "package.json", "README.md"];

export const DEMO_DIFF_LIMITS = { max_files: 2000, max_list_bytes: 2 * 1024 * 1024, max_patch_bytes: 1024 * 1024, context_lines: 3 };
export const DEMO_DIFF: { file: RepoDiffFile; patch: string | null }[] = [
  { file: { path: "docs/checkout-flow.png", old_path: null, status: "modified", additions: null, deletions: null, binary: true }, patch: null },
  { file: { path: "src/lib/idempotency.ts", old_path: "src/idempotency.ts", status: "renamed", additions: 0, deletions: 0, binary: false }, patch: [
    "diff --git a/src/idempotency.ts b/src/lib/idempotency.ts",
    "similarity index 100%",
    "rename from src/idempotency.ts",
    "rename to src/lib/idempotency.ts",
    "",
  ].join("\n") },
  { file: { path: "src/money.test.ts", old_path: null, status: "untracked", additions: null, deletions: null, binary: false }, patch: [
    "diff --git a/src/money.test.ts b/src/money.test.ts",
    "new file mode 100644",
    "index 0000000..5d2e8c1",
    "--- /dev/null",
    "+++ b/src/money.test.ts",
    "@@ -0,0 +1,6 @@",
    "+import { expect, it } from \"bun:test\";",
    "+import { toCents } from \"./money.ts\";",
    "+",
    "+it(\"rounds half a cent away from zero\", () => {",
    "+  expect(toCents(10.075)).toBe(1008);",
    "+});",
    "",
  ].join("\n") },
  { file: { path: "src/money.ts", old_path: null, status: "modified", additions: 4, deletions: 1, binary: false }, patch: [
    "diff --git a/src/money.ts b/src/money.ts",
    "index 3f1c2aa..9b7d410 100644",
    "--- a/src/money.ts",
    "+++ b/src/money.ts",
    "@@ -1,8 +1,11 @@",
    " export type Cents = number;",
    " ",
    "+/** Rounds half away from zero, so 10.075 is 1008 cents and not 1007. */",
    " export function toCents(amount: number): Cents {",
    "-  return amount * 100;",
    "+  const scaled = Math.abs(amount) * 100;",
    "+  const rounded = Math.round(scaled + Number.EPSILON * scaled);",
    "+  return Math.sign(amount) * rounded;",
    " }",
    " ",
    " export function fromCents(cents: Cents): number {",
    "   return cents / 100;",
    "",
  ].join("\n") },
];

/** What follows the hunk in both sides of the demo's money.ts: the lines a separator expands into. */
const DEMO_MONEY_TAIL = [
  "export function fromCents(cents: Cents): number {",
  "  return cents / 100;",
  "}",
  "",
  "export function formatCents(cents: Cents, currency = \"USD\"): string {",
  "  return new Intl.NumberFormat(\"en-US\", { style: \"currency\", currency }).format(fromCents(cents));",
  "}",
  "",
  "export function sum(values: readonly Cents[]): Cents {",
  "  return values.reduce((total, value) => total + value, 0);",
  "}",
  "",
];
/** The routes' leading lines, above the branch's hunk at line 12. */
const DEMO_PAYMENTS_HEAD = [
  "import { charge } from \"../billing.ts\";",
  "import { lookup, remember } from \"../lib/idempotency.ts\";",
  "import type { Payment, PaymentRequest } from \"../types.ts\";",
  "",
  "/**",
  " * POST /payments. A client that retries with the same Idempotency-Key",
  " * gets the first response back, never a second charge.",
  " */",
  "",
  "",
  "export async function createPayment(request: PaymentRequest): Promise<Payment> {",
];
const DEMO_PAYMENTS_TAIL = ["export async function refund(id: string): Promise<void> {", "  await charge({ refund: id });", "}", ""];

/**
 * Both whole sides of the demo files a separator can expand (GET /api/workspace/diff/contents), each
 * the patch's own lines with what lies around its hunk.
 */
export const DEMO_CONTENTS: Record<string, { old: string; new: string }> = {
  "src/money.ts": {
    old: ["export type Cents = number;", "", "export function toCents(amount: number): Cents {", "  return amount * 100;", "}", "", ...DEMO_MONEY_TAIL].join("\n"),
    new: ["export type Cents = number;", "", "/** Rounds half away from zero, so 10.075 is 1008 cents and not 1007. */", "export function toCents(amount: number): Cents {", "  const scaled = Math.abs(amount) * 100;", "  const rounded = Math.round(scaled + Number.EPSILON * scaled);", "  return Math.sign(amount) * rounded;", "}", "", ...DEMO_MONEY_TAIL].join("\n"),
  },
  "src/routes/payments.ts": {
    old: [...DEMO_PAYMENTS_HEAD, "  const key = request.headers.get(\"idempotency-key\");", "  return charge(request.body);", "}", "", ...DEMO_PAYMENTS_TAIL].join("\n"),
    new: [...DEMO_PAYMENTS_HEAD, "  const key = request.headers.get(\"idempotency-key\");", "  if (key === null) return charge(request.body);", "  const earlier = await lookup(key);", "  return earlier ?? remember(key, await charge(request.body));", "}", "", ...DEMO_PAYMENTS_TAIL].join("\n"),
  },
};



export const DEMO_HEAD = "4f2a9c1d7e3b5a8c6d0e1f2a3b4c5d6e7f8a9b0c";
export const DEMO_MAIN = "7a3e5c19b2d84f06a1c3e5b7d9f1a3c5e7b9d1f3";
/** Merge stays off (a required check failed), as GitHub would keep it. */
export const DEMO_PR: PullRequestView = {
  number: 128,
  title: "Retry webhook deliveries with backoff",
  url: "https://github.com/demo/checkout-api/pull/128",
  state: "open",
  draft: false,
  head_ref: "",
  base_ref: "main",
  head_oid: DEMO_HEAD,
  merge_state: "blocked",
  merge_queue: false,
  mergeable: false,
  merge_method: "squash",
  checks: [
    { name: "test (node 22)", workflow: "CI", state: "fail", url: "https://github.com/demo/checkout-api/actions/runs/7001/job/9003", job_id: "9003" },
    { name: "e2e", workflow: "CI", state: "pending", url: "https://github.com/demo/checkout-api/actions/runs/7001/job/9004", job_id: "9004" },
    { name: "lint", workflow: "CI", state: "pass", url: "https://github.com/demo/checkout-api/actions/runs/7001/job/9001", job_id: "9001" },
    { name: "typecheck", workflow: "CI", state: "pass", url: "https://github.com/demo/checkout-api/actions/runs/7001/job/9002", job_id: "9002" },
  ],
  threads: [
    { path: "src/webhooks/retry.ts", line: 42, outdated: false, author: "mira", body: "Cap the backoff: after eight tries this waits over four minutes between attempts.", comments: 2, url: "https://github.com/demo/checkout-api/pull/128#discussion_r1" },
    { path: "src/webhooks/queue.ts", line: 17, outdated: false, author: "jonas", body: "Can a delivery be retried twice if two workers pick it up?", comments: 1, url: "https://github.com/demo/checkout-api/pull/128#discussion_r2" },
  ],
  threads_truncated: false,
};
export const DEMO_PR_LOG = [
  "> checkout-api@2.4.0 test",
  "> bun test",
  "",
  "src/webhooks/retry.test.ts:",
  "(pass) retries a failed delivery [3.10ms]",
  "(fail) gives up after the last attempt [1.42ms]",
  "  expect(received).toBe(expected)",
  "  Expected: \"failed\"",
  "  Received: \"retrying\"",
  "",
  " 11 pass",
  " 1 fail",
  "error: script \"test\" exited with code 1",
].join("\n");

export const DEMO_REFS: RepoDiffRefs["refs"] = [
  { name: "refs/heads/main", oid: DEMO_MAIN },
  { name: "refs/remotes/origin/main", oid: DEMO_MAIN },
];

export const DEMO_BRANCH_COMPARISON: RepoBranchComparison = { repository_root: "", head_oid: DEMO_HEAD, base_oid: DEMO_MAIN, merge_base_oid: "e5b7d9f1a3c5e7b9d1f37a3e5c19b2d84f06a1c3" };
const DEMO_BRANCH_FILE: RepoDiffFile = { path: "src/routes/payments.ts", old_path: null, status: "modified", additions: 3, deletions: 1, binary: false };
export const DEMO_BRANCH_DIFF: { file: RepoDiffFile; patch: string | null }[] = [
  ...DEMO_DIFF,
  { file: DEMO_BRANCH_FILE, patch: [
    "diff --git a/src/routes/payments.ts b/src/routes/payments.ts",
    "index 1a2b3c4..5d6e7f8 100644",
    "--- a/src/routes/payments.ts",
    "+++ b/src/routes/payments.ts",
    "@@ -12,5 +12,7 @@ export async function createPayment(request: PaymentRequest): Promise<Payment> {",
    "   const key = request.headers.get(\"idempotency-key\");",
    "-  return charge(request.body);",
    "+  if (key === null) return charge(request.body);",
    "+  const earlier = await lookup(key);",
    "+  return earlier ?? remember(key, await charge(request.body));",
    " }",
    " ",
    " export async function refund(id: string): Promise<void> {",
    "",
  ].join("\n") },
].sort((left, right) => (left.file.path < right.file.path ? -1 : 1));
