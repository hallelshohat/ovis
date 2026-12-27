import { expect, it } from "bun:test";
import type { BoardTask } from "../../packages/protocol/board-tasks.ts";
import { stackWorktrees } from "./board-stacks.ts";
import type { Workspace } from "../protocol/v1.ts";

// it belongs to a browser: what it reads of one while it loads
Object.assign(globalThis, { matchMedia: globalThis.matchMedia ?? (() => ({ matches: false })) });
Object.defineProperty(navigator, "language", { value: "en", configurable: true });
const { branchNote, nameOf, pinnedFirst, treeOf } = await import("./workspaces.ts");

const on = (name: string, repo?: string, linked = false, branch?: string): Workspace => ({ kind: "workspace", id: name, name, panes: [], tabs: [], branch, ...repo ? { repo: { id: repo, linked } } : {} });

it("hangs each worktree under the nearest workspace on its main checkout before it, else the first, else nowhere", () => {
  // one that merely stands in the same folder is not where they were made from
  const from = { ...on("one", "a"), repo: { id: "a", linked: false, told: true as const } };
  expect(treeOf([from, on("shell", "a"), on("w", "a", true)]).map(({ workspace, under }) => [workspace.name, ...under.map(({ name }) => name)])).toEqual([["one", "w"], ["shell"]]);
  // one in a folder below, of which nobody tells, is no such one
  const at = (one: Workspace, folder: string): Workspace => ({ ...one, folder }), all = [at(from, "/a"), at(on("below", "a"), "/a/src"), at(on("shell", "a"), "/a"), on("w", "a", true)];
  expect(treeOf(all).map(({ workspace, under }) => [workspace.name, ...under.map(({ name }) => name)])).toEqual([["one"], ["below", "w"], ["shell"]]);
  const tree = treeOf([on("early", "a", true), on("a1", "a"), on("alone", "b", true), on("w1", "a", true), on("daily"), on("a2", "a"), on("w2", "a", true)]);
  expect(tree.map(({ workspace, under }) => [workspace.name, ...under.map(({ name }) => name)])).toEqual([["a1", "early", "w1"], ["alone"], ["daily"], ["a2", "w2"]]);
});

it("puts what is pinned first, a workspace with its worktrees and a pinned worktree by itself", () => {
  const tree = pinnedFirst(treeOf([on("shop", "a"), on("w1", "a", true), on("w2", "a", true), on("daily"), on("notes")]), ["notes", "w2", "gone", "daily"]);
  expect(tree.map(({ workspace, under }) => [workspace.name, ...under.map(({ name }) => name)])).toEqual([["notes"], ["w2"], ["daily"], ["shop", "w1"]]);
});

it("names a worktree without what was added to its name, and its branch only where that says more", () => {
  const said = (...given: Parameters<typeof on>) => { const workspace = on(...given); return [nameOf(workspace), branchNote(workspace)]; };
  expect(said("worktree-brave-valley-7fc6", "a", true, "worktree/brave-valley-7fc6")).toEqual(["brave-valley", null]);
  expect(said("worktree-brave-valley-7fc6", "a", false, "main")).toEqual(["worktree-brave-valley-7fc6", null]);
  expect(said("Applications", "a", true, "feat/company-applications")).toEqual(["Applications", "company-applications"]);
  expect(said("retry", "a", true, "fix/retry")).toEqual(["retry", null]);
});

const task = (id: number, worktree: string | null, fields: Partial<BoardTask> = {}): BoardTask => ({
  id: `main/${id}`, name: `MAIN-${id}`, title: `Task ${id}`, parent: null, worktree, archived: false, merged: false,
  waitsFor: [], messages: [], state: "idle", stage: "", kind: "", pr: null, reviewedHead: null, ...fields,
});

it("uses the linked checkout to nest board tasks and preserves worktree identity", () => {
  const parent = { ...on("work", "repo", true), checkout: "/work/parent", folder: "/work/parent/src" };
  const child = { ...on("work", "repo", true), checkout: "/work/child", folder: "/work/child/src" };
  const unrelated = { ...on("work", "repo", true), checkout: "/work/unrelated" };
  const taskParent = task(447, parent.checkout), taskChild = task(563, child.checkout, { parent: taskParent.id });
  const done = task(562, null, { parent: taskParent.id, archived: true, merged: true });
  const queued = task(565, null, { parent: taskParent.id });
  const tasks = [taskParent, taskChild, done, queued], workspaces = [parent, child, unrelated];
  const rows = stackWorktrees(workspaces, tasks, workspaces);
  expect(rows.map(({ workspace }) => workspace)).toEqual([parent, unrelated]);
  expect(rows[0]?.workspace).toBe(parent);
  const stack = rows[0]?.stack;
  expect(stack?.children.find(({ task }) => task.id === taskChild.id)?.workspace).toBe(child);
  expect(stack?.children.find(({ task }) => task.id === queued.id)?.workspace).toBeNull();
  expect(stack?.progress).toMatchObject({ merged: 1, n: 3 });
  expect(stackWorktrees([parent], tasks, workspaces)[0]?.stack?.children.map(({ task }) => task.id)).not.toContain(taskChild.id);
  expect(stackWorktrees([child], tasks, workspaces)).toEqual([{ workspace: child, stack: null }]);
  expect(stackWorktrees(workspaces, [], workspaces)).toEqual(workspaces.map((workspace) => ({ workspace, stack: null })));
});
