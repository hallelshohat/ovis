import { isAbsolute } from "node:path";
import type { HerdrPane, SessionSnapshot } from "../../packages/protocol/protocol.ts";
import { pasteDirectoryForAll } from "./services/files/paste.ts";

export function paneImageFolders({ pane, snapshot }: { pane: HerdrPane; snapshot: SessionSnapshot }): string[] {
  const space = snapshot.workspaces.find((workspace) => workspace.workspace_id === pane.workspace_id);
  const root = space?.worktree?.checkout_path ?? pane.cwd;
  return [root, pasteDirectoryForAll()].filter((folder): folder is string => typeof folder === "string" && isAbsolute(folder));
}
