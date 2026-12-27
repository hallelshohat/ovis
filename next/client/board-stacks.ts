import { stackWorkspaces, type BoardTask, type StackedRow } from "../../packages/protocol/board-tasks.ts";
import type { Workspace } from "../protocol/v1.ts";

export function stackWorktrees(siblings: readonly Workspace[], tasks: readonly BoardTask[], all: readonly Workspace[]): StackedRow<Workspace>[] {
  if (!tasks.length) return siblings.map((workspace) => ({ workspace, stack: null }));
  const checked = (workspace: Workspace) => ({
    workspace,
    worktree: workspace.repo?.linked && workspace.checkout ? { checkout_path: workspace.checkout, is_linked_worktree: true } : null,
  });
  return stackWorkspaces(siblings.map(checked), tasks, all.map(checked)).map(({ workspace, stack }) => ({
    workspace: workspace.workspace,
    stack: stack && { ...stack, children: stack.children.map((child) => ({ ...child, workspace: child.workspace?.workspace ?? null })) },
  }));
}
