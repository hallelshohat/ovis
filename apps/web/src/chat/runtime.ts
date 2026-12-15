import { pageSearch } from "../lib/pageQuery.ts";
import { createChatStore } from "./store.ts";
import { chatTransport } from "./transport.ts";

export const chatStore = createChatStore(chatTransport);

export function usesNewChat({ agent, search = pageSearch() }: { agent: string | null; search?: string | undefined }): boolean {
  const choice = new URLSearchParams(search).get("chat");
  if (choice === "classic") return false;
  return choice === "next" || agent === "claude" || agent === "codex";
}
