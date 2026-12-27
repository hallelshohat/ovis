import { useEffect, useState } from "react";
import type { BoardTask, BoardTaskList } from "../../packages/protocol/board-tasks.ts";
import { fetch } from "./way.ts";

const EMPTY_TASKS: readonly BoardTask[] = [];

export function useLocalBoardTasks(enabled: boolean): readonly BoardTask[] {
  const [tasks, setTasks] = useState(EMPTY_TASKS);
  useEffect(() => {
    if (!enabled) {
      setTasks(EMPTY_TASKS);
      return;
    }
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const refresh = async (): Promise<void> => {
      try {
        const response = await fetch("/api/board/tasks", { cache: "no-store", signal: controller.signal });
        const listed = response.ok ? await response.json() as BoardTaskList | null : null;
        if (!controller.signal.aborted) setTasks(Array.isArray(listed?.tasks) ? listed.tasks : EMPTY_TASKS);
      } catch {
        if (!controller.signal.aborted) setTasks(EMPTY_TASKS);
      }
      if (!controller.signal.aborted) timer = setTimeout(() => void refresh(), 10_000);
    };
    void refresh();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [enabled]);
  return enabled ? tasks : EMPTY_TASKS;
}
