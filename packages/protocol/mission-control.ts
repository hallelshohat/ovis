import { z } from "zod";

export const boardCoordinatorSchema = z.discriminatedUnion("state", [
  z.object({ state: z.literal("stopped") }),
  z.object({ state: z.literal("starting") }),
  z.object({ state: z.literal("running"), paneId: z.string().min(1), workspaceId: z.string().min(1), terminalId: z.string().min(1), herdrLifetime: z.string().nullable() }),
]);

export type BoardCoordinator = z.infer<typeof boardCoordinatorSchema>;
import { isBoardTaskId } from "./board-tasks.ts";

export const MISSION_LANES = ["todo", "plan", "building", "review", "merging", "done"] as const;
const lane = z.enum(MISSION_LANES);
export type MissionLane = z.infer<typeof lane>;

const need = z.enum(["plan", "merge", "permission", "auth", "question", "failed", "pick"]);
const time = z.number().int().nonnegative();
export const missionTaskSchema = z.object({
  id: z.string().refine(isBoardTaskId), repo: z.string(), key: z.string(), title: z.string(),
  stage: z.string(), kind: z.string(), lane, need: need.nullable(), reason: z.string(),
  worktree: z.string().nullable(), terminal: z.string().nullable(), workspace: z.string().nullable(),
  agent: z.string().nullable(), model: z.string().nullable(),
  pr: z.httpUrl().nullable(), reviewedHead: z.string().nullable(), check: z.string().nullable(),
  archived: z.boolean(), created: time, entered: time, activity: time.nullable(), merged: time.nullable(),
  began: time.nullable(), planAt: time.nullable(), reviewAt: time.nullable(),
  progress: z.number().min(0).max(100).nullable(), eta: z.number().nonnegative().nullable(),
  rounds: time, retries: time, reviewFailed: z.boolean(),
});
export type MissionControlTask = z.infer<typeof missionTaskSchema>;

export const missionEventSchema = z.object({ id: z.string(), at: time, lane, wait: z.boolean(), end: z.boolean().optional() });
export const missionUsageSchema = z.object({ repo: z.string(), at: time, tokens: time });
export const missionSnapshotSchema = z.object({
  tasks: z.array(missionTaskSchema), events: z.array(missionEventSchema), usage: z.array(missionUsageSchema),
  slotsUsed: time, slotsTotal: time.nullable(), coverageFrom: time,
  usagePartialRepos: z.array(z.string()).nullable().optional(),
});
export type MissionControlSnapshot = z.infer<typeof missionSnapshotSchema>;

export const missionUnavailableSchema = z.object({ unavailable: z.literal("snapshot-too-large") });
