"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import type { Auth } from "firebase/auth";
import type { Firestore } from "firebase/firestore";
import { loadProjects, sanitizeHttpUrl, type ProjectRow } from "@/lib/worker/tasks";
import { getProjectAccent } from "@/lib/worker/taskFilters";
import { cairoYmd } from "@/lib/worker/cairoTime";
import { toast, confirmDialog } from "@/lib/worker/feedback";
import CanvaImportModal from "@/components/worker/CanvaImportModal";
import {
  VAULT_CATEGORY_PRESETS,
  VAULT_PLATFORM_LIST,
  VAULT_PLATFORM_MAP,
  canWorkerDeleteVaultItem,
  createWorkerVaultItem,
  deleteWorkerVaultItem,
  detectVaultPlatformFromUrl,
  formatVaultMonthLabel,
  normalizeVaultCategorySlug,
  normalizeVaultMonthKey,
  smartSearchVaultItems,
  subscribeAllWorkerVaultItems,
  updateWorkerVaultItem,
  type ProjectVaultItem,
  type VaultPlatform,
} from "@/lib/worker/projectVault";

export interface ClientVaultPanelProps {
  db: Firestore;
  auth?: Auth;
  uid: string;
  workerName: string;
  workerEmail: string;
  workerRole?: string;
  isApprovedWorker: boolean;
  /** Optional project to pre-select when jumping from TasksPanel or Command Palette. */
  initialProjectId?: string | null;
  onInitialProjectConsumed?: () => void;
}

function formatVaultDate(val: unknown): string {
  if (!val) return "";
  let d: Date | null = null;
  if (val instanceof Date) d = val;
  else if (typeof val === "string") {
    const parsed = new Date(val);
    if (!Number.isNaN(parsed.getTime())) d = parsed;
  } else if (typeof val === "object" && val !== null) {
    const obj = val as { toDate?: () => Date; seconds?: number };
    if (typeof obj.toDate === "function") d = obj.toDate();
    else if (typeof obj.seconds === "number") d = new Date(obj.seconds * 1000);
  }
  if (!d || Number.isNaN(d.getTime())) return "";
  return d.toLocaleDateString("en-US", {
    timeZone: "Africa/Cairo",
    month: "short",
    day: "numeric",
    year: "numeric",
  });
}

function defaultCairoMonthKey(): string {
  return cairoYmd(new Date()).slice(0, 7);
}

const CUSTOM_CATEGORY_VALUE = "__custom__";

function formatCanvaCallbackError(code: string): string {
  switch (code) {
    case "access_denied":
      return "Canva authorization was cancelled. Click Connect Canva Account to try again.";
    case "missing_state":
    case "state_mismatch":
    case "state_expired":
    case "invalid_state":
    case "invalid_callback":
    case "oauth_failed":
      return "Your Canva sign-in session expired or did not match. Please try connecting again.";
    case "not_configured":
      return "Canva Connect OAuth credentials are not configured on this server yet.";
    case "api_inactive_or_credits":
      return "Canva API access or A P SCH API credits are inactive for this integration.";
    case "unauthorized":
      return "Canva rejected the authorization token. Please try connecting again.";
    default:
      return `Canva connection failed (${code}). Please try again.`;
  }
}

