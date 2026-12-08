import { afterEach, expect, test } from "bun:test";
import { getTransport, setTransport, type WebSocketLike } from "../lib/transport.ts";
import { chatTransport } from "./transport.ts";

const original = getTransport();
const originalLocation = Object.getOwnPropertyDescriptor(globalThis, "location");
afterEach(() => {
  setTransport(original);
  if (originalLocation) Object.defineProperty(globalThis, "location", originalLocation);
  else Reflect.deleteProperty(globalThis, "location");
});

function fakeSocket() {
  const sent: unknown[] = [];
  const closes: (number | undefined)[] = [];
  const socket = {
    OPEN: 1, readyState: 0,
    send: (data: string) => { sent.push(JSON.parse(data)); },
    close: (code?: number) => { closes.push(code); },
    onmessage: null, onclose: null, onerror: null, onopen: null,
  };
  Object.defineProperty(globalThis, "location", { configurable: true, value: new URL("http://127.0.0.1:7317") });
  setTransport({ ...original, openSocket: () => socket as unknown as WebSocketLike });
  return { socket, sent, closes };
}

test("a resync goes over the open socket, does nothing on one that is not open, and a page's own close is normal", () => {
  const { socket, sent, closes } = fakeSocket();
  const resume = { binding: "one", historyId: "history", cursor: "older" };
  const connection = chatTransport.connect({ key: { workspaceId: "w1", paneId: "w1:p1", machineId: "local" }, onEvent: () => {}, onClose: () => {} });
  connection.resubscribe(resume);
  expect(sent).toEqual([]);
  socket.readyState = socket.OPEN;
  connection.resubscribe(resume);
  expect(sent).toEqual([{ type: "chat-subscribe", workspace_id: "w1", pane_id: "w1:p1", resume }]);
  connection.close();
  expect(closes).toEqual([1000]);
  connection.resubscribe(resume);
  expect(sent.filter((frame) => (frame as { type: string }).type === "chat-subscribe")).toHaveLength(1);
});
