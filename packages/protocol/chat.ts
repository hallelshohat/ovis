import { z } from "zod";
import type { ConversationResponse } from "./protocol.ts";

const id = z.string().trim().min(1).max(256).regex(/^[^\x00-\x1f\x7f-][^\x00-\x1f\x7f]*$/);
export const chatTarget = z.object({ workspaceId: id, paneId: id.optional() });
export type ChatTarget = z.infer<typeof chatTarget>;
export const chatBinding = z.string().regex(/^[a-f0-9]{64}$/);

export type ChatSpaceHeader = {
  workspaceId: string;
  title: string;
  board: string | null;
  progress: string | null;
  recentAt: number | null;
};

export type ChatSpaceResolution = ChatSpaceHeader & (
  | { status: "bound"; paneId: string; binding: string; agent: string; working: boolean; blocked?: boolean | undefined }
  | { status: "workspace_missing" | "no_agent" | "link_changed" | "board_unavailable" }
);

export const CHAT_TAIL_PROMPTS = 6;
export const CHAT_PAGE_PROMPTS = 12;
export const CHAT_PENDING_TIMEOUT_MS = 1_500;
export type ChatPage = Pick<ConversationResponse, "source" | "turns" | "cursor" | "history_id" | "metadata"> & { fallback?: true | undefined };

export type ChatStreamEvent =
  | { kind: "binding"; space: ChatSpaceResolution }
  | { kind: "page"; binding: string; revision: number; page: ChatPage; replaceFrom?: string | null | undefined; reuse?: number | undefined; gap?: ChatPage["turns"] | undefined }
  | { kind: "problem"; reason: "pending" | "unavailable" | "connection" };

const resumeChat = z.object({ binding: chatBinding, historyId: z.string().min(1).max(256), cursor: z.string().max(256).nullable() });
export type ChatResume = z.infer<typeof resumeChat>;

export const chatSubscribe = z.object({
  type: z.literal("chat-subscribe"),
  workspace_id: chatTarget.shape.workspaceId,
  pane_id: chatTarget.shape.paneId,
  resume: resumeChat.optional(),
});

export type ChatClientFrame = z.infer<typeof chatSubscribe> | { type: "chat-unsubscribe" };

export const chatInputGuard = chatTarget.extend({ binding: chatBinding });
export type ChatInputGuard = z.infer<typeof chatInputGuard>;
