"use client";

import { useEffect, useState } from "react";
import { formatSessionDuration } from "@/lib/worker/format";
import { workedMs, type WorkSessionState } from "@/lib/worker/session";

type ElapsedProps = {
  mode: "elapsed";
  session: WorkSessionState | null;
  allowedMs: number;
  getServerNowMs: () => number;
  className?: string;
};

type CountdownProps = {
  mode: "countdown";
  targetAtMs: number;
  getServerNowMs: () => number;
  className?: string;
};

/**
 * Isolated leaf 1-second clock component so digital `HH:MM:SS` timers tick
 * smoothly without triggering full-tree re-renders of `DashboardApp`.
 */
export default function ShiftTimerClock(props: ElapsedProps | CountdownProps) {
  const { mode, getServerNowMs, className } = props;
  const session = mode === "elapsed" ? props.session : null;
  const allowedMs = mode === "elapsed" ? props.allowedMs : 0;
  const targetAtMs = mode === "countdown" ? props.targetAtMs : 0;

  const computeMs = () => {
    const now = getServerNowMs();
    if (mode === "countdown") {
      return Math.max(0, targetAtMs - now);
    }
    return workedMs(session, now, allowedMs);
  };

  const [ms, setMs] = useState<number>(computeMs);

  useEffect(() => {
    const update = () => {
      const now = getServerNowMs();
      if (mode === "countdown") {
        setMs(Math.max(0, targetAtMs - now));
      } else {
        setMs(workedMs(session, now, allowedMs));
      }
    };
    update();
    if (mode === "elapsed" && !session?.isActive) return;
    const id = window.setInterval(update, 1000);
    return () => window.clearInterval(id);
  }, [mode, session, allowedMs, targetAtMs, getServerNowMs]);

  return <span className={className}>{formatSessionDuration(ms)}</span>;
}