export default function ClientVaultPanel({
  db,
  auth,
  uid,
  workerName,
  workerEmail,
  workerRole,
  isApprovedWorker,
  initialProjectId,
  onInitialProjectConsumed,
}: ClientVaultPanelProps) {
  const [projects, setProjects] = useState<ProjectRow[]>([]);
  const [items, setItems] = useState<ProjectVaultItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  // Navigation & Filter States
  const [searchQuery, setSearchQuery] = useState("");
  const [selectedProjectId, setSelectedProjectId] = useState<string>("all");
  const [selectedPlatform, setSelectedPlatform] = useState<VaultPlatform | "all">("all");
  const [selectedCategory, setSelectedCategory] = useState<string>("all");
  const [selectedMonth, setSelectedMonth] = useState<string>("all");
  const [copiedItemId, setCopiedItemId] = useState<string | null>(null);
  const [expandedHistoryId, setExpandedHistoryId] = useState<string | null>(null);

  // Canva Connect Importer Modal state
  const [canvaModalOpen, setCanvaModalOpen] = useState(false);
  const [canvaOAuthError, setCanvaOAuthError] = useState<string | null>(null);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const url = new URL(window.location.href);
    const canvaParam = url.searchParams.get("canva");
    const canvaErrorParam = url.searchParams.get("canva_error");
    if (!canvaParam && !canvaErrorParam) return;

    url.searchParams.delete("canva");
    url.searchParams.delete("canva_error");
    window.history.replaceState(null, "", `${url.pathname}${url.search}${url.hash}`);

    let cancelled = false;
    void Promise.resolve().then(() => {
      if (cancelled) return;
      if (canvaParam === "connected") {
        setCanvaOAuthError(null);
        setCanvaModalOpen(true);
        toast.success("Canva account connected! Select designs to import.");
      } else if (canvaErrorParam) {
        setCanvaOAuthError(formatCanvaCallbackError(canvaErrorParam));
        setCanvaModalOpen(true);
      }
    });

    return () => {
      cancelled = true;
    };
  }, []);

  // Consume external project jump cleanly without sync setState in useEffect
  const [appliedInitialProject, setAppliedInitialProject] = useState<string | null>(null);
  if (initialProjectId && initialProjectId !== appliedInitialProject) {
    setAppliedInitialProject(initialProjectId);
    setSelectedProjectId(initialProjectId);
    setSelectedPlatform("all");
    setSelectedCategory("all");
    setSelectedMonth("all");
    setSearchQuery("");
  }

  useEffect(() => {
    if (initialProjectId && appliedInitialProject === initialProjectId) {
      onInitialProjectConsumed?.();
    }
  }, [initialProjectId, appliedInitialProject, onInitialProjectConsumed]);

  // Add / Edit Modal State (native <dialog>)
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const [modalMode, setModalMode] = useState<"create" | "edit" | null>(null);
  const [editingItem, setEditingItem] = useState<ProjectVaultItem | null>(null);
  const [formProjectId, setFormProjectId] = useState("");
  const [formUrl, setFormUrl] = useState("");
  const [formTitle, setFormTitle] = useState("");
  const [formPlatform, setFormPlatform] = useState<VaultPlatform>("canva");
  const [formPlatformTouched, setFormPlatformTouched] = useState(false);
  const [formPlatformLabel, setFormPlatformLabel] = useState("");
  const [formCategory, setFormCategory] = useState("strategy");
  const [formCustomCategory, setFormCustomCategory] = useState("");
  const [formIsEvergreen, setFormIsEvergreen] = useState(false);
  const [formMonthInput, setFormMonthInput] = useState(() => defaultCairoMonthKey());
  const [formDescription, setFormDescription] = useState("");
  const [formTags, setFormTags] = useState("");
  const [formSaving, setFormSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (modalMode !== null) {
      if (!dialog.open) {
        try {
          dialog.showModal();
        } catch {
          dialog.setAttribute("open", "");
        }
      }
    } else if (dialog.open || dialog.hasAttribute("open")) {
      try {
        dialog.close();
      } catch {
        dialog.removeAttribute("open");
      }
    }
  }, [modalMode]);

  // Live subscriptions: Projects + All Vault Items
  useEffect(() => {
    let active = true;
    loadProjects(db)
      .then((list) => {
        if (active) setProjects(list);
      })
      .catch(() => {
        /* non-fatal; projects also derived from vault items */
      });

    const unsub = subscribeAllWorkerVaultItems(
      db,
      (nextItems) => {
        if (!active) return;
        setItems(nextItems);
        setLoading(false);
        setLoadError(null);
      },
      (err) => {
        if (!active) return;
        setLoading(false);
        setLoadError(err.message || "Could not load Client Vault items.");
      },
    );

    return () => {
      active = false;
      unsub();
    };
  }, [db]);

  // Unified project directory (all studio projects + any project referenced by vault items)
  const projectOptions = useMemo(() => {
    const map = new Map<
      string,
      { id: string; name: string; clientName: string | null; count: number }
    >();
    for (const p of projects) {
      const name = String(p.name || (p.title as string) || "").trim();
      if (!p.id || !name) continue;
      const clientName =
        (typeof p.accountName === "string" && p.accountName.trim()) ||
        (typeof p.clientName === "string" && p.clientName.trim()) ||
        null;
      map.set(p.id, { id: p.id, name, clientName, count: 0 });
    }
    for (const item of items) {
      const existing = map.get(item.projectId);
      if (existing) {
        existing.count += 1;
      } else if (item.projectId) {
        map.set(item.projectId, {
          id: item.projectId,
          name: item.projectName || "Project",
          clientName: item.clientName || null,
          count: 1,
        });
      }
    }
    return Array.from(map.values()).sort((a, b) => {
      if (b.count !== a.count) return b.count - a.count;
      return a.name.localeCompare(b.name);
    });
  }, [projects, items]);

  const selectedProjectMeta = useMemo(
    () =>
      selectedProjectId === "all"
        ? null
        : projectOptions.find((p) => p.id === selectedProjectId) ?? null,
    [projectOptions, selectedProjectId],
  );

  // Project-scoped items (for accurate counts on Platform, Category & Month pills)
  const projectScopedItems = useMemo(
    () =>
      selectedProjectId === "all"
        ? items
        : items.filter((item) => item.projectId === selectedProjectId),
    [items, selectedProjectId],
  );

  const platformCounts = useMemo(() => {
    const counts: Record<string, number> = { all: projectScopedItems.length };
    for (const item of projectScopedItems) {
      counts[item.platform] = (counts[item.platform] ?? 0) + 1;
    }
    return counts;
  }, [projectScopedItems]);

  // Platform-scoped items (for Category counts)
  const platformScopedItems = useMemo(
    () =>
      selectedPlatform === "all"
        ? projectScopedItems
        : projectScopedItems.filter((item) => item.platform === selectedPlatform),
    [projectScopedItems, selectedPlatform],
  );

  const categoryTabs = useMemo(() => {
    const counts = new Map<string, number>();
    const customLabels = new Map<string, string>();
    for (const item of platformScopedItems) {
      const slug = normalizeVaultCategorySlug(item.category);
      counts.set(slug, (counts.get(slug) ?? 0) + 1);
      if (!VAULT_CATEGORY_PRESETS.some((p) => p.slug === slug) && !customLabels.has(slug)) {
        customLabels.set(slug, item.categoryLabel || slug);
      }
    }
    const list: Array<{ slug: string; label: string; icon: string; count: number }> = [
      { slug: "all", label: "All Tabs", icon: "📁", count: platformScopedItems.length },
      ...VAULT_CATEGORY_PRESETS.map((p) => ({
        slug: p.slug,
        label: p.label,
        icon: p.icon,
        count: counts.get(p.slug) ?? 0,
      })),
    ];
    for (const [slug, label] of customLabels.entries()) {
      list.push({ slug, label, icon: "🏷️", count: counts.get(slug) ?? 0 });
    }
    return list;
  }, [platformScopedItems]);

  // Category-scoped items (for Month strip)
  const categoryScopedItems = useMemo(
    () =>
      selectedCategory === "all"
        ? platformScopedItems
        : platformScopedItems.filter(
            (item) => normalizeVaultCategorySlug(item.category) === selectedCategory,
          ),
    [platformScopedItems, selectedCategory],
  );

  const monthOptions = useMemo(() => {
    const map = new Map<string, { key: string; label: string; count: number }>();
    for (const item of categoryScopedItems) {
      const key = normalizeVaultMonthKey(item.monthKey);
      const cur = map.get(key);
      if (cur) cur.count += 1;
      else map.set(key, { key, label: formatVaultMonthLabel(key), count: 1 });
    }
    const sorted = Array.from(map.values()).sort((a, b) => {
      if (a.key === "evergreen") return -1;
      if (b.key === "evergreen") return 1;
      return b.key.localeCompare(a.key);
    });
    return sorted;
  }, [categoryScopedItems]);

  // Final filtered & typo-tolerant Smart Search ranked hits
  const searchHits = useMemo(
    () =>
      smartSearchVaultItems(items, searchQuery, {
        projectId: selectedProjectId,
        platform: selectedPlatform,
        category: selectedCategory,
        monthKey: selectedMonth,
      }),
    [items, searchQuery, selectedProjectId, selectedPlatform, selectedCategory, selectedMonth],
  );

  const isSearching = searchQuery.trim().length > 0;

  // Monthly groups when browsing (non-search mode)
  const monthGroups = useMemo(() => {
    const map = new Map<string, { monthKey: string; monthLabel: string; items: ProjectVaultItem[] }>();
    for (const hit of searchHits) {
      const key = normalizeVaultMonthKey(hit.item.monthKey);
      const cur = map.get(key);
      if (cur) {
        cur.items.push(hit.item);
      } else {
        map.set(key, {
          monthKey: key,
          monthLabel: formatVaultMonthLabel(key),
          items: [hit.item],
        });
      }
    }
    return Array.from(map.values()).sort((a, b) => {
      if (a.monthKey === "evergreen") return 1;
      if (b.monthKey === "evergreen") return -1;
      return b.monthKey.localeCompare(a.monthKey);
    });
  }, [searchHits]);

  const activeFiltersCount =
    (selectedProjectId !== "all" ? 1 : 0) +
    (selectedPlatform !== "all" ? 1 : 0) +
    (selectedCategory !== "all" ? 1 : 0) +
    (selectedMonth !== "all" ? 1 : 0) +
    (isSearching ? 1 : 0);

  const clearAllFilters = () => {
    setSearchQuery("");
    setSelectedProjectId("all");
    setSelectedPlatform("all");
    setSelectedCategory("all");
    setSelectedMonth("all");
  };

  /* ───────────────────────── Modal Open & Submit Handlers ───────────────────────── */

  const openCreateModal = () => {
    if (!isApprovedWorker) {
      toast.warning("Your account must be approved before adding links to the Client Vault.");
      return;
    }
    const defaultProjId =
      selectedProjectId !== "all"
        ? selectedProjectId
        : projectOptions[0]?.id || "";
    setEditingItem(null);
    setFormProjectId(defaultProjId);
    setFormUrl("");
    setFormTitle("");
    setFormPlatform(selectedPlatform !== "all" ? selectedPlatform : "canva");
    setFormPlatformTouched(selectedPlatform !== "all");
    setFormPlatformLabel("");
    if (selectedCategory !== "all") {
      const isPreset = VAULT_CATEGORY_PRESETS.some((p) => p.slug === selectedCategory);
      if (isPreset) {
        setFormCategory(selectedCategory);
        setFormCustomCategory("");
      } else {
        const matchTab = categoryTabs.find((c) => c.slug === selectedCategory);
        setFormCategory(CUSTOM_CATEGORY_VALUE);
        setFormCustomCategory(matchTab?.label || selectedCategory);
      }
    } else {
      setFormCategory("strategy");
      setFormCustomCategory("");
    }
    if (selectedMonth === "evergreen") {
      setFormIsEvergreen(true);
      setFormMonthInput(defaultCairoMonthKey());
    } else if (selectedMonth !== "all" && /^\d{4}-\d{2}$/.test(selectedMonth)) {
      setFormIsEvergreen(false);
      setFormMonthInput(selectedMonth);
    } else {
      setFormIsEvergreen(false);
      setFormMonthInput(defaultCairoMonthKey());
    }
    setFormDescription("");
    setFormTags("");
    setFormError(null);
    setModalMode("create");
  };

  const openEditModal = (item: ProjectVaultItem) => {
    if (!isApprovedWorker) {
      toast.warning("Your account must be approved before editing Client Vault items.");
      return;
    }
    setEditingItem(item);
    setFormProjectId(item.projectId);
    setFormUrl(item.url);
    setFormTitle(item.title);
    setFormPlatform(item.platform);
    setFormPlatformTouched(true);
    setFormPlatformLabel(item.platformLabel || "");
    const slug = normalizeVaultCategorySlug(item.category);
    const isPreset = VAULT_CATEGORY_PRESETS.some((p) => p.slug === slug);
    if (isPreset) {
      setFormCategory(slug);
      setFormCustomCategory("");
    } else {
      setFormCategory(CUSTOM_CATEGORY_VALUE);
      setFormCustomCategory(item.categoryLabel || slug);
    }
    const normMonth = normalizeVaultMonthKey(item.monthKey);
    if (normMonth === "evergreen") {
      setFormIsEvergreen(true);
      setFormMonthInput(defaultCairoMonthKey());
    } else {
      setFormIsEvergreen(false);
      setFormMonthInput(normMonth);
    }
    setFormDescription(item.description || "");
    setFormTags((item.tags || []).join(", "));
    setFormError(null);
    setModalMode("edit");
  };

  const handleUrlChange = (nextUrl: string) => {
    setFormUrl(nextUrl);
    if (!formPlatformTouched && nextUrl.trim().length > 4) {
      const detected = detectVaultPlatformFromUrl(nextUrl);
      if (detected !== "other") {
        setFormPlatform(detected);
      }
    }
  };

  const handleFormSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);

    const safeUrl = sanitizeHttpUrl(formUrl);
    if (!safeUrl) {
      setFormError("Please enter a valid http:// or https:// URL.");
      return;
    }
    if (!formTitle.trim()) {
      setFormError("Please enter a clear title (e.g. Strategy Silk Meadow Nov).");
      return;
    }
    if (modalMode === "create" && !formProjectId) {
      setFormError("Please select a project.");
      return;
    }

    const isCustomCat = formCategory === CUSTOM_CATEGORY_VALUE;
    if (isCustomCat && !formCustomCategory.trim()) {
      setFormError("Please enter a name for the custom category tab.");
      return;
    }

    const resolvedCategorySlug = isCustomCat
      ? normalizeVaultCategorySlug(formCustomCategory)
      : formCategory;
    const resolvedCategoryLabel = isCustomCat ? formCustomCategory.trim() : undefined;
    const resolvedMonthKey = formIsEvergreen ? "evergreen" : formMonthInput || defaultCairoMonthKey();

    setFormSaving(true);
    try {
      const actor = {
        uid,
        email: workerEmail,
        name: workerName,
        role: workerRole,
      };

      if (modalMode === "create") {
        const proj = projectOptions.find((p) => p.id === formProjectId);
        await createWorkerVaultItem(
          db,
          {
            projectId: formProjectId,
            projectName: proj?.name || "Project",
            clientName: proj?.clientName || null,
            platform: formPlatform,
            platformLabel: formPlatform === "other" ? formPlatformLabel.trim() || null : null,
            category: resolvedCategorySlug,
            categoryLabel: resolvedCategoryLabel,
            monthKey: resolvedMonthKey,
            title: formTitle.trim(),
            url: safeUrl,
            description: formDescription.trim() || null,
            tags: formTags,
          },
          actor,
        );
        toast.success("Added to Client Vault", {
          description: `${formTitle.trim()} · ${proj?.name || "Project"}`,
        });
      } else if (modalMode === "edit" && editingItem) {
        await updateWorkerVaultItem(
          db,
          editingItem,
          {
            platform: formPlatform,
            platformLabel: formPlatform === "other" ? formPlatformLabel.trim() || null : null,
            category: resolvedCategorySlug,
            categoryLabel: resolvedCategoryLabel,
            monthKey: resolvedMonthKey,
            title: formTitle.trim(),
            url: safeUrl,
            description: formDescription.trim() || null,
            tags: formTags,
          },
          actor,
        );
        toast.success("Client Vault link updated", {
          description: formTitle.trim(),
        });
      }

      setModalMode(null);
      setEditingItem(null);
    } catch (err: unknown) {
      const msg =
        err instanceof Error ? err.message : "Could not save item. Please check your connection.";
      setFormError(msg);
      toast.error("Could not save Client Vault link");
    } finally {
      setFormSaving(false);
    }
  };

  const handleDeleteItem = async (item: ProjectVaultItem) => {
    const ok = await confirmDialog({
      title: "Delete Vault Link",
      message: `Remove "${item.title}" from ${item.projectName}'s Client Vault?`,
      confirmLabel: "Delete Link",
      cancelLabel: "Cancel",
      tone: "danger",
    });
    if (!ok) return;
    try {
      await deleteWorkerVaultItem(db, item.projectId, item.id);
      toast.success("Vault link removed");
    } catch {
      toast.error("Could not remove vault link");
    }
  };

  const handleCopyUrl = async (item: ProjectVaultItem) => {
    try {
      await navigator.clipboard.writeText(item.url);
      setCopiedItemId(item.id);
      toast.success("Link copied to clipboard");
      window.setTimeout(() => {
        setCopiedItemId((cur) => (cur === item.id ? null : cur));
      }, 1800);
    } catch {
      toast.error("Could not copy link");
    }
  };

  const renderVaultCard = (item: ProjectVaultItem, matchedFields?: string[]) => {
    const platMeta = VAULT_PLATFORM_MAP[item.platform] ?? VAULT_PLATFORM_MAP.other;
    const platDisplay =
      item.platform === "other" && item.platformLabel ? item.platformLabel : platMeta.label;
    const safeHref = sanitizeHttpUrl(item.url);
    const projAccent = getProjectAccent(item.projectId);
    const canDelete =
      isApprovedWorker &&
      canWorkerDeleteVaultItem(item, uid, { email: workerEmail, role: workerRole });
    const createdDateStr = formatVaultDate(item.createdAt);
    const updatedDateStr = formatVaultDate(item.updatedAt);
    const hasEdits = item.editHistory.length > 1;
    const historyOpen = expandedHistoryId === item.id;

    return (
      <article
        key={`${item.projectId}:${item.id}`}
        className="group flex flex-col justify-between gap-3 rounded-2xl border border-zinc-200/85 bg-white p-4 shadow-xs transition-all hover:border-zinc-300 hover:shadow-sm dark:border-zinc-800 dark:bg-zinc-900 dark:hover:border-zinc-700"
      >
        <div className="space-y-2.5">
          {/* Top badges row */}
          <div className="flex flex-wrap items-center gap-1.5">
            {selectedProjectId === "all" && (
              <button
                type="button"
                onClick={() => setSelectedProjectId(item.projectId)}
                className={`inline-flex max-w-[180px] items-center gap-1.5 truncate rounded-md border px-2 py-0.5 text-[10px] font-bold transition hover:opacity-85 cursor-pointer ${projAccent.pill}`}
                title={`Filter by ${item.projectName}`}
              >
                <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${projAccent.dot}`} aria-hidden />
                <span dir="auto" className="truncate">
                  {item.projectName}
                </span>
              </button>
            )}

            <span
              className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[10px] font-bold ${platMeta.badgeCls}`}
            >
              <span className={`h-1.5 w-1.5 rounded-full ${platMeta.dot}`} aria-hidden />
              <span>{platDisplay}</span>
            </span>

            <span className="inline-flex items-center rounded-md border border-zinc-200/85 bg-zinc-100/80 px-2 py-0.5 text-[10px] font-semibold text-zinc-700 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-200">
              {item.categoryLabel}
            </span>

            <span className="inline-flex items-center rounded-md border border-sky-200/80 bg-sky-50/80 px-2 py-0.5 text-[10px] font-semibold text-sky-700 tabular-nums dark:border-sky-900/60 dark:bg-sky-950/50 dark:text-sky-300">
              {item.monthKey === "evergreen" ? "📌 Evergreen" : `📅 ${item.monthLabel}`}
            </span>

            {matchedFields && matchedFields.length > 0 && isSearching && (
              <span className="ml-auto rounded-md bg-emerald-50 px-1.5 py-0.5 text-[9.5px] font-semibold text-emerald-700 dark:bg-emerald-950/50 dark:text-emerald-300">
                Match
              </span>
            )}
          </div>

          {/* Title + URL preview */}
          <div>
            <h4
              dir="auto"
              className="text-sm font-bold leading-snug text-zinc-900 dark:text-zinc-50"
            >
              {item.title}
            </h4>
            {safeHref && (
              <p className="mt-0.5 truncate font-mono text-[11px] text-zinc-400 dark:text-zinc-500">
                {safeHref.replace(/^https?:\/\//i, "")}
              </p>
            )}
          </div>

          {/* Description */}
          {item.description && (
            <p
              dir="auto"
              className="line-clamp-2 whitespace-pre-wrap text-xs leading-relaxed text-zinc-600 dark:text-zinc-400"
            >
              {item.description}
            </p>
          )}

          {/* Tags */}
          {item.tags && item.tags.length > 0 && (
            <div className="flex flex-wrap items-center gap-1">
              {item.tags.map((tag) => (
                <button
                  key={tag}
                  type="button"
                  onClick={() => setSearchQuery(tag)}
                  className="rounded-md border border-zinc-200/80 bg-zinc-50 px-1.5 py-0.5 text-[10px] font-medium text-zinc-600 hover:border-red-300 hover:text-red-700 dark:border-zinc-800 dark:bg-zinc-950 dark:text-zinc-400 dark:hover:border-red-800 dark:hover:text-red-300 cursor-pointer"
                >
                  #{tag}
                </button>
              ))}
            </div>
          )}
        </div>

        {/* Footer: Actions + Attribution */}
        <div className="space-y-2.5 border-t border-zinc-100 pt-3 dark:border-zinc-800/80">
          <div className="flex flex-wrap items-center gap-1.5">
            {safeHref && (
              <a
                href={safeHref}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-xl bg-zinc-900 px-3 py-1.5 text-xs font-semibold text-white shadow-xs transition-all hover:bg-red-600 active:scale-[0.98] dark:bg-white dark:text-zinc-900 dark:hover:bg-red-600 dark:hover:text-white"
              >
                <span>Open Link</span>
                <svg
                  className="h-3.5 w-3.5"
                  fill="none"
                  viewBox="0 0 24 24"
                  stroke="currentColor"
                  strokeWidth={2}
                  aria-hidden
                >
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    d="M13.5 6H5.25A2.25 2.25 0 003 8.25v10.5A2.25 2.25 0 005.25 21h10.5A2.25 2.25 0 0018 18.75V10.5m-10.5 6L21 3m0 0h-5.25M21 3v5.25"
                  />
                </svg>
              </a>
            )}

            <button
              type="button"
              onClick={() => void handleCopyUrl(item)}
              className="inline-flex items-center gap-1 rounded-xl border border-zinc-200 bg-white px-2.5 py-1.5 text-xs font-semibold text-zinc-700 transition-colors hover:bg-zinc-50 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-200 dark:hover:bg-zinc-700 cursor-pointer"
              title="Copy URL to clipboard"
            >
              <span>{copiedItemId === item.id ? "Copied ✓" : "Copy"}</span>
            </button>

            {isApprovedWorker && (
              <button
                type="button"
                onClick={() => openEditModal(item)}
                className="inline-flex items-center gap-1 rounded-xl border border-zinc-200 bg-white px-2.5 py-1.5 text-xs font-semibold text-zinc-700 transition-colors hover:border-zinc-300 hover:bg-zinc-50 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-200 dark:hover:bg-zinc-700 cursor-pointer"
                title="Edit link details"
              >
                <span>Edit</span>
              </button>
            )}

            {canDelete && (
              <button
                type="button"
                onClick={() => void handleDeleteItem(item)}
                className="inline-flex items-center justify-center rounded-xl border border-zinc-200 bg-white p-1.5 text-zinc-400 transition-colors hover:border-red-200 hover:bg-red-50 hover:text-red-600 dark:border-zinc-700 dark:bg-zinc-800 dark:hover:border-red-900 dark:hover:bg-red-950/50 dark:hover:text-red-400 cursor-pointer"
                title="Delete link"
                aria-label={`Delete ${item.title}`}
              >
                <svg
                  className="h-3.5 w-3.5"
                  fill="none"
                  viewBox="0 0 24 24"
                  stroke="currentColor"
                  strokeWidth={2}
                  aria-hidden
                >
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16"
                  />
                </svg>
              </button>
            )}
          </div>

          {/* Transparent Attribution Row */}
          <div className="flex flex-wrap items-center justify-between gap-1.5 text-[10.5px] text-zinc-500 dark:text-zinc-400">
            <div className="min-w-0 flex flex-wrap items-center gap-x-2 gap-y-0.5">
              <span>
                Added by <strong className="font-semibold text-zinc-700 dark:text-zinc-300">{item.createdByName}</strong>
                {createdDateStr ? ` · ${createdDateStr}` : ""}
              </span>
              {hasEdits && (
                <span>
                  · Edited by <strong className="font-semibold text-zinc-700 dark:text-zinc-300">{item.updatedByName}</strong>
                  {updatedDateStr ? ` (${updatedDateStr})` : ""}
                </span>
              )}
            </div>
            {item.editHistory.length > 1 && (
              <button
                type="button"
                onClick={() => setExpandedHistoryId(historyOpen ? null : item.id)}
                className="shrink-0 font-semibold text-sky-600 hover:underline dark:text-sky-400 cursor-pointer"
              >
                {historyOpen ? "Hide log" : `History (${item.editHistory.length})`}
              </button>
            )}
          </div>

          {historyOpen && item.editHistory.length > 0 && (
            <div className="space-y-1.5 rounded-xl border border-zinc-200/80 bg-zinc-50/80 p-2.5 text-[10.5px] dark:border-zinc-800 dark:bg-zinc-950/70">
              {[...item.editHistory].reverse().map((h, idx) => (
                <div key={`${h.at}-${idx}`} className="flex items-start justify-between gap-2">
                  <div className="min-w-0 flex-1 text-zinc-600 dark:text-zinc-300">
                    <span className="font-semibold text-zinc-800 dark:text-zinc-100">
                      {h.byName}
                    </span>{" "}
                    <span>{h.summary || (h.action === "created" ? "Added link" : "Edited link")}</span>
                  </div>
                  <span className="shrink-0 font-mono text-[9.5px] text-zinc-400 tabular-nums">
                    {formatVaultDate(h.at)}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
      </article>
    );
  };

  return (
    <section className="space-y-5 animate-fade-in" aria-labelledby="client-vault-heading">
      {/* ── 1. Hero Header + Global Smart Search ── */}
      <div className="rounded-2xl border border-zinc-200/85 bg-gradient-to-br from-white via-white to-zinc-50/90 p-5 shadow-xs dark:border-zinc-800 dark:from-zinc-900 dark:via-zinc-900 dark:to-zinc-950">
        <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="inline-flex h-8 w-8 items-center justify-center rounded-xl bg-red-600 text-sm text-white shadow-xs">
                🗂️
              </span>
              <h2
                id="client-vault-heading"
                className="text-lg font-extrabold tracking-tight text-zinc-900 dark:text-white"
              >
                Client Vault · ملفات وبيانات العملاء
              </h2>
              <span className="rounded-full bg-zinc-100 px-2.5 py-0.5 text-[11px] font-bold text-zinc-600 tabular-nums dark:bg-zinc-800 dark:text-zinc-300">
                {items.length} link{items.length === 1 ? "" : "s"}
              </span>
            </div>
            <p className="text-xs text-zinc-500 dark:text-zinc-400">
              Instant access to every client&apos;s Canva boards, Google Drive folders, Strategies, Calendars, References &amp; Mood Boards — searchable in English or Arabic even with typos.
            </p>
          </div>

          <div className="flex shrink-0 flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => {
                if (!isApprovedWorker) {
                  toast.warning(
                    "Your account must be approved before importing links from Canva.",
                  );
                  return;
                }
                setCanvaOAuthError(null);
                setCanvaModalOpen(true);
              }}
              disabled={!isApprovedWorker}
              title={
                isApprovedWorker
                  ? "Browse or search Canva designs & folders and import directly to Client Vault"
                  : "Available after account approval"
              }
              className="inline-flex shrink-0 items-center justify-center gap-1.5 rounded-xl bg-gradient-to-r from-[#00C4CC] to-[#7D2AE8] px-3.5 py-2.5 text-xs font-bold text-white shadow-sm transition-all hover:opacity-95 active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-50 cursor-pointer"
            >
              <span className="flex h-4 w-4 items-center justify-center rounded-full bg-white/20 text-[10px] font-black">
                C
              </span>
              <span>Import from Canva</span>
            </button>

            <button
              type="button"
              onClick={openCreateModal}
              disabled={!isApprovedWorker}
              title={
                isApprovedWorker
                  ? "Add a Canva, Google Drive, Figma, or client resource link"
                  : "Available after account approval"
              }
              className="inline-flex shrink-0 items-center justify-center gap-1.5 rounded-xl bg-red-600 px-4 py-2.5 text-xs font-bold text-white shadow-sm transition-all hover:bg-red-700 active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-50 cursor-pointer"
            >
              <svg
                className="h-4 w-4"
                fill="none"
                viewBox="0 0 24 24"
                stroke="currentColor"
                strokeWidth={2.2}
                aria-hidden
              >
                <path strokeLinecap="round" strokeLinejoin="round" d="M12 4.5v15m7.5-7.5h-15" />
              </svg>
              <span>+ Add Link / Data</span>
            </button>
          </div>
        </div>

        {/* Hero Smart Search Input */}
        <div className="mt-3.5">
          <div className="relative">
            <svg
              className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-zinc-400"
              fill="none"
              viewBox="0 0 24 24"
              stroke="currentColor"
              strokeWidth={2}
              aria-hidden
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                d="M21 21l-5.197-5.197m0 0A7.5 7.5 0 105.196 5.196a7.5 7.5 0 0010.607 10.607z"
              />
            </svg>
            <input
              dir="auto"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder='Smart Search: "strategy silk meadow nov", "canva mood boards", "كالندر نوفمبر", "drive ref"…'
              aria-label="Smart Search Client Vault"
              className="w-full rounded-xl border border-zinc-200/90 bg-white py-2 pl-10 pr-20 text-xs font-medium text-zinc-900 shadow-xs placeholder:text-zinc-400 transition focus:border-red-500 focus:outline-none focus:ring-2 focus:ring-red-500/15 dark:border-zinc-700 dark:bg-zinc-950 dark:text-white"
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => setSearchQuery("")}
                className="absolute right-2.5 top-1/2 -translate-y-1/2 rounded-lg bg-zinc-100 px-2 py-1 text-[10px] font-bold text-zinc-600 hover:bg-zinc-200 dark:bg-zinc-800 dark:text-zinc-300 cursor-pointer"
              >
                Clear ×
              </button>
            )}
          </div>
        </div>
      </div>

      {/* ── 2. Compact 2-Row Filter Bar (Project Rail + Category/Platform/Month Row) ── */}
      <div className="rounded-2xl border border-zinc-200/80 bg-white p-3.5 shadow-xs dark:border-zinc-800/80 dark:bg-zinc-900 space-y-2.5">
        {/* Row 1: Scrollable Client Project Selector Rail */}
        <div className="mft-no-scrollbar flex items-center gap-2 overflow-x-auto pb-0.5">
          <button
            type="button"
            onClick={() => {
              setSelectedProjectId("all");
              setSelectedPlatform("all");
              setSelectedCategory("all");
              setSelectedMonth("all");
            }}
            className={`inline-flex shrink-0 items-center gap-2 rounded-xl border px-3 py-1.5 text-xs font-semibold transition-all cursor-pointer whitespace-nowrap ${
              selectedProjectId === "all"
                ? "border-zinc-900 bg-zinc-900 text-white shadow-xs dark:border-white dark:bg-white dark:text-zinc-900"
                : "border-zinc-200/90 bg-zinc-50/70 text-zinc-700 hover:border-zinc-300 hover:bg-zinc-100 dark:border-zinc-800 dark:bg-zinc-950/60 dark:text-zinc-300"
            }`}
          >
            <span>All Projects</span>
            <span
              className={`rounded-full px-1.5 py-0.5 text-[10px] font-bold tabular-nums ${
                selectedProjectId === "all"
                  ? "bg-white/20 text-current dark:bg-zinc-900/15"
                  : "bg-zinc-200/80 text-zinc-600 dark:bg-zinc-800 dark:text-zinc-300"
              }`}
            >
              {items.length}
            </span>
          </button>

          {projectOptions.map((proj) => {
            const active = selectedProjectId === proj.id;
            const accent = getProjectAccent(proj.id);
            return (
              <button
                key={proj.id}
                type="button"
                onClick={() => {
                  setSelectedProjectId(proj.id);
                  setSelectedPlatform("all");
                  setSelectedCategory("all");
                  setSelectedMonth("all");
                }}
                className={`inline-flex shrink-0 items-center gap-2 rounded-xl border px-3 py-1.5 text-xs font-semibold transition-all cursor-pointer whitespace-nowrap ${
                  active
                    ? "border-red-500 bg-red-50 text-red-900 shadow-xs ring-1 ring-red-500/20 dark:border-red-600 dark:bg-red-950/50 dark:text-red-200"
                    : "border-zinc-200/90 bg-white text-zinc-700 hover:border-zinc-300 hover:bg-zinc-50 dark:border-zinc-800 dark:bg-zinc-950/60 dark:text-zinc-300"
                }`}
              >
                <span className={`h-2 w-2 shrink-0 rounded-full ${accent.dot}`} aria-hidden />
                <span dir="auto" className="max-w-[160px] truncate">
                  {proj.name}
                </span>
                <span
                  className={`rounded-full px-1.5 py-0.5 text-[10px] font-bold tabular-nums ${
                    active
                      ? "bg-red-600 text-white"
                      : "bg-zinc-100 text-zinc-600 dark:bg-zinc-800 dark:text-zinc-300"
                  }`}
                >
                  {proj.count}
                </span>
              </button>
            );
          })}
        </div>

        {/* Row 2: Category Pills + Platform Select + Month Select + Reset */}
        <div className="flex flex-wrap items-center gap-2 border-t border-zinc-100 pt-2.5 dark:border-zinc-800/80">
          <div className="mft-no-scrollbar flex min-w-0 flex-1 items-center gap-1.5 overflow-x-auto">
            {categoryTabs.map((cat) => {
              const active = selectedCategory === cat.slug;
              return (
                <button
                  key={cat.slug}
                  type="button"
                  onClick={() =>
                    setSelectedCategory(active && cat.slug !== "all" ? "all" : cat.slug)
                  }
                  className={`inline-flex shrink-0 items-center gap-1.5 rounded-xl border px-2.5 py-1 text-xs font-semibold transition cursor-pointer whitespace-nowrap ${
                    active
                      ? "border-red-500 bg-red-600 text-white shadow-xs"
                      : "border-zinc-200/80 bg-zinc-50/70 text-zinc-600 hover:border-zinc-300 hover:bg-zinc-100 dark:border-zinc-800 dark:bg-zinc-800/50 dark:text-zinc-300"
                  }`}
                >
                  <span aria-hidden>{cat.icon}</span>
                  <span>{cat.label}</span>
                  <span
                    className={`rounded-full px-1.5 text-[10px] tabular-nums ${
                      active
                        ? "bg-white/20 text-white"
                        : "bg-zinc-200/75 text-zinc-500 dark:bg-zinc-700/80 dark:text-zinc-300"
                    }`}
                  >
                    {cat.count}
                  </span>
                </button>
              );
            })}
          </div>

          <div className="flex shrink-0 flex-wrap items-center gap-1.5">
            <select
              value={selectedPlatform}
              onChange={(e) => setSelectedPlatform(e.target.value as VaultPlatform | "all")}
              aria-label="Filter by platform"
              className="rounded-xl border border-zinc-200 bg-zinc-50/70 px-2.5 py-1 text-xs font-semibold text-zinc-700 focus:border-red-500 focus:outline-none dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-200"
            >
              <option value="all">Platform: All ({platformCounts.all ?? 0})</option>
              {VAULT_PLATFORM_LIST.map((plat) => {
                const count = platformCounts[plat.id] ?? 0;
                return (
                  <option key={plat.id} value={plat.id}>
                    {plat.label}
                    {count > 0 ? ` (${count})` : ""}
                  </option>
                );
              })}
            </select>

            {monthOptions.length > 0 && (
              <select
                value={selectedMonth}
                onChange={(e) => setSelectedMonth(e.target.value)}
                aria-label="Filter by month"
                className="rounded-xl border border-zinc-200 bg-zinc-50/70 px-2.5 py-1 text-xs font-semibold text-zinc-700 focus:border-red-500 focus:outline-none dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-200"
              >
                <option value="all">Month: All</option>
                {monthOptions.map((m) => (
                  <option key={m.key} value={m.key}>
                    {m.key === "evergreen" ? "📌 Evergreen" : m.label} ({m.count})
                  </option>
                ))}
              </select>
            )}

            {activeFiltersCount > 0 && (
              <button
                type="button"
                onClick={clearAllFilters}
                className="rounded-xl border border-red-200/80 bg-red-50 px-2.5 py-1 text-[11px] font-semibold text-red-700 transition hover:bg-red-100 dark:border-red-900/60 dark:bg-red-950/40 dark:text-red-300 cursor-pointer"
              >
                Reset
              </button>
            )}
          </div>
        </div>
      </div>

      {/* ── 6. Results Feed ── */}
      {loadError && (
        <div className="rounded-2xl border border-red-200 bg-red-50 px-4 py-3 text-xs font-semibold text-red-700 dark:border-red-900/60 dark:bg-red-950/40 dark:text-red-300">
          {loadError}
        </div>
      )}

      {loading ? (
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          {[1, 2, 3, 4].map((n) => (
            <div
              key={n}
              className="h-36 animate-pulse rounded-2xl border border-zinc-200/80 bg-zinc-100/70 dark:border-zinc-800 dark:bg-zinc-900/60"
            />
          ))}
        </div>
      ) : searchHits.length === 0 ? (
        <div className="flex flex-col items-center justify-center rounded-2xl border border-zinc-200/85 bg-white p-10 text-center shadow-xs dark:border-zinc-800 dark:bg-zinc-900">
          <div className="flex h-12 w-12 items-center justify-center rounded-2xl bg-zinc-100 text-xl dark:bg-zinc-800">
            🗂️
          </div>
          <h3 className="mt-3 text-sm font-bold text-zinc-900 dark:text-white">
            {isSearching
              ? `No links matched "${searchQuery.trim()}"`
              : selectedProjectMeta
                ? `No Client Vault links yet for ${selectedProjectMeta.name}`
                : "No Client Vault links found"}
          </h3>
          <p className="mt-1 max-w-md text-xs text-zinc-500 dark:text-zinc-400">
            {isSearching
              ? "Try a broader term, clear active filters, or add the missing link directly."
              : "Add Canva boards, Google Drive folders, monthly strategies, calendars, references, and mood boards so the entire team can reach them in 1 click."}
          </p>
          <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
            {activeFiltersCount > 0 && (
              <button
                type="button"
                onClick={clearAllFilters}
                className="rounded-xl border border-zinc-200 bg-white px-3.5 py-2 text-xs font-semibold text-zinc-700 hover:bg-zinc-50 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-200 cursor-pointer"
              >
                Clear filters
              </button>
            )}
            {isApprovedWorker && (
              <button
                type="button"
                onClick={openCreateModal}
                className="rounded-xl bg-red-600 px-4 py-2 text-xs font-bold text-white shadow-xs hover:bg-red-700 cursor-pointer"
              >
                + Add First Link
              </button>
            )}
          </div>
        </div>
      ) : isSearching ? (
        <div className="space-y-3">
          <div className="flex items-center justify-between px-1">
            <p className="text-xs font-bold text-zinc-600 dark:text-zinc-300">
              Top {searchHits.length} Smart Search result{searchHits.length === 1 ? "" : "s"} for{" "}
              <span className="text-red-600 dark:text-red-400">&ldquo;{searchQuery.trim()}&rdquo;</span>
            </p>
            <button
              type="button"
              onClick={() => setSearchQuery("")}
              className="text-xs font-semibold text-zinc-500 hover:text-zinc-900 dark:hover:text-white cursor-pointer"
            >
              Show monthly groups
            </button>
          </div>
          <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
            {searchHits.map((hit) => renderVaultCard(hit.item, hit.matchedFields))}
          </div>
        </div>
      ) : (
        <div className="space-y-6">
          {monthGroups.map((group) => (
            <div key={group.monthKey} className="space-y-3">
              <div className="flex items-center justify-between gap-2 px-1">
                <div className="flex items-center gap-2">
                  <span className="text-sm" aria-hidden>
                    {group.monthKey === "evergreen" ? "📌" : "📅"}
                  </span>
                  <h3 className="text-xs font-extrabold uppercase tracking-wider text-zinc-700 dark:text-zinc-200">
                    {group.monthKey === "evergreen"
                      ? "Evergreen / Always-On Resources"
                      : group.monthLabel}
                  </h3>
                  <span className="rounded-full bg-zinc-100 px-2 py-0.5 text-[10px] font-bold text-zinc-600 tabular-nums dark:bg-zinc-800 dark:text-zinc-300">
                    {group.items.length}
                  </span>
                </div>
              </div>
              <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
                {group.items.map((item) => renderVaultCard(item))}
              </div>
            </div>
          ))}
        </div>
      )}

      {/* ── 7. Add / Edit Vault Link Native <dialog> ── */}
      <dialog
        ref={dialogRef}
        aria-labelledby="vault-modal-heading"
        onCancel={(e) => {
          e.preventDefault();
          setModalMode(null);
        }}
        onClick={(e) => {
          const dialog = dialogRef.current;
          if (!dialog || e.target !== dialog) return;
          if (e.clientX === 0 && e.clientY === 0) return;
          const rect = dialog.getBoundingClientRect();
          const outside =
            e.clientX < rect.left ||
            e.clientX > rect.right ||
            e.clientY < rect.top ||
            e.clientY > rect.bottom;
          if (outside) setModalMode(null);
        }}
        className="fixed inset-0 z-50 m-auto w-[min(38rem,calc(100vw-2rem))] max-h-[90vh] overflow-y-auto rounded-2xl border border-zinc-200/90 bg-white p-0 text-zinc-900 shadow-2xl overscroll-contain backdrop:bg-zinc-950/55 backdrop:backdrop-blur-xs dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-100"
      >
        {modalMode !== null && (
          <div className="p-6">
            <div className="flex items-center justify-between border-b border-zinc-200/80 pb-3.5 dark:border-zinc-800">
              <div>
                <h3
                  id="vault-modal-heading"
                  className="text-base font-bold tracking-tight text-zinc-900 dark:text-white"
                >
                  {modalMode === "create" ? "Add Client Vault Link" : "Edit Client Vault Link"}
                </h3>
                <p className="mt-0.5 text-xs text-zinc-500 dark:text-zinc-400">
                  Save Canva boards, Google Drive folders, strategies, calendars &amp; references for the team.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setModalMode(null)}
                aria-label="Close modal"
                className="rounded-xl p-2 text-zinc-400 hover:bg-zinc-100 hover:text-zinc-700 dark:hover:bg-zinc-800 dark:hover:text-zinc-200 cursor-pointer"
              >
                <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
                </svg>
              </button>
            </div>

            <form onSubmit={(e) => void handleFormSubmit(e)} className="mt-4 space-y-4">
              {formError && (
                <div className="rounded-xl border border-red-200 bg-red-50 px-3 py-2 text-xs font-semibold text-red-700 dark:border-red-900/60 dark:bg-red-950/40 dark:text-red-300">
                  {formError}
                </div>
              )}

              {/* Project */}
              <div>
                <label className="mb-1 block text-xs font-semibold text-zinc-700 dark:text-zinc-300">
                  Client Project *
                </label>
                <select
                  value={formProjectId}
                  onChange={(e) => setFormProjectId(e.target.value)}
                  disabled={modalMode === "edit"}
                  required
                  className="brutal-input disabled:cursor-not-allowed disabled:opacity-65"
                >
                  <option value="" disabled>
                    Select a project…
                  </option>
                  {projectOptions.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                      {p.clientName ? ` (${p.clientName})` : ""}
                    </option>
                  ))}
                </select>
              </div>

              {/* URL with auto-platform detection */}
              <div>
                <label className="mb-1 block text-xs font-semibold text-zinc-700 dark:text-zinc-300">
                  Resource URL (http/https) *
                </label>
                <input
                  type="url"
                  required
                  value={formUrl}
                  onChange={(e) => handleUrlChange(e.target.value)}
                  placeholder="https://www.canva.com/... or https://drive.google.com/..."
                  className="brutal-input"
                />
                <p className="mt-1 text-[10.5px] text-zinc-400">
                  Pasting a Canva, Google Drive/Docs, Figma, Notion, or Loom URL auto-selects the platform.
                </p>
              </div>

              {/* Title */}
              <div>
                <label className="mb-1 block text-xs font-semibold text-zinc-700 dark:text-zinc-300">
                  Title *
                </label>
                <input
                  dir="auto"
                  required
                  value={formTitle}
                  onChange={(e) => setFormTitle(e.target.value)}
                  placeholder="e.g. Strategy Silk Meadow Nov / Canva Mood Boards"
                  className="brutal-input"
                />
              </div>

              {/* Platform Picker */}
              <div>
                <label className="mb-1.5 block text-xs font-semibold text-zinc-700 dark:text-zinc-300">
                  Platform *
                </label>
                <div className="flex flex-wrap gap-1.5">
                  {VAULT_PLATFORM_LIST.map((p) => {
                    const active = formPlatform === p.id;
                    return (
                      <button
                        key={p.id}
                        type="button"
                        onClick={() => {
                          setFormPlatform(p.id);
                          setFormPlatformTouched(true);
                        }}
                        className={`inline-flex items-center gap-1.5 rounded-xl border px-2.5 py-1.5 text-xs font-semibold transition cursor-pointer ${
                          active
                            ? p.activeCls
                            : "border-zinc-200 bg-zinc-50 text-zinc-700 hover:bg-zinc-100 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-200"
                        }`}
                      >
                        <span className={`h-1.5 w-1.5 rounded-full ${active ? "bg-white" : p.dot}`} />
                        <span>{p.label}</span>
                      </button>
                    );
                  })}
                </div>
                {formPlatform === "other" && (
                  <input
                    dir="auto"
                    value={formPlatformLabel}
                    onChange={(e) => setFormPlatformLabel(e.target.value)}
                    placeholder="Custom platform name (e.g. Frame.io, Dropbox, Miro)…"
                    className="brutal-input mt-2"
                  />
                )}
              </div>

              {/* Category + Month Grid */}
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div>
                  <label className="mb-1 block text-xs font-semibold text-zinc-700 dark:text-zinc-300">
                    Category Tab *
                  </label>
                  <select
                    value={formCategory}
                    onChange={(e) => setFormCategory(e.target.value)}
                    className="brutal-input"
                  >
                    {VAULT_CATEGORY_PRESETS.map((c) => (
                      <option key={c.slug} value={c.slug}>
                        {c.icon} {c.label}
                      </option>
                    ))}
                    <option value={CUSTOM_CATEGORY_VALUE}>+ Custom Tab…</option>
                  </select>
                  {formCategory === CUSTOM_CATEGORY_VALUE && (
                    <input
                      dir="auto"
                      required
                      value={formCustomCategory}
                      onChange={(e) => setFormCustomCategory(e.target.value)}
                      placeholder="Custom tab name (e.g. Shoot Briefs)…"
                      className="brutal-input mt-2"
                    />
                  )}
                </div>

                <div>
                  <div className="mb-1 flex items-center justify-between">
                    <label className="text-xs font-semibold text-zinc-700 dark:text-zinc-300">
                      Month / Cycle *
                    </label>
                    <label className="inline-flex items-center gap-1.5 text-[11px] font-semibold text-sky-700 dark:text-sky-400 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={formIsEvergreen}
                        onChange={(e) => setFormIsEvergreen(e.target.checked)}
                        className="h-3.5 w-3.5 rounded accent-sky-600 cursor-pointer"
                      />
                      <span>Evergreen</span>
                    </label>
                  </div>
                  {formIsEvergreen ? (
                    <div className="rounded-xl border border-sky-200 bg-sky-50 px-3 py-2 text-xs font-semibold text-sky-800 dark:border-sky-900/60 dark:bg-sky-950/40 dark:text-sky-300">
                      📌 Evergreen (Always-On / Brand Kit)
                    </div>
                  ) : (
                    <input
                      type="month"
                      required
                      value={formMonthInput}
                      onChange={(e) => setFormMonthInput(e.target.value)}
                      className="brutal-input"
                    />
                  )}
                </div>
              </div>

              {/* Description */}
              <div>
                <label className="mb-1 block text-xs font-semibold text-zinc-700 dark:text-zinc-300">
                  Description / Notes (optional)
                </label>
                <textarea
                  dir="auto"
                  rows={2}
                  value={formDescription}
                  onChange={(e) => setFormDescription(e.target.value)}
                  placeholder="What's inside this folder or board? (e.g. All approved Reels templates + brand fonts)"
                  className="brutal-input resize-none"
                />
              </div>

              {/* Tags */}
              <div>
                <label className="mb-1 block text-xs font-semibold text-zinc-700 dark:text-zinc-300">
                  Search Tags (comma-separated, optional)
                </label>
                <input
                  dir="auto"
                  value={formTags}
                  onChange={(e) => setFormTags(e.target.value)}
                  placeholder="e.g. reels, ramadan, v2, arabic"
                  className="brutal-input"
                />
              </div>

              <div className="mt-5 flex justify-end gap-2 border-t border-zinc-200/80 pt-3.5 dark:border-zinc-800">
                <button
                  type="button"
                  onClick={() => setModalMode(null)}
                  className="brutal-btn-outline"
                >
                  Cancel
                </button>
                <button type="submit" disabled={formSaving} className="brutal-btn">
                  {formSaving
                    ? "Saving…"
                    : modalMode === "create"
                      ? "Save to Client Vault"
                      : "Save Changes"}
                </button>
              </div>
            </form>
          </div>
        )}
      </dialog>

      <CanvaImportModal
        open={canvaModalOpen}
        onClose={() => {
          setCanvaModalOpen(false);
          setCanvaOAuthError(null);
        }}
        db={db}
        auth={auth}
        uid={uid}
        workerName={workerName}
        workerEmail={workerEmail}
        workerRole={workerRole}
        isApprovedWorker={isApprovedWorker}
        projects={projectOptions}
        initialProjectId={selectedProjectId}
        existingVaultItems={items}
        oauthBannerError={canvaOAuthError}
        onClearOAuthBannerError={() => setCanvaOAuthError(null)}
      />
    </section>
  );
}
