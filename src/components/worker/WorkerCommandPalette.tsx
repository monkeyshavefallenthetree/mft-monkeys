"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { TaskRow } from "@/lib/worker/tasks";

export interface CommandPaletteProject {
  id: string;
  name: string;
  openCount: number;
  totalCount: number;
}

export type WorkerTabId =
  | "tasks"
  | "vault"
  | "time"
  | "alerts"
  | "exceptions"
  | "expenses"
  | "profile";

export interface WorkerCommandPaletteProps {
  open: boolean;
  onClose: () => void;
  /** Strictly self-scoped tasks assigned to this worker. */
  tasks: TaskRow[];
  /** Strictly worker-visible projects derived from own workload. */
  projects: CommandPaletteProject[];
  onShift: boolean;
  todayCompletedSession: boolean;
  isApprovedWorker: boolean;
  isDark: boolean;
  onOpenTask: (taskId: string) => void;
  onSelectProject: (projectId: string) => void;
  onOpenProjectChat: (projectId: string) => void;
  onOpenProjectVault?: (projectId: string) => void;
  onNavigateTab: (tab: WorkerTabId) => void;
  onStartShift: () => void;
  onRequestOvertime: () => void;
  onRequestLeaveOrPermission: (type: "advance_late" | "annual_leave") => void;
  onLogExpense: () => void;
  onOpenPushSetup: () => void;
  onToggleTheme: () => void;
  onOpenAiAssistant: () => void;
}

interface PaletteItem {
  id: string;
  group: "Actions" | "Tasks" | "Projects" | "Navigation";
  title: string;
  subtitle?: string;
  badge?: string;
  keywords: string;
  icon: "task" | "project" | "chat" | "nav" | "shift" | "ot" | "leave" | "expense" | "bell" | "theme" | "ai";
  run: () => void;
}

function ItemIcon({ kind }: { kind: PaletteItem["icon"] }) {
  const cls = "h-4 w-4 shrink-0";
  switch (kind) {
    case "task":
      return (
        <svg className={cls} fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.8}>
          <path strokeLinecap="round" strokeLinejoin="round" d="M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2m-6 9l2 2 4-4" />
        </svg>
      );
    case "project":
      return (
        <svg className={cls} fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.8}>
          <path strokeLinecap="round" strokeLinejoin="round" d="M3 7v10a2 2 0 002 2h14a2 2 0 002-2V9a2 2 0 00-2-2h-6l-2-2H5a2 2 0 00-2 2z" />
        </svg>
      );
    case "chat":
      return (
        <svg className={cls} fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.8}>
          <path strokeLinecap="round" strokeLinejoin="round" d="M8 10h.01M12 10h.01M16 10h.01M21 12c0 4.418-4.03 8-9 8a9.863 9.863 0 01-4.255-.949L3 20l1.395-3.72C3.512 15.042 3 13.574 3 12c0-4.418 4.03-8 9-8s9 3.582 9 8z" />
        </svg>
      );
    case "shift":
      return (
        <svg className={cls} fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.8}>
          <path strokeLinecap="round" strokeLinejoin="round" d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z" />
        </svg>
      );
    case "ot":
      return (
        <svg className={cls} fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.8}>
          <path strokeLinecap="round" strokeLinejoin="round" d="M13 10V3L4 14h7v7l9-11h-7z" />
        </svg>
      );
    case "leave":
      return (
        <svg className={cls} fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.8}>
          <path strokeLinecap="round" strokeLinejoin="round" d="M8 7V3m8 4V3m-9 8h10M5 21h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v12a2 2 0 002 2z" />
        </svg>
      );
    case "expense":
      return (
        <svg className={cls} fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.8}>
          <path strokeLinecap="round" strokeLinejoin="round" d="M9 14l6-6m-5.5.5h.01m4.99 5h.01M19 21V5a2 2 0 00-2-2H7a2 2 0 00-2 2v16l3.5-2 3.5 2 3.5-2 3.5 2z" />
        </svg>
      );
    case "bell":
      return (
        <svg className={cls} fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.8}>
          <path strokeLinecap="round" strokeLinejoin="round" d="M15 17h5l-1.405-1.405A2.032 2.032 0 0118 14.158V11a6.002 6.002 0 00-4-5.659V5a2 2 0 10-4 0v.341C7.67 6.165 6 8.388 6 11v3.159c0 .538-.214 1.055-.595 1.436L4 17h5m6 0v1a3 3 0 11-6 0v-1m6 0H9" />
        </svg>
      );
    case "theme":
      return (
        <svg className={cls} fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.8}>
          <path strokeLinecap="round" strokeLinejoin="round" d="M20.354 15.354A9 9 0 018.646 3.646 9.003 9.003 0 0012 21a9.003 9.003 0 008.354-5.646z" />
        </svg>
      );
    case "ai":
      return (
        <svg className={cls} fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.8}>
          <path strokeLinecap="round" strokeLinejoin="round" d="M5 3v4M3 5h4M6 17v4m-2-2h4m5-16l2.286 6.857L21 12l-5.714 2.143L13 21l-2.286-6.857L5 12l5.714-2.143L13 3z" />
        </svg>
      );
    default:
      return (
        <svg className={cls} fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.8}>
          <path strokeLinecap="round" strokeLinejoin="round" d="M13 7l5 5m0 0l-5 5m5-5H6" />
        </svg>
      );
  }
}

