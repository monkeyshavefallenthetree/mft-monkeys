import type { Timestamp } from "firebase/firestore";
import { cairoYmd, formatCairoTime, getCairoParts } from "./cairoTime";

export function formatWorkType(workType: string | undefined): string {
  if (!workType) return "N/A";
  return workType
    .split("-")
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(" ");
}

export function formatRole(role: string | undefined): string {
  if (!role) return "N/A";
  return role
    .split("-")
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(" ");
}

/**
 * Authoritative Africa/Cairo calendar date as YYYY-MM-DD.
 * Never uses `toISOString().split("T")[0]` or device-local timezone so
 * worker sessions and admin HR reports always align on the exact Egypt workday.
 */
export function localYmd(d: Date = new Date()): string {
  return cairoYmd(d);
}

export function greetingFor(d: Date = new Date()): string {
  const h = getCairoParts(d).hour;
  return h < 12 ? "Good morning" : h < 18 ? "Good afternoon" : "Good evening";
}

export function toDate(value: Timestamp | Date | string | null | undefined): Date | null {
  if (!value) return null;
  if (value instanceof Date) return value;
  if (typeof value === "string") return new Date(value);
  if (typeof (value as Timestamp).toDate === "function") return (value as Timestamp).toDate();
  return null;
}

export function formatSessionDuration(ms: number): string {
  const safeMs = Number.isFinite(ms) && ms > 0 ? ms : 0;
  const hours = Math.floor(safeMs / (1000 * 60 * 60));
  const minutes = Math.floor((safeMs % (1000 * 60 * 60)) / (1000 * 60));
  const seconds = Math.floor((safeMs % (1000 * 60)) / 1000);
  return `${hours}h ${minutes}m ${seconds}s`;
}

export function alertRelativeTime(ts: Timestamp | Date | null | undefined): string {
  const date = toDate(ts ?? null);
  if (!date) return "Unknown date";
  const now = new Date();
  const diff = Math.abs(now.getTime() - date.getTime());
  const diffDays = Math.floor(diff / (1000 * 60 * 60 * 24));
  if (diffDays === 0) {
    return `Today at ${formatCairoTime(date)}`;
  }
  if (diffDays === 1) return `Yesterday at ${formatCairoTime(date)}`;
  if (diffDays < 7) return `${diffDays} days ago`;
  return date.toLocaleDateString();
}
