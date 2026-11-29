import { pageSearch } from "../lib/pageQuery.ts";
import { createChatStore } from "./store.ts";
import { chatTransport } from "./transport.ts";

export const chatStore = createChatStore(chatTransport);

export function isChatPreview(): boolean {
  return new URLSearchParams(pageSearch()).get("chat") === "next";
}
