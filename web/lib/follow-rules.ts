import { field } from "./utils/unknown";

export const RESULT_EXPIRED = "Runpod no longer has this Job (result expired).";

export const NEVER_SENT_AFTER_MS = 2 * 60_000;

export const NEVER_REACHED_RUNPOD = "The Job never reached Runpod (the server stopped before sending it). Try again.";

export function reasonFrom(error: unknown): string | null {
  if (error === undefined || error === null || error === "") return null;
  let value: unknown = error;
  if (typeof error === "string") {
    try {
      value = JSON.parse(error);
    } catch {
      return error;
    }
  }
  if (value && typeof value === "object") {
    const message = field(value, "error_message") ?? field(value, "error");
    if (typeof message === "string" && message) return message;
    return JSON.stringify(value);
  }
  return typeof error === "string" ? error : JSON.stringify(error);
}