export default function WorkerCommandPalette({
  open,
  onClose,
  tasks,
  projects,
  onShift,
  todayCompletedSession,
  isApprovedWorker,
  isDark,
  onOpenTask,
  onSelectProject,
  onOpenProjectChat,
  onOpenProjectVault,
  onNavigateTab,
  onStartShift,
  onRequestOvertime,
  onRequestLeaveOrPermission,
  onLogExpense,
  onOpenPushSetup,
  onToggleTheme,
  onOpenAiAssistant,
}: WorkerCommandPaletteProps) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const [queryText, setQueryText] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);

  const handleClose = useCallback(() => {
    setQueryText("");
    setActiveIndex(0);
    onClose();
  }, [onClose]);

  // Synchronize native <dialog> showModal() / close() without sync setState
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open) {
      if (!dialog.open) {
        try {
          dialog.showModal();
        } catch {
          /* already open */
        }
      }
      const id = window.requestAnimationFrame(() => inputRef.current?.focus());
      return () => window.cancelAnimationFrame(id);
    } else if (dialog.open) {
      dialog.close();
    }
  }, [open]);

  const allItems = useMemo<PaletteItem[]>(() => {
    const items: PaletteItem[] = [];

    // 1. Quick Actions
    if (!onShift && !todayCompletedSession) {
      items.push({
        id: "act:start-shift",
        group: "Actions",
        title: "Start Shift · Clock In",
        subtitle: "Begin today's shift and pick active tasks",
        keywords: "clock in start shift attendance شيفت حضور بداية",
        icon: "shift",
        run: () => onStartShift(),
      });
    } else {
      items.push({
        id: "act:view-shift",
        group: "Actions",
        title: onShift ? "Manage Active Shift" : "View Today's Shift Summary",
        subtitle: "Open live timer, check-in status, and 7-day hours",
        keywords: "shift time timer clock out ساعات شيفت",
        icon: "shift",
        run: () => onNavigateTab("time"),
      });
    }

    items.push({
      id: "act:overtime",
      group: "Actions",
      title: "Request Overtime",
      subtitle: "Submit an overtime request for admin approval",
      keywords: "overtime ot extra hours إضافي اوفر تايم",
      icon: "ot",
      run: () => onRequestOvertime(),
    });

    items.push({
      id: "act:permission",
      group: "Actions",
      title: "Request Late / Early Permission",
      subtitle: "Book from monthly HR-POL-2026 permission quota",
      keywords: "permission late early excuse إذن تأخير انصراف",
      icon: "leave",
      run: () => onRequestLeaveOrPermission("advance_late"),
    });

    items.push({
      id: "act:leave",
      group: "Actions",
      title: "Request Annual Leave",
      subtitle: "Submit a paid or unpaid leave request",
      keywords: "leave vacation holiday annual إجازة سنوية",
      icon: "leave",
      run: () => onRequestLeaveOrPermission("annual_leave"),
    });

    items.push({
      id: "act:expense",
      group: "Actions",
      title: "Log Expense or Outdoor Mission",
      subtitle: "Submit ride screenshot or purchase quote",
      keywords: "expense reimbursement ride taxi purchase مصروف مأمورية",
      icon: "expense",
      run: () => onLogExpense(),
    });

    items.push({
      id: "act:push",
      group: "Actions",
      title: "Notification & Lock-Screen Push Settings",
      subtitle: "Enable push alerts, run 4s test, or toggle sound",
      keywords: "push notifications sound alerts bell إشعارات صوت",
      icon: "bell",
      run: () => onOpenPushSetup(),
    });

    items.push({
      id: "act:theme",
      group: "Actions",
      title: isDark ? "Switch to Light Mode" : "Switch to Dark Mode",
      subtitle: "Toggle studio appearance",
      keywords: "theme dark light mode appearance مظهر داكن فاتح",
      icon: "theme",
      run: () => onToggleTheme(),
    });

    if (isApprovedWorker) {
      items.push({
        id: "act:ai",
        group: "Actions",
        title: "Open Personal AI Assistant",
        subtitle: "Ask about your shifts, tasks, leave, or HR policy",
        keywords: "ai assistant help chat bot مساعد ذكي",
        icon: "ai",
        run: () => onOpenAiAssistant(),
      });
    }

    items.push({
      id: "act:client-vault",
      group: "Actions",
      title: "Open Client Vault · Canva, Drive & Client Files",
      subtitle: "Smart search strategies, calendars, references & mood boards",
      keywords:
        "vault client data canva drive figma strategy calendar mood boards references links ملفات العملاء كانفا درايف",
      icon: "project",
      run: () => onNavigateTab("vault"),
    });

    // 2. Own Projects
    for (const p of projects) {
      items.push({
        id: `proj:${p.id}`,
        group: "Projects",
        title: p.name,
        subtitle: `${p.openCount} open · ${p.totalCount} total tasks`,
        badge: "Filter",
        keywords: `project ${p.name} مشروع بروجكت`,
        icon: "project",
        run: () => onSelectProject(p.id),
      });
      if (onOpenProjectVault) {
        items.push({
          id: `proj-vault:${p.id}`,
          group: "Projects",
          title: `${p.name} — Client Data Vault`,
          subtitle: "Open Canva, Google Drive, strategies & references",
          badge: "Vault",
          keywords: `vault client data links canva drive ${p.name} ملفات مشروع`,
          icon: "project",
          run: () => onOpenProjectVault(p.id),
        });
      }
      items.push({
        id: `proj-chat:${p.id}`,
        group: "Projects",
        title: `${p.name} — Project Chat`,
        subtitle: "Open project group discussion",
        badge: "Chat",
        keywords: `project chat message group ${p.name} شات مشروع`,
        icon: "chat",
        run: () => onOpenProjectChat(p.id),
      });
    }

    // 3. Own Tasks (assigned to worker, open first)
    const sortedTasks = [...tasks].sort((a, b) => {
      const rank = (s?: string) =>
        s === "edit"
          ? 0
          : s === "in-progress"
            ? 1
            : s === "assigned"
              ? 2
              : s === "pending-approval"
                ? 3
                : 4;
      return rank(a.status) - rank(b.status);
    });
    for (const t of sortedTasks.slice(0, 60)) {
      const title = String(t.title || "Untitled Task");
      const proj = t.projectName ? String(t.projectName) : "General";
      const statusLabel =
        t.status === "in-progress"
          ? "In Progress"
          : t.status === "edit"
            ? "AM Edit"
            : t.status === "pending-approval"
              ? "Review by Sherif"
              : t.status === "completed"
                ? "Completed"
                : "Assigned";
      items.push({
        id: `task:${t.id}`,
        group: "Tasks",
        title,
        subtitle: `${proj}${t.priority ? ` · ${t.priority}` : ""}`,
        badge: statusLabel,
        keywords: `task ${title} ${proj} ${String(t.description || "")} ${statusLabel} مهمة تاسك`,
        icon: "task",
        run: () => onOpenTask(t.id),
      });
    }

    // 4. Navigation Tabs
    const navTabs: Array<{ id: WorkerTabId; title: string; subtitle: string; kw: string }> = [
      { id: "tasks", title: "Tasks & Projects", subtitle: "Your workspace board, list & calendar", kw: "home tasks projects مهام" },
      { id: "vault", title: "Client Vault · ملفات العملاء", subtitle: "Canva boards, Google Drive, strategies & references", kw: "vault client data links canva drive figma ملفات العملاء" },
      { id: "time", title: "Time & Shift", subtitle: "Live shift timer, 7-day hours & permissions", kw: "time shift hours attendance وقت حضور" },
      { id: "alerts", title: "HR Alerts & Notices", subtitle: "Announcements and directives from HR", kw: "alerts notices hr تنبيهات" },
      { id: "exceptions", title: "Requests & Leave", subtitle: "Overtime, permissions, leave & advances", kw: "requests exceptions leave طلبات إجازات" },
      { id: "expenses", title: "Expenses & Rides", subtitle: "Reimbursements and purchase approvals", kw: "expenses reimbursements مصروفات" },
      { id: "profile", title: "My Profile", subtitle: "Account details, role & salary info", kw: "profile account settings حسابي" },
    ];
    for (const n of navTabs) {
      items.push({
        id: `nav:${n.id}`,
        group: "Navigation",
        title: n.title,
        subtitle: n.subtitle,
        keywords: n.kw,
        icon: "nav",
        run: () => onNavigateTab(n.id),
      });
    }

    return items;
  }, [
    onShift,
    todayCompletedSession,
    isApprovedWorker,
    isDark,
    projects,
    tasks,
    onStartShift,
    onNavigateTab,
    onRequestOvertime,
    onRequestLeaveOrPermission,
    onLogExpense,
    onOpenPushSetup,
    onToggleTheme,
    onOpenAiAssistant,
    onSelectProject,
    onOpenProjectChat,
    onOpenProjectVault,
    onOpenTask,
  ]);

  const filtered = useMemo(() => {
    const q = queryText.trim().toLowerCase();
    if (!q) {
      // Show compact curated default set: top Actions + top 5 Tasks + top 4 Projects + Navigation
      const actions = allItems.filter((i) => i.group === "Actions").slice(0, 6);
      const topTasks = allItems.filter((i) => i.group === "Tasks").slice(0, 5);
      const topProjects = allItems.filter((i) => i.group === "Projects" && i.badge === "Filter").slice(0, 4);
      const nav = allItems.filter((i) => i.group === "Navigation");
      return [...actions, ...topTasks, ...topProjects, ...nav];
    }
    const terms = q.split(/\s+/).filter(Boolean);
    return allItems
      .filter((item) => {
        const hay = `${item.title} ${item.subtitle ?? ""} ${item.keywords}`.toLowerCase();
        return terms.every((term) => hay.includes(term));
      })
      .slice(0, 28);
  }, [allItems, queryText]);

  const safeActiveIdx = filtered.length > 0 ? Math.min(activeIndex, filtered.length - 1) : 0;

  // Group filtered items preserving display order
  const grouped = useMemo(() => {
    const order: Array<PaletteItem["group"]> = ["Actions", "Tasks", "Projects", "Navigation"];
    const out: Array<{ group: PaletteItem["group"]; items: Array<{ item: PaletteItem; flatIdx: number }> }> = [];
    let flatIdx = 0;
    const ordered: Array<{ item: PaletteItem; flatIdx: number }> = [];
    for (const g of order) {
      const subset = filtered.filter((i) => i.group === g);
      if (subset.length > 0) {
        const entries = subset.map((item) => ({ item, flatIdx: flatIdx++ }));
        out.push({ group: g, items: entries });
        ordered.push(...entries);
      }
    }
    return { groups: out, flat: ordered.map((e) => e.item) };
  }, [filtered]);

  const executeItem = useCallback(
    (item: PaletteItem | undefined) => {
      if (!item) return;
      handleClose();
      item.run();
    },
    [handleClose],
  );

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.nativeEvent.isComposing) return;
    const count = grouped.flat.length;
    if (count === 0) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      const next = (safeActiveIdx + 1) % count;
      setActiveIndex(next);
      optionRefs.current[next]?.scrollIntoView({ block: "nearest" });
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      const next = (safeActiveIdx - 1 + count) % count;
      setActiveIndex(next);
      optionRefs.current[next]?.scrollIntoView({ block: "nearest" });
    } else if (e.key === "Enter" && e.target === inputRef.current) {
      e.preventDefault();
      executeItem(grouped.flat[safeActiveIdx]);
    }
  };

  // Native <dialog> light dismiss via pointer bounding-box check (modern-web-guidance: dialog)
  const handleDialogClick = (e: React.MouseEvent<HTMLDialogElement>) => {
    const dialog = dialogRef.current;
    if (!dialog || e.target !== dialog || (e.clientX === 0 && e.clientY === 0)) return;
    const rect = dialog.getBoundingClientRect();
    const inside =
      e.clientX >= rect.left &&
      e.clientX <= rect.right &&
      e.clientY >= rect.top &&
      e.clientY <= rect.bottom;
    if (!inside) handleClose();
  };

  return (
    <dialog
      ref={dialogRef}
      id="worker-command-palette"
      aria-label="Quick command palette"
      onCancel={(e) => {
        e.preventDefault();
        handleClose();
      }}
      onClick={handleDialogClick}
      onKeyDown={handleKeyDown}
      className="m-auto mt-[8vh] w-[min(600px,calc(100vw-1.5rem))] max-h-[min(560px,80dvh)] overflow-hidden rounded-2xl border border-zinc-200/90 bg-white p-0 text-zinc-900 shadow-2xl dark:border-zinc-800 dark:bg-zinc-950 dark:text-zinc-100 open:flex open:flex-col"
    >
      {/* Search Input Header */}
      <div className="flex items-center gap-3 border-b border-zinc-200/80 px-4 py-3.5 dark:border-zinc-800/90">
        <svg className="h-4 w-4 shrink-0 text-zinc-400" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
          <path strokeLinecap="round" strokeLinejoin="round" d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z" />
        </svg>
        <input
          ref={inputRef}
          type="text"
          value={queryText}
          onChange={(e) => {
            setQueryText(e.target.value);
            setActiveIndex(0);
          }}
          placeholder="Search your tasks, projects, or actions…"
          aria-label="Search tasks, projects, and quick actions"
          className="flex-1 bg-transparent text-sm text-zinc-900 placeholder:text-zinc-400 focus:outline-none dark:text-white dark:placeholder:text-zinc-500"
        />
        {queryText && (
          <button
            type="button"
            onClick={() => {
              setQueryText("");
              setActiveIndex(0);
              inputRef.current?.focus();
            }}
            className="rounded-md px-1.5 py-0.5 text-[11px] font-semibold text-zinc-400 hover:bg-zinc-100 hover:text-zinc-700 dark:hover:bg-zinc-800 dark:hover:text-zinc-200 cursor-pointer"
          >
            Clear
          </button>
        )}
        <button
          type="button"
          onClick={handleClose}
          className="rounded-lg border border-zinc-200 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-zinc-500 hover:bg-zinc-100 dark:border-zinc-700 dark:text-zinc-400 dark:hover:bg-zinc-800 cursor-pointer"
        >
          ESC
        </button>
      </div>

      {/* Results List */}
      <div className="flex-1 overflow-y-auto overscroll-contain p-2" role="listbox" aria-label="Command results">
        {grouped.groups.length === 0 ? (
          <div className="py-12 text-center">
            <p className="text-sm font-semibold text-zinc-700 dark:text-zinc-300">No matching results</p>
            <p className="mt-1 text-xs text-zinc-400 dark:text-zinc-500">
              Try searching by task name, project, shift, leave, or expense.
            </p>
          </div>
        ) : (
          <div className="space-y-3">
            {grouped.groups.map((sec) => (
              <div key={sec.group}>
                <p className="px-2.5 pb-1 text-[10px] font-bold uppercase tracking-wider text-zinc-400 dark:text-zinc-500">
                  {sec.group}
                </p>
                <div className="space-y-0.5">
                  {sec.items.map(({ item, flatIdx }) => {
                    const active = flatIdx === safeActiveIdx;
                    return (
                      <button
                        key={item.id}
                        ref={(el) => {
                          optionRefs.current[flatIdx] = el;
                        }}
                        type="button"
                        role="option"
                        aria-selected={active}
                        onMouseEnter={() => setActiveIndex(flatIdx)}
                        onClick={() => executeItem(item)}
                        className={`flex w-full items-center gap-3 rounded-xl px-2.5 py-2 text-left transition-colors cursor-pointer ${
                          active
                            ? "bg-zinc-100 text-zinc-950 dark:bg-zinc-800/90 dark:text-white"
                            : "text-zinc-700 hover:bg-zinc-50 dark:text-zinc-300 dark:hover:bg-zinc-900"
                        }`}
                      >
                        <span
                          className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border ${
                            active
                              ? "border-red-200 bg-red-50 text-red-600 dark:border-red-900/60 dark:bg-red-950/60 dark:text-red-400"
                              : "border-zinc-200/80 bg-zinc-50 text-zinc-500 dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-400"
                          }`}
                        >
                          <ItemIcon kind={item.icon} />
                        </span>
                        <div className="min-w-0 flex-1">
                          <p className="truncate text-xs font-semibold">{item.title}</p>
                          {item.subtitle && (
                            <p className="truncate text-[11px] text-zinc-500 dark:text-zinc-400">
                              {item.subtitle}
                            </p>
                          )}
                        </div>
                        {item.badge && (
                          <span className="shrink-0 rounded-md border border-zinc-200/80 bg-white px-1.5 py-0.5 text-[10px] font-semibold text-zinc-500 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-400">
                            {item.badge}
                          </span>
                        )}
                      </button>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Footer Keyboard Hints */}
      <div className="flex items-center justify-between border-t border-zinc-200/80 bg-zinc-50/80 px-4 py-2 text-[10px] text-zinc-500 dark:border-zinc-800/90 dark:bg-zinc-900/70 dark:text-zinc-400">
        <div className="flex items-center gap-3">
          <span className="inline-flex items-center gap-1">
            <kbd className="rounded border border-zinc-300 bg-white px-1 font-mono dark:border-zinc-700 dark:bg-zinc-800">↑↓</kbd>
            Navigate
          </span>
          <span className="inline-flex items-center gap-1">
            <kbd className="rounded border border-zinc-300 bg-white px-1 font-mono dark:border-zinc-700 dark:bg-zinc-800">↵</kbd>
            Open
          </span>
          <span className="inline-flex items-center gap-1">
            <kbd className="rounded border border-zinc-300 bg-white px-1 font-mono dark:border-zinc-700 dark:bg-zinc-800">Esc</kbd>
            Close
          </span>
        </div>
        <span className="font-mono text-[10px] text-zinc-400">My Workspace</span>
      </div>
    </dialog>
  );
}
