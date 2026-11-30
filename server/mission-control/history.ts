import { z } from "zod";
import { missionEventSchema, missionUsageSchema } from "../../shared/mission-control.ts";
import type { SourceTask } from "./source.ts";

const RETAIN_MS = 48 * 60 * 60 * 1_000;
const MAX_EVENTS = 10_000;
const counter = z.object({ value: z.number().int().nonnegative(), epoch: z.string() });
export const missionHistorySchema = z.object({
  version: z.literal(1), coverageFrom: z.number(), events: z.array(missionEventSchema), usage: z.array(missionUsageSchema),
  counters: z.record(z.string(), counter),
});
type History = z.infer<typeof missionHistorySchema>;

export function updateMissionHistory({ previous, tasks, now }: { previous: History | null; tasks: readonly SourceTask[]; now: number }): History {
  const cutoff = now - RETAIN_MS;
  const events = trimEvents({ events: previous?.events ?? [], cutoff });
  const usage = (previous?.usage ?? []).filter(item => item.at >= cutoff);
  const counters: History["counters"] = {};
  const latest = new Map(events.map(event => [event.id, event]));
  const seen = new Set<string>();

  for (const task of tasks) {
    seen.add(task.id);
    const prior = latest.get(task.id);
    if (task.attempt) continue;
    const current = { id: task.id, at: task.entered, lane: task.lane, wait: task.need !== null };
    if (!prior && task.entered >= cutoff) events.push(...milestones(task));
    if (task.entered > 0 && (!prior || prior.lane !== task.lane || prior.wait !== current.wait || prior.end)) {
      if (!prior || current.at >= prior.at) events.push(current);
    }
    const saved = previous?.counters[task.id];
    if (task.counterEpoch && task.counter !== null) {
      counters[task.id] = { value: task.counter, epoch: task.counterEpoch };
      if (saved?.epoch === task.counterEpoch && task.counter > saved.value) {
        usage.push({ repo: task.repo, at: Math.min(now, task.activity ?? now), tokens: task.counter - saved.value });
      }
    }
  }
  for (const [id, event] of latest) if (!event.end && !seen.has(id)) events.push({ ...event, at: now, end: true });
  return { version: 1, events: trimEvents({ events, cutoff }), usage: usage.slice(-MAX_EVENTS), counters, coverageFrom: previous?.coverageFrom ?? now };
}

function milestones(task: SourceTask): History["events"] {
  const { id, entered, created, planAt, began, reviewAt } = task;
  const known = [
    { id, at: created, lane: "todo", wait: false },
    { id, at: planAt ?? 0, lane: "plan", wait: false },
    { id, at: began ?? 0, lane: "building", wait: false },
    { id, at: reviewAt ?? 0, lane: "review", wait: false },
  ] satisfies History["events"];
  return known.filter(event => event.at > 0 && event.at < entered);
}

function trimEvents({ events, cutoff }: { events: History["events"]; cutoff: number }): History["events"] {
  const anchors = new Map<string, History["events"][number]>();
  const recent = [];
  for (const event of events) {
    if (event.at >= cutoff) recent.push(event);
    else if ((anchors.get(event.id)?.at ?? 0) <= event.at) anchors.set(event.id, event);
  }
  return [...[...anchors.values()].filter(event => !event.end), ...recent].sort((a, b) => a.at - b.at).slice(-MAX_EVENTS);
}
