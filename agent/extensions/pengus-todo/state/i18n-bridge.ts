import type { TaskStatus } from "../tool/types.ts";

export function t(_key: string, fallback: string): string {
  return fallback;
}

export function formatStatusLabel(status: TaskStatus): string {
  if (status === "in_progress") return "in progress";
  return status;
}
