"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Auth } from "firebase/auth";
import type { Firestore } from "firebase/firestore";
import { getFirebase } from "@/lib/firebase";
import { cairoYmd } from "@/lib/worker/cairoTime";
import { toast } from "@/lib/worker/feedback";
import {
  CANVA_SCOPES,
  extractCanvaDesignIdFromUrl,
  parseCanvaBulkInput,
  type CanvaApiErrorCode,
  type CanvaDesignItem,
  type CanvaFolderItem,
  type CanvaSearchResponse,
  type CanvaStatusResponse,
} from "@/lib/worker/canvaShared";
import {
  VAULT_CATEGORY_PRESETS,
  createWorkerVaultItem,
  formatVaultMonthLabel,
  normalizeVaultMonthKey,
  resolveVaultCategoryLabel,
  type ProjectVaultItem,
} from "@/lib/worker/projectVault";

export interface CanvaImportProjectOption {
  id: string;
  name: string;
  clientName: string | null;
  count: number;
}

export interface CanvaImportModalProps {
  open: boolean;
  onClose: () => void;
  db: Firestore;
  auth?: Auth;
  uid: string;
  workerName: string;
  workerEmail: string;
  workerRole?: string;
  isApprovedWorker: boolean;
  projects: CanvaImportProjectOption[];
  initialProjectId: string;
  existingVaultItems: ProjectVaultItem[];
  oauthBannerError?: string | null;
  onClearOAuthBannerError?: () => void;
  onImported?: (count: number, projectName: string) => void;
}

interface FolderBreadcrumb {
  id: string;
  name: string;
}

interface RowOverride {
  category: string;
  monthKey: string;
}

interface CanvaErrorPayload {
  ok?: false;
  code?: CanvaApiErrorCode;
  error?: string;
}

const QUICK_SEARCH_PILLS = [
  { label: "Calendar", query: "Calendar" },
  { label: "Mood Board", query: "Mood Board" },
  { label: "Strategy", query: "Strategy" },
  { label: "References", query: "References" },
  { label: "Brand Kit", query: "Brand Kit" },
  { label: "Reels / Video", query: "Reel" },
] as const;

function currentCairoMonthKey(): string {
  return cairoYmd(new Date()).slice(0, 7);
}

function defaultProjectSelection(
  projects: CanvaImportProjectOption[],
  initialProjectId: string,
): string {
  if (initialProjectId && initialProjectId !== "all") {
    const match = projects.find((p) => p.id === initialProjectId);
    if (match) return match.id;
  }
  return projects[0]?.id ?? "";
}

function buildFriendlyCanvaError(code: CanvaApiErrorCode | undefined, fallback?: string): string {
  if (code === "api_inactive_or_credits") {
    return (
      fallback ||
      "Canva API access or A P SCH API credits are inactive for this app. Check Canva Developer Portal → Integrations / API credits."
    );
  }
  if (code === "unauthorized" || code === "not_connected") {
    return fallback || "Your Canva session expired. Please reconnect your Canva account.";
  }
  if (code === "rate_limited") {
    return fallback || "Canva rate limit reached. Wait a few seconds and try again.";
  }
  return fallback || "Could not reach Canva Connect right now.";
}

export default function CanvaImportModal(props: CanvaImportModalProps) {
  if (!props.open) return null;
  return <CanvaImportModalInner {...props} />;
}

function CanvaImportModalInner({
  onClose,
  db,
  auth,
  uid,
  workerName,
  workerEmail,
  workerRole,
  isApprovedWorker,
  projects,
  initialProjectId,
  existingVaultItems,
  oauthBannerError,
  onClearOAuthBannerError,
  onImported,
}: CanvaImportModalProps) {
  const initialTargetId = defaultProjectSelection(projects, initialProjectId);
  const initialProjectName =
    projects.find((p) => p.id === initialTargetId)?.name ?? "";
  const initialProjectNameRef = useRef(initialProjectName);

  const [manualTargetProjectId, setManualTargetProjectId] = useState<string | null>(null);
  const targetProjectId = useMemo(() => {
    if (manualTargetProjectId && projects.some((p) => p.id === manualTargetProjectId)) {
      return manualTargetProjectId;
    }
    return defaultProjectSelection(projects, initialProjectId);
  }, [manualTargetProjectId, projects, initialProjectId]);

  const [isLocalhostOrigin, setIsLocalhostOrigin] = useState(false);

  useEffect(() => {
    if (typeof window === "undefined") return;
    if (window.location.hostname.toLowerCase() !== "localhost") return;
    let cancelled = false;
    void Promise.resolve().then(() => {
      if (!cancelled) setIsLocalhostOrigin(true);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  const buildLoopbackSwitchUrl = () => {
    if (typeof window === "undefined") return "http://127.0.0.1:3002/dashboard?tab=vault";
    const next = new URL(window.location.href);
    next.hostname = "127.0.0.1";
    if (!next.searchParams.get("tab")) {
      next.searchParams.set("tab", "vault");
    }
    const effectiveProjectId =
      targetProjectId || (initialProjectId && initialProjectId !== "all" ? initialProjectId : "");
    if (effectiveProjectId && !next.searchParams.get("project")) {
      next.searchParams.set("project", effectiveProjectId);
    }
    return next.toString();
  };

  const [statusLoading, setStatusLoading] = useState(true);
  const [statusData, setStatusData] = useState<CanvaStatusResponse | null>(null);
  const [statusError, setStatusError] = useState<string | null>(oauthBannerError ?? null);
  const [statusErrorCode, setStatusErrorCode] = useState<CanvaApiErrorCode | undefined>(undefined);

  const [connecting, setConnecting] = useState(false);
  const [disconnecting, setDisconnecting] = useState(false);
  const [copiedUri, setCopiedUri] = useState(false);

  const [browseMode, setBrowseMode] = useState<"designs" | "folder" | "bulk">("designs");
  const [searchInput, setSearchInput] = useState(initialProjectName);
  const [submittedQuery, setSubmittedQuery] = useState(initialProjectName);
  const [breadcrumbs, setBreadcrumbs] = useState<FolderBreadcrumb[]>([
    { id: "root", name: "My Canva Folders" },
  ]);

  const [designs, setDesigns] = useState<CanvaDesignItem[]>([]);
  const [folders, setFolders] = useState<CanvaFolderItem[]>([]);
  const [continuation, setContinuation] = useState<string | null>(null);
  const [searching, setSearching] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [searchErrorCode, setSearchErrorCode] = useState<CanvaApiErrorCode | undefined>(undefined);

  const [bulkRawInput, setBulkRawInput] = useState("");
  const [bulkFolderHint, setBulkFolderHint] = useState("");
  const [bulkDesigns, setBulkDesigns] = useState<CanvaDesignItem[]>([]);
  const [bulkParseNotice, setBulkParseNotice] = useState<string | null>(null);
  const [bulkSelectedIds, setBulkSelectedIds] = useState<Record<string, boolean>>({});

  const [selectedIds, setSelectedIds] = useState<Record<string, boolean>>({});
  const [overrides, setOverrides] = useState<Record<string, RowOverride>>({});
  const [brokenThumbs, setBrokenThumbs] = useState<Record<string, boolean>>({});
  const [importing, setImporting] = useState(false);

  const selectedProject = useMemo(
    () => projects.find((p) => p.id === targetProjectId) ?? null,
    [projects, targetProjectId],
  );

  // Close on Escape
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !importing) {
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose, importing]);

  const getBearerToken = useCallback(async (): Promise<string | null> => {
    const activeAuth = auth ?? getFirebase()?.auth ?? null;
    const user = activeAuth?.currentUser;
    if (!user) return null;
    try {
      return await user.getIdToken();
    } catch {
      return null;
    }
  }, [auth]);

  const existingDesignKeysForProject = useMemo(() => {
    const set = new Set<string>();
    if (!targetProjectId) return set;
    for (const item of existingVaultItems) {
      if (item.projectId !== targetProjectId) continue;
      const designId = extractCanvaDesignIdFromUrl(item.url);
      if (designId) {
        set.add(`id:${designId}`);
      }
      if (item.url) {
        set.add(`url:${item.url.trim().toLowerCase()}`);
      }
    }
    return set;
  }, [existingVaultItems, targetProjectId]);

  const isDesignAlreadyInVault = useCallback(
    (design: CanvaDesignItem): boolean => {
      if (existingDesignKeysForProject.has(`id:${design.id}`)) return true;
      return existingDesignKeysForProject.has(`url:${design.url.trim().toLowerCase()}`);
    },
    [existingDesignKeysForProject],
  );

  const runSearchFetch = useCallback(
    async (opts: {
      mode: "designs" | "folder";
      query?: string;
      folderId?: string;
      folderPath?: string;
      continuationToken?: string | null;
      append?: boolean;
    }) => {
      const append = Boolean(opts.append);
      const token = await getBearerToken();
      if (!token) {
        setSearchError("Sign in required to browse Canva designs.");
        return;
      }

      if (append) {
        setLoadingMore(true);
      } else {
        setSearching(true);
        setSearchError(null);
        setSearchErrorCode(undefined);
      }

      try {
        const params = new URLSearchParams();
        params.set("mode", opts.mode);
        if (opts.mode === "designs") {
          const cleanQ = (opts.query ?? "").trim();
          if (cleanQ) params.set("q", cleanQ);
        } else {
          params.set("folderId", opts.folderId || "root");
          if (opts.folderPath) params.set("folderPath", opts.folderPath);
        }
        if (opts.continuationToken) {
          params.set("continuation", opts.continuationToken);
        }

        const res = await fetch(`/api/canva/search?${params.toString()}`, {
          method: "GET",
          headers: { Authorization: `Bearer ${token}` },
          cache: "no-store",
        });
        const data = (await res.json().catch(() => null)) as
          | CanvaSearchResponse
          | CanvaErrorPayload
          | null;

        if (!res.ok || !data || data.ok !== true) {
          const errPayload = data as CanvaErrorPayload | null;
          const code = errPayload?.code;
          setSearchErrorCode(code);
          setSearchError(buildFriendlyCanvaError(code, errPayload?.error));
          if (res.status === 401 || code === "not_connected") {
            setStatusData((prev) =>
              prev ? { ...prev, connected: false, displayName: null } : prev,
            );
          }
          return;
        }

        if (append) {
          setDesigns((prev) => {
            const seen = new Set(prev.map((d) => d.id));
            const merged = [...prev];
            for (const item of data.items) {
              if (!seen.has(item.id)) {
                seen.add(item.id);
                merged.push(item);
              }
            }
            return merged;
          });
          setFolders((prev) => {
            const seen = new Set(prev.map((f) => f.id));
            const merged = [...prev];
            for (const f of data.folders) {
              if (!seen.has(f.id)) {
                seen.add(f.id);
                merged.push(f);
              }
            }
            return merged;
          });
        } else {
          setDesigns(data.items);
          setFolders(data.folders);
          setSelectedIds({});
          setBrokenThumbs({});
        }
        setContinuation(data.continuation ?? null);
        if (data.displayName) {
          setStatusData((prev) =>
            prev ? { ...prev, displayName: data.displayName } : prev,
          );
        }
      } catch {
        setSearchError("Network error while loading Canva items.");
      } finally {
        setSearching(false);
        setLoadingMore(false);
      }
    },
    [getBearerToken],
  );

  const loadCanvaStatus = useCallback(async () => {
    const token = await getBearerToken();
    if (!token) {
      setStatusLoading(false);
      setStatusError("Please wait for authentication to load before connecting Canva.");
      return;
    }

    try {
      const res = await fetch("/api/canva/status", {
        method: "GET",
        headers: { Authorization: `Bearer ${token}` },
        cache: "no-store",
      });
      const json = (await res.json().catch(() => null)) as
        | CanvaStatusResponse
        | CanvaErrorPayload
        | null;

      if (!res.ok || !json || json.ok !== true) {
        const errPayload = json as CanvaErrorPayload | null;
        setStatusErrorCode(errPayload?.code);
        setStatusError(errPayload?.error || "Could not verify Canva Connect status.");
        setStatusLoading(false);
        return;
      }

      setStatusData(json);
      if (!oauthBannerError) {
        setStatusError(null);
        setStatusErrorCode(undefined);
      }
      setStatusLoading(false);

      if (json.configured && json.connected) {
        await runSearchFetch({
          mode: "designs",
          query: initialProjectNameRef.current,
        });
      }
    } catch {
      setStatusError("Network error while checking Canva Connect status.");
      setStatusLoading(false);
    }
  }, [getBearerToken, oauthBannerError, runSearchFetch]);

  useEffect(() => {
    void loadCanvaStatus();
  }, [loadCanvaStatus]);

  const handleRecheckStatus = async () => {
    setStatusLoading(true);
    setStatusError(null);
    onClearOAuthBannerError?.();
    await loadCanvaStatus();
  };

  const handleConnect = async () => {
    const token = await getBearerToken();
    if (!token) {
      setStatusError("Authentication session missing. Refresh the page and try again.");
      return;
    }
    setConnecting(true);
    setStatusError(null);
    onClearOAuthBannerError?.();

    try {
      const effectiveProjectId =
        targetProjectId ||
        (initialProjectId && initialProjectId !== "all" ? initialProjectId : "");
      const returnTo = effectiveProjectId
        ? `/dashboard?tab=vault&project=${encodeURIComponent(effectiveProjectId)}`
        : "/dashboard?tab=vault";

      const res = await fetch("/api/canva/connect", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ returnTo }),
      });
      const json = (await res.json().catch(() => null)) as
        | { ok: true; authorizeUrl: string }
        | CanvaErrorPayload
        | null;

      if (!res.ok || !json || json.ok !== true || !json.authorizeUrl) {
        const errPayload = json as CanvaErrorPayload | null;
        setStatusErrorCode(errPayload?.code);
        setStatusError(errPayload?.error || "Could not start Canva authorization.");
        setConnecting(false);
        return;
      }

      window.location.assign(json.authorizeUrl);
    } catch {
      setStatusError("Could not reach Canva authorization endpoint.");
      setConnecting(false);
    }
  };

  const handleDisconnect = async () => {
    const token = await getBearerToken();
    if (!token) return;
    setDisconnecting(true);
    try {
      await fetch("/api/canva/disconnect", {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
      });
      setStatusData((prev) =>
        prev ? { ...prev, connected: false, displayName: null } : prev,
      );
      setDesigns([]);
      setFolders([]);
      setContinuation(null);
      setSelectedIds({});
      setSearchError(null);
      toast.info("Disconnected Canva account");
    } catch {
      toast.error("Could not disconnect Canva account");
    } finally {
      setDisconnecting(false);
    }
  };

  const handleCopyRedirectUri = async () => {
    const uri = statusData?.redirectUri;
    if (!uri) return;
    try {
      await navigator.clipboard.writeText(uri);
      setCopiedUri(true);
      setTimeout(() => setCopiedUri(false), 1800);
    } catch {
      toast.error("Could not copy Redirect URI");
    }
  };

  const handleSearchSubmit = async (e?: React.FormEvent, explicitQuery?: string) => {
    e?.preventDefault();
    const nextQ = (explicitQuery !== undefined ? explicitQuery : searchInput).trim();
    if (explicitQuery !== undefined) {
      setSearchInput(nextQ);
    }
    setBrowseMode("designs");
    setSubmittedQuery(nextQ);
    await runSearchFetch({ mode: "designs", query: nextQ });
  };

  const handleSwitchMode = async (nextMode: "designs" | "folder" | "bulk") => {
    if (nextMode === browseMode) return;
    setBrowseMode(nextMode);
    if (nextMode === "bulk" || !statusData?.configured || !statusData?.connected) {
      return;
    }
    if (nextMode === "designs") {
      await runSearchFetch({ mode: "designs", query: submittedQuery });
    } else {
      const currentCrumb = breadcrumbs[breadcrumbs.length - 1] ?? {
        id: "root",
        name: "My Canva Folders",
      };
      const pathStr = breadcrumbs
        .slice(1)
        .map((b) => b.name)
        .join(" / ");
      await runSearchFetch({
        mode: "folder",
        folderId: currentCrumb.id,
        folderPath: pathStr,
      });
    }
  };

  const handleOpenFolder = async (folder: CanvaFolderItem) => {
    const nextCrumbs = [...breadcrumbs, { id: folder.id, name: folder.name }];
    setBreadcrumbs(nextCrumbs);
    setBrowseMode("folder");
    const pathStr = nextCrumbs
      .slice(1)
      .map((b) => b.name)
      .join(" / ");
    await runSearchFetch({
      mode: "folder",
      folderId: folder.id,
      folderPath: pathStr,
    });
  };

  const handleClickBreadcrumb = async (index: number) => {
    const sliced = breadcrumbs.slice(0, index + 1);
    const target = sliced[sliced.length - 1] ?? { id: "root", name: "My Canva Folders" };
    setBreadcrumbs(sliced);
    setBrowseMode("folder");
    const pathStr = sliced
      .slice(1)
      .map((b) => b.name)
      .join(" / ");
    await runSearchFetch({
      mode: "folder",
      folderId: target.id,
      folderPath: pathStr,
    });
  };

  const handleLoadMore = async () => {
    if (!continuation || loadingMore || browseMode === "bulk") return;
    const currentCrumb = breadcrumbs[breadcrumbs.length - 1];
    const pathStr = breadcrumbs
      .slice(1)
      .map((b) => b.name)
      .join(" / ");
    await runSearchFetch({
      mode: browseMode,
      query: submittedQuery,
      folderId: currentCrumb?.id || "root",
      folderPath: browseMode === "folder" ? pathStr : undefined,
      continuationToken: continuation,
      append: true,
    });
  };

  const getRowCategory = (design: CanvaDesignItem): string =>
    overrides[design.id]?.category ?? design.suggestedCategory;

  const getRowMonthKey = (design: CanvaDesignItem): string =>
    overrides[design.id]?.monthKey ?? design.suggestedMonthKey;

  const updateRowOverride = (design: CanvaDesignItem, patch: Partial<RowOverride>) => {
    setOverrides((prev) => {
      const current = prev[design.id] ?? {
        category: design.suggestedCategory,
        monthKey: design.suggestedMonthKey,
      };
      return {
        ...prev,
        [design.id]: { ...current, ...patch },
      };
    });
  };

  const visibleDesigns = browseMode === "bulk" ? bulkDesigns : designs;
  const activeSelectedMap = browseMode === "bulk" ? bulkSelectedIds : selectedIds;

  const setActiveSelectedMap = (
    updater:
      | Record<string, boolean>
      | ((prev: Record<string, boolean>) => Record<string, boolean>),
  ) => {
    if (browseMode === "bulk") {
      setBulkSelectedIds(updater);
    } else {
      setSelectedIds(updater);
    }
  };

  const toggleSelectDesign = (design: CanvaDesignItem) => {
    if (isDesignAlreadyInVault(design)) return;
    setActiveSelectedMap((prev) => ({ ...prev, [design.id]: !prev[design.id] }));
  };

  const importableDesigns = useMemo(
    () => visibleDesigns.filter((d) => !isDesignAlreadyInVault(d)),
    [visibleDesigns, isDesignAlreadyInVault],
  );

  const selectedDesignsToImport = useMemo(
    () => importableDesigns.filter((d) => Boolean(activeSelectedMap[d.id])),
    [importableDesigns, activeSelectedMap],
  );

  const handleSelectAllNew = () => {
    const next: Record<string, boolean> = {};
    for (const d of importableDesigns) {
      next[d.id] = true;
    }
    setActiveSelectedMap(next);
  };

  const handleClearSelection = () => {
    setActiveSelectedMap({});
  };

  const handleParseBulk = () => {
    const parsed = parseCanvaBulkInput(bulkRawInput, {
      folderHint: bulkFolderHint.trim() || selectedProject?.name || null,
    });
    setBulkDesigns(parsed);
    if (parsed.length === 0) {
      setBulkSelectedIds({});
      setBulkParseNotice(
        "No valid Canva or http(s) links found. Paste one URL per line (`Title | url` or `url - Title`) or a JSON array.",
      );
      return;
    }
    const nextSelected: Record<string, boolean> = {};
    let dupCount = 0;
    for (const item of parsed) {
      if (isDesignAlreadyInVault(item)) {
        dupCount += 1;
      } else {
        nextSelected[item.id] = true;
      }
    }
    setBulkSelectedIds(nextSelected);
    const newCount = parsed.length - dupCount;
    setBulkParseNotice(
      dupCount > 0
        ? `Parsed ${parsed.length} unique link(s): ${newCount} ready to import, ${dupCount} already in this project's Vault.`
        : `Parsed ${parsed.length} unique link(s) — auto-categorized and ready to import.`,
    );
  };

  const handleClearBulk = () => {
    setBulkRawInput("");
    setBulkDesigns([]);
    setBulkSelectedIds({});
    setBulkParseNotice(null);
  };

  const handleImportSelected = async () => {
    if (!isApprovedWorker) {
      toast.warning("Your account must be approved before importing links into Client Vault.");
      return;
    }
    if (!selectedProject) {
      toast.error("Please select a target project first.");
      return;
    }
    if (selectedDesignsToImport.length === 0) return;

    setImporting(true);
    const actor = {
      uid,
      email: workerEmail,
      name: workerName,
      role: workerRole,
    };

    const folderContext =
      browseMode === "folder" && breadcrumbs.length > 1
        ? breadcrumbs
            .slice(1)
            .map((b) => b.name)
            .join(" / ")
        : null;

    let successCount = 0;
    const failedTitles: string[] = [];

    for (const design of selectedDesignsToImport) {
      const category = getRowCategory(design);
      const monthKey = normalizeVaultMonthKey(getRowMonthKey(design));
      const categoryLabel = resolveVaultCategoryLabel(category);
      const fallbackNote =
        browseMode === "bulk"
          ? "Imported via Canva Bulk Paste / JSON"
          : folderContext
            ? `Imported from Canva folder: ${folderContext}`
            : "Imported via Canva Connect";
      const extraNote = design.description || fallbackNote;
      const mergedTags = Array.from(
        new Set([
          ...(design.tags ?? []),
          browseMode === "bulk" ? "canva-bulk" : "canva-connect",
          category,
        ]),
      ).slice(0, 12);

      try {
        await createWorkerVaultItem(
          db,
          {
            projectId: selectedProject.id,
            projectName: selectedProject.name,
            clientName: selectedProject.clientName,
            platform: "canva",
            category,
            categoryLabel,
            monthKey,
            title: design.title,
            url: design.url,
            description: extraNote,
            tags: mergedTags,
          },
          actor,
        );
        successCount += 1;
      } catch {
        failedTitles.push(design.title);
      }
    }

    setImporting(false);

    if (successCount > 0 && failedTitles.length === 0) {
      toast.success(`Imported ${successCount} Canva design${successCount > 1 ? "s" : ""}`, {
        description: `Saved to ${selectedProject.name}`,
      });
      onImported?.(successCount, selectedProject.name);
      onClose();
      return;
    }

    if (successCount > 0) {
      toast.warning(
        `Imported ${successCount} design(s), ${failedTitles.length} failed`,
        { description: failedTitles.slice(0, 2).join(", ") },
      );
      setSelectedIds({});
    } else {
      toast.error("Could not import selected Canva designs into Client Vault.");
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/65 p-3 sm:p-5 backdrop-blur-sm"
      role="dialog"
      aria-modal="true"
      aria-labelledby="canva-import-modal-title"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !importing) {
          onClose();
        }
      }}
    >
      <div className="flex max-h-[92vh] w-full max-w-4xl flex-col overflow-hidden rounded-2xl border border-zinc-200 bg-white shadow-2xl dark:border-zinc-800 dark:bg-zinc-950">
        {/* Modal Header */}
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-zinc-200 px-4 py-3.5 sm:px-6 dark:border-zinc-800">
          <div className="flex items-center gap-3">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-gradient-to-br from-[#00C4CC] to-[#7D2AE8] text-sm font-black text-white shadow-sm">
              C
            </div>
            <div>
              <h2
                id="canva-import-modal-title"
                className="text-base font-bold text-zinc-900 dark:text-zinc-50"
              >
                Import from Canva Connect
              </h2>
              <p className="text-xs text-zinc-500 dark:text-zinc-400">
                Search designs or browse folders with automatic category &amp; month detection
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2">
            {statusData?.configured && statusData?.connected && (
              <div className="flex items-center gap-2 rounded-full border border-emerald-200 bg-emerald-50 px-3 py-1 text-xs font-medium text-emerald-800 dark:border-emerald-900/60 dark:bg-emerald-950/50 dark:text-emerald-300">
                <span className="h-2 w-2 rounded-full bg-emerald-500" />
                <span className="max-w-[140px] truncate">
                  {statusData.displayName || "Canva Connected"}
                </span>
                <button
                  type="button"
                  onClick={handleDisconnect}
                  disabled={disconnecting}
                  className="ml-1 rounded px-1.5 py-0.5 text-[11px] font-semibold text-zinc-600 transition hover:bg-emerald-100 hover:text-red-600 dark:text-zinc-300 dark:hover:bg-emerald-900/60 dark:hover:text-red-400 cursor-pointer"
                >
                  {disconnecting ? "..." : "Disconnect"}
                </button>
              </div>
            )}
            <button
              type="button"
              onClick={onClose}
              disabled={importing}
              aria-label="Close Canva import modal"
              className="rounded-lg border border-zinc-200 p-1.5 text-zinc-500 transition hover:bg-zinc-100 hover:text-zinc-900 dark:border-zinc-800 dark:text-zinc-400 dark:hover:bg-zinc-900 dark:hover:text-zinc-100 cursor-pointer"
            >
              <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.2}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
              </svg>
            </button>
          </div>
        </div>

        {/* Body */}
        <div className="flex-1 space-y-4 overflow-y-auto px-4 py-4 sm:px-6">
          {/* Localhost -> 127.0.0.1 Dev OAuth Banner */}
          {isLocalhostOrigin && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-300 bg-amber-50 px-4 py-2.5 text-xs text-amber-950 dark:border-amber-800/70 dark:bg-amber-950/40 dark:text-amber-200">
              <div>
                <span className="font-bold">Local Dev Note:</span> Canva requires{" "}
                <code className="font-mono font-semibold">127.0.0.1</code> instead of{" "}
                <code className="font-mono">localhost</code> for OAuth cookies and redirects.
              </div>
              <button
                type="button"
                onClick={() => window.location.assign(buildLoopbackSwitchUrl())}
                className="shrink-0 rounded-lg bg-amber-600 px-3 py-1.5 text-[11px] font-bold text-white transition hover:bg-amber-700 cursor-pointer"
              >
                Open on 127.0.0.1 →
              </button>
            </div>
          )}

          {/* OAuth / Status Banner Error */}
          {statusError && (
            <div
              className={`rounded-xl border px-4 py-3 text-xs ${
                statusErrorCode === "api_inactive_or_credits"
                  ? "border-amber-300 bg-amber-50 text-amber-900 dark:border-amber-800/70 dark:bg-amber-950/40 dark:text-amber-200"
                  : "border-red-300 bg-red-50 text-red-900 dark:border-red-800/70 dark:bg-red-950/40 dark:text-red-200"
              }`}
            >
              <div className="font-semibold">Canva Notice</div>
              <p className="mt-0.5">{statusError}</p>
            </div>
          )}

          {/* Target Project + 3-Tab Canva Source Switcher (Bulk Paste works even offline / unconfigured) */}
          <div className="grid grid-cols-1 gap-3 rounded-xl border border-zinc-200 bg-zinc-50/70 p-3 sm:grid-cols-12 dark:border-zinc-800 dark:bg-zinc-900/50">
            <div className="sm:col-span-5">
              <label className="mb-1 block text-[11px] font-bold uppercase tracking-wider text-zinc-500 dark:text-zinc-400">
                Target Client Vault Project
              </label>
              <select
                value={targetProjectId}
                onChange={(e) => setManualTargetProjectId(e.target.value)}
                className="w-full rounded-lg border border-zinc-300 bg-white px-3 py-2 text-xs font-medium text-zinc-900 focus:border-[#00C4CC] focus:outline-none dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-100"
              >
                {projects.length === 0 && <option value="">No projects found</option>}
                {projects.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                    {p.clientName ? ` (${p.clientName})` : ""}
                  </option>
                ))}
              </select>
            </div>

            <div className="flex flex-col justify-end sm:col-span-7">
              <div className="mb-1 text-[11px] font-bold uppercase tracking-wider text-zinc-500 dark:text-zinc-400">
                Import Source
              </div>
              <div className="grid grid-cols-3 gap-1 rounded-lg border border-zinc-200 bg-white p-1 dark:border-zinc-800 dark:bg-zinc-950">
                <button
                  type="button"
                  onClick={() => void handleSwitchMode("designs")}
                  className={`rounded-md px-2 py-1.5 text-xs font-semibold transition cursor-pointer ${
                    browseMode === "designs"
                      ? "bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-900"
                      : "text-zinc-600 hover:bg-zinc-100 dark:text-zinc-400 dark:hover:bg-zinc-900"
                  }`}
                >
                  Search Designs
                </button>
                <button
                  type="button"
                  onClick={() => void handleSwitchMode("folder")}
                  className={`rounded-md px-2 py-1.5 text-xs font-semibold transition cursor-pointer ${
                    browseMode === "folder"
                      ? "bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-900"
                      : "text-zinc-600 hover:bg-zinc-100 dark:text-zinc-400 dark:hover:bg-zinc-900"
                  }`}
                >
                  Browse Folders
                </button>
                <button
                  type="button"
                  onClick={() => void handleSwitchMode("bulk")}
                  className={`rounded-md px-2 py-1.5 text-xs font-semibold transition cursor-pointer ${
                    browseMode === "bulk"
                      ? "bg-gradient-to-r from-[#00C4CC] to-[#7D2AE8] text-white"
                      : "text-zinc-600 hover:bg-zinc-100 dark:text-zinc-400 dark:hover:bg-zinc-900"
                  }`}
                >
                  Bulk Paste / JSON
                </button>
              </div>
            </div>
          </div>

          {/* Bulk Paste / JSON Panel (always works without Canva API billing / OAuth) */}
          {browseMode === "bulk" && (
            <div className="space-y-3 rounded-xl border border-zinc-200 bg-zinc-50/70 p-4 dark:border-zinc-800 dark:bg-zinc-900/50">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h3 className="text-xs font-bold text-zinc-900 dark:text-zinc-100">
                    Paste Canva Links or JSON Array
                  </h3>
                  <p className="text-[11px] text-zinc-500 dark:text-zinc-400">
                    Works even if Canva API credits are inactive — paste links from Canva MCP, Slack, or JSON and auto-classify them before saving.
                  </p>
                </div>
              </div>

              <div>
                <label className="mb-1 block text-[11px] font-semibold text-zinc-600 dark:text-zinc-400">
                  Optional Folder / Month Hint (helps classify vague design titles)
                </label>
                <input
                  type="text"
                  value={bulkFolderHint}
                  onChange={(e) => setBulkFolderHint(e.target.value)}
                  placeholder="e.g. Silk Meadow - November 2026 or Brand Kit"
                  className="w-full rounded-lg border border-zinc-300 bg-white px-3 py-1.5 text-xs text-zinc-900 placeholder:text-zinc-400 focus:border-[#00C4CC] focus:outline-none dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-100"
                />
              </div>

              <div>
                <textarea
                  rows={5}
                  value={bulkRawInput}
                  onChange={(e) => setBulkRawInput(e.target.value)}
                  placeholder={`One link per line or JSON array (paste the FULL Canva link — share links & tokens are kept as-is):\nContent Calendar Nov | https://www.canva.com/d/sO-Vj4XP3ERlose\nhttps://www.canva.com/design/DAG123456/tokABC/edit - Mood Boards\n[{"title":"Brand Kit","url":"https://www.canva.com/design/DAGdef789/tokXYZ/edit","category":"brand-kit","monthKey":"evergreen"}]`}
                  className="w-full rounded-xl border border-zinc-300 bg-white p-3 font-mono text-[11.5px] text-zinc-900 placeholder:text-zinc-400 focus:border-[#00C4CC] focus:outline-none dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-100"
                />
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={handleParseBulk}
                    disabled={!bulkRawInput.trim()}
                    className="rounded-xl bg-[#00C4CC] px-4 py-2 text-xs font-bold text-slate-950 transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-45 cursor-pointer"
                  >
                    Parse Links
                  </button>
                  {(bulkRawInput.trim() || bulkDesigns.length > 0) && (
                    <button
                      type="button"
                      onClick={handleClearBulk}
                      className="rounded-xl border border-zinc-300 px-3 py-2 text-xs font-semibold text-zinc-700 transition hover:bg-zinc-100 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800 cursor-pointer"
                    >
                      Clear
                    </button>
                  )}
                </div>

                {bulkParseNotice && (
                  <span
                    className={`text-[11px] font-medium ${
                      bulkDesigns.length > 0
                        ? "text-emerald-700 dark:text-emerald-300"
                        : "text-amber-700 dark:text-amber-300"
                    }`}
                  >
                    {bulkParseNotice}
                  </span>
                )}
              </div>
            </div>
          )}

          {/* Loading State (Live Canva API modes) */}
          {browseMode !== "bulk" && statusLoading && (
            <div className="flex flex-col items-center justify-center gap-2 py-12 text-center">
              <div className="h-7 w-7 animate-spin rounded-full border-2 border-[#00C4CC] border-t-transparent" />
              <p className="text-xs font-medium text-zinc-500 dark:text-zinc-400">
                Checking Canva Connect OAuth status...
              </p>
            </div>
          )}

          {/* Case 1: Not Configured -> Clean Setup Panel */}
          {browseMode !== "bulk" && !statusLoading && statusData && !statusData.configured && (
            <div className="space-y-4 rounded-xl border border-amber-200 bg-amber-50/60 p-4 dark:border-amber-900/60 dark:bg-amber-950/20">
              <div>
                <h3 className="text-sm font-bold text-zinc-900 dark:text-zinc-50">
                  Canva Connect Setup Required
                </h3>
                <p className="mt-1 text-xs text-zinc-600 dark:text-zinc-300">
                  Add your Canva Connect integration credentials to the server environment (`mft-monkeys-main/.env.local`), enable the scopes below in Canva Developer Portal, and restart the server.
                </p>
              </div>

              <div className="space-y-2 rounded-lg border border-zinc-200 bg-white p-3 text-xs dark:border-zinc-800 dark:bg-zinc-900">
                <div className="font-semibold text-zinc-800 dark:text-zinc-200">
                  Required Environment Variables
                </div>
                <pre className="overflow-x-auto rounded bg-zinc-100 p-2 font-mono text-[11px] text-zinc-800 dark:bg-zinc-950 dark:text-zinc-200">
{`CANVA_CLIENT_ID=OC-AaI22_RiTucH
CANVA_CLIENT_SECRET=<your_canva_client_secret>
CANVA_REDIRECT_URI=${statusData.redirectUri}`}
                </pre>
                <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                  <div className="text-[11px] text-zinc-500 dark:text-zinc-400">
                    Authorized Redirect URL (note Canva requires <code className="font-mono">127.0.0.1</code> in local dev, not <code className="font-mono">localhost</code>)
                  </div>
                  <button
                    type="button"
                    onClick={handleCopyRedirectUri}
                    className="rounded-md border border-zinc-300 px-2.5 py-1 text-[11px] font-semibold text-zinc-700 hover:bg-zinc-100 dark:border-zinc-700 dark:text-zinc-200 dark:hover:bg-zinc-800 cursor-pointer"
                  >
                    {copiedUri ? "Copied URI ✓" : "Copy Redirect URI"}
                  </button>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                <span className="font-semibold text-zinc-700 dark:text-zinc-300">Required Scopes:</span>
                {(statusData.scopes.length > 0 ? statusData.scopes : [...CANVA_SCOPES]).map((scope) => (
                  <span
                    key={scope}
                    className="rounded-md bg-zinc-200/80 px-2 py-0.5 font-mono text-zinc-800 dark:bg-zinc-800 dark:text-zinc-200"
                  >
                    {scope}
                  </span>
                ))}
              </div>

              <div className="rounded-lg border border-zinc-200 bg-white/80 p-2.5 text-[11px] text-zinc-600 dark:border-zinc-800 dark:bg-zinc-900/60 dark:text-zinc-400">
                Tip: If Canva returns a 402/403 after connecting, activate API access /{" "}
                <strong className="text-zinc-800 dark:text-zinc-200">A P SCH API credits</strong> inside Canva Developer Portal for your integration.
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2">
                <button
                  type="button"
                  onClick={() => void handleSwitchMode("bulk")}
                  className="rounded-xl border border-zinc-300 bg-white px-3.5 py-2 text-xs font-semibold text-zinc-800 transition hover:bg-zinc-100 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-200 dark:hover:bg-zinc-800 cursor-pointer"
                >
                  Use Bulk Paste / JSON Now →
                </button>
                <button
                  type="button"
                  onClick={handleRecheckStatus}
                  className="rounded-xl bg-zinc-900 px-4 py-2 text-xs font-bold text-white transition hover:bg-zinc-800 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-zinc-200 cursor-pointer"
                >
                  Recheck Status
                </button>
              </div>
            </div>
          )}

          {/* Case 2: Configured but NOT Connected -> 1-Click Connect */}
          {browseMode !== "bulk" && !statusLoading && statusData && statusData.configured && !statusData.connected && (
            <div className="flex flex-col items-center justify-center rounded-xl border border-zinc-200 bg-zinc-50/70 px-6 py-10 text-center dark:border-zinc-800 dark:bg-zinc-900/50">
              <div className="flex h-12 w-12 items-center justify-center rounded-2xl bg-gradient-to-br from-[#00C4CC] to-[#7D2AE8] text-lg font-black text-white shadow-md">
                C
              </div>
              <h3 className="mt-3 text-base font-bold text-zinc-900 dark:text-zinc-50">
                Connect your Canva account
              </h3>
              <p className="mt-1.5 max-w-md text-xs text-zinc-600 dark:text-zinc-400">
                Authorize read-only access to browse folders, search client designs, and auto-categorize boards directly into your Client Vault.
              </p>

              <div className="mt-5 flex flex-wrap items-center justify-center gap-2">
                <button
                  type="button"
                  onClick={handleConnect}
                  disabled={connecting}
                  className="inline-flex items-center gap-2 rounded-xl bg-gradient-to-r from-[#00C4CC] to-[#7D2AE8] px-5 py-2.5 text-xs font-bold text-white shadow-sm transition hover:opacity-95 disabled:opacity-60 cursor-pointer"
                >
                  {connecting ? "Redirecting to Canva..." : "Connect Canva Account"}
                </button>
                <button
                  type="button"
                  onClick={() => void handleSwitchMode("bulk")}
                  className="rounded-xl border border-zinc-300 bg-white px-4 py-2.5 text-xs font-semibold text-zinc-800 transition hover:bg-zinc-100 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-200 dark:hover:bg-zinc-800 cursor-pointer"
                >
                  Or Paste Links / JSON Instead →
                </button>
              </div>

              <p className="mt-3 text-[11px] text-zinc-400 dark:text-zinc-500">
                Callback URI: <code className="font-mono">{statusData.redirectUri}</code>
              </p>
            </div>
          )}

          {/* Case 3: Connected -> Search Designs / Browse Folders Controls */}
          {browseMode !== "bulk" && !statusLoading && statusData && statusData.configured && statusData.connected && (
            <>

              {/* Search Bar & Quick Pills (Designs Mode) */}
              {browseMode === "designs" && (
                <div className="space-y-2">
                  <form onSubmit={(e) => void handleSearchSubmit(e)} className="flex flex-wrap gap-2">
                    <input
                      type="text"
                      value={searchInput}
                      onChange={(e) => setSearchInput(e.target.value)}
                      placeholder="Search designs by client, campaign, month, or Arabic keyword..."
                      className="min-w-[200px] flex-1 rounded-xl border border-zinc-300 bg-white px-3.5 py-2 text-xs text-zinc-900 placeholder:text-zinc-400 focus:border-[#00C4CC] focus:outline-none dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-100"
                    />
                    <button
                      type="submit"
                      disabled={searching}
                      className="rounded-xl bg-[#00C4CC] px-4 py-2 text-xs font-bold text-slate-950 transition hover:opacity-90 disabled:opacity-50 cursor-pointer"
                    >
                      {searching ? "Searching..." : "Search"}
                    </button>
                    {searchInput.trim() !== "" && (
                      <button
                        type="button"
                        onClick={() => void handleSearchSubmit(undefined, "")}
                        disabled={searching}
                        className="rounded-xl border border-zinc-300 px-3 py-2 text-xs font-semibold text-zinc-700 hover:bg-zinc-100 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-900 cursor-pointer"
                      >
                        All Recent
                      </button>
                    )}
                  </form>

                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="text-[11px] font-semibold text-zinc-400">Quick filters:</span>
                    {selectedProject && (
                      <button
                        type="button"
                        onClick={() => void handleSearchSubmit(undefined, selectedProject.name)}
                        className="rounded-full border border-[#00C4CC]/40 bg-[#00C4CC]/10 px-2.5 py-0.5 text-[11px] font-semibold text-teal-800 hover:bg-[#00C4CC]/20 dark:text-teal-300 cursor-pointer"
                      >
                        {selectedProject.name}
                      </button>
                    )}
                    {QUICK_SEARCH_PILLS.map((pill) => (
                      <button
                        key={pill.label}
                        type="button"
                        onClick={() => void handleSearchSubmit(undefined, pill.query)}
                        className="rounded-full border border-zinc-200 bg-zinc-100 px-2.5 py-0.5 text-[11px] font-medium text-zinc-700 hover:border-zinc-300 hover:bg-zinc-200 dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-300 dark:hover:bg-zinc-800 cursor-pointer"
                      >
                        {pill.label}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {/* Folder Breadcrumbs (Folder Mode) */}
              {browseMode === "folder" && (
                <div className="flex flex-wrap items-center gap-1.5 rounded-xl border border-zinc-200 bg-zinc-50 px-3 py-2 text-xs dark:border-zinc-800 dark:bg-zinc-900/60">
                  {breadcrumbs.map((crumb, idx) => {
                    const isLast = idx === breadcrumbs.length - 1;
                    return (
                      <div key={crumb.id} className="flex items-center gap-1.5">
                        {idx > 0 && <span className="text-zinc-400">/</span>}
                        <button
                          type="button"
                          onClick={() => void handleClickBreadcrumb(idx)}
                          disabled={isLast || searching}
                          className={`rounded px-1.5 py-0.5 font-medium transition ${
                            isLast
                              ? "font-bold text-zinc-900 dark:text-zinc-100"
                              : "text-zinc-600 hover:bg-zinc-200 dark:text-zinc-400 dark:hover:bg-zinc-800 cursor-pointer"
                          }`}
                        >
                          {crumb.name}
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}

              {/* Search / API Error Banner */}
              {searchError && (
                <div
                  className={`rounded-xl border px-4 py-3 text-xs ${
                    searchErrorCode === "api_inactive_or_credits"
                      ? "border-amber-300 bg-amber-50 text-amber-900 dark:border-amber-800/70 dark:bg-amber-950/40 dark:text-amber-200"
                      : "border-red-300 bg-red-50 text-red-900 dark:border-red-800/70 dark:bg-red-950/40 dark:text-red-200"
                  }`}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <div className="font-bold">
                        {searchErrorCode === "api_inactive_or_credits"
                          ? "Canva API Access / Credits Required"
                          : "Canva Request Failed"}
                      </div>
                      <p className="mt-0.5">{searchError}</p>
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      {searchErrorCode === "api_inactive_or_credits" && (
                        <button
                          type="button"
                          onClick={() => void handleSwitchMode("bulk")}
                          className="rounded-lg border border-amber-400 bg-white px-3 py-1.5 text-xs font-bold text-amber-900 hover:bg-amber-100 dark:border-amber-700 dark:bg-zinc-900 dark:text-amber-200 cursor-pointer"
                        >
                          Switch to Bulk Paste / JSON →
                        </button>
                      )}
                      {searchErrorCode === "unauthorized" && (
                        <button
                          type="button"
                          onClick={handleConnect}
                          className="rounded-lg bg-zinc-900 px-3 py-1.5 text-xs font-bold text-white dark:bg-zinc-100 dark:text-zinc-900 cursor-pointer"
                        >
                          Reconnect Canva
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              )}

              {/* Subfolders List */}
              {browseMode === "folder" && folders.length > 0 && (
                <div className="space-y-1.5">
                  <div className="text-[11px] font-bold uppercase tracking-wider text-zinc-500 dark:text-zinc-400">
                    Folders ({folders.length})
                  </div>
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
                    {folders.map((folder) => (
                      <button
                        key={folder.id}
                        type="button"
                        onClick={() => void handleOpenFolder(folder)}
                        className="flex items-center gap-2.5 rounded-xl border border-zinc-200 bg-white p-2.5 text-left transition hover:border-[#00C4CC] hover:bg-zinc-50 dark:border-zinc-800 dark:bg-zinc-900 dark:hover:border-[#00C4CC] dark:hover:bg-zinc-800/80 cursor-pointer"
                      >
                        <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-amber-100 text-amber-700 dark:bg-amber-900/40 dark:text-amber-300">
                          <svg className="h-4 w-4" fill="currentColor" viewBox="0 0 24 24">
                            <path d="M10 4H4c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V8c0-1.1-.9-2-2-2h-8l-2-2z" />
                          </svg>
                        </div>
                        <div className="min-w-0 flex-1">
                          <div className="truncate text-xs font-semibold text-zinc-900 dark:text-zinc-100">
                            {folder.name}
                          </div>
                          <div className="text-[10.5px] text-zinc-400">Open folder</div>
                        </div>
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </>
          )}

          {/* Shared Selection Bar + Design Review List (Live API OR Bulk Paste / JSON) */}
          {(browseMode === "bulk" ||
            (!statusLoading && statusData?.configured && statusData?.connected)) && (
            <>
              {browseMode !== "bulk" && searching ? (
                <div className="flex items-center justify-center gap-2 py-10 text-xs text-zinc-500 dark:text-zinc-400">
                  <div className="h-5 w-5 animate-spin rounded-full border-2 border-[#00C4CC] border-t-transparent" />
                  <span>Loading designs from Canva...</span>
                </div>
              ) : (
                <div className="space-y-2.5">
                  {visibleDesigns.length > 0 && (
                    <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                      <span className="font-semibold text-zinc-600 dark:text-zinc-400">
                        {visibleDesigns.length} design{visibleDesigns.length === 1 ? "" : "s"}{" "}
                        {browseMode === "bulk" ? "parsed" : "found"}
                      </span>
                      <div className="flex items-center gap-2">
                        {importableDesigns.length > 0 && (
                          <button
                            type="button"
                            onClick={handleSelectAllNew}
                            className="font-semibold text-[#009aa1] hover:underline dark:text-[#00C4CC] cursor-pointer"
                          >
                            Select all new ({importableDesigns.length})
                          </button>
                        )}
                        {selectedDesignsToImport.length > 0 && (
                          <button
                            type="button"
                            onClick={handleClearSelection}
                            className="font-semibold text-zinc-500 hover:underline dark:text-zinc-400 cursor-pointer"
                          >
                            Clear
                          </button>
                        )}
                      </div>
                    </div>
                  )}

                  {browseMode !== "bulk" &&
                    visibleDesigns.length === 0 &&
                    folders.length === 0 &&
                    !searchError && (
                      <div className="rounded-xl border border-dashed border-zinc-300 py-10 text-center text-xs text-zinc-500 dark:border-zinc-800 dark:text-zinc-400">
                        No designs matched here. Try a different keyword, clear the search, or browse folders.
                      </div>
                    )}

                  <div className="space-y-2">
                    {visibleDesigns.map((design) => {
                      const alreadyInVault = isDesignAlreadyInVault(design);
                      const checked = !alreadyInVault && Boolean(activeSelectedMap[design.id]);
                      const rowCategory = getRowCategory(design);
                      const rowMonthKey = getRowMonthKey(design);
                      const isEvergreen = rowMonthKey === "evergreen";

                      return (
                        <div
                          key={design.id}
                          className={`flex flex-col gap-3 rounded-xl border p-3 transition sm:flex-row sm:items-center ${
                            alreadyInVault
                              ? "border-emerald-200 bg-emerald-50/40 dark:border-emerald-900/50 dark:bg-emerald-950/20"
                              : checked
                                ? "border-[#00C4CC] bg-[#00C4CC]/5 dark:border-[#00C4CC] dark:bg-[#00C4CC]/10"
                                : "border-zinc-200 bg-white dark:border-zinc-800 dark:bg-zinc-900"
                          }`}
                        >
                          {/* Checkbox + Thumbnail */}
                          <div className="flex items-center gap-3">
                            <input
                              type="checkbox"
                              checked={alreadyInVault || checked}
                              disabled={alreadyInVault}
                              onChange={() => toggleSelectDesign(design)}
                              aria-label={`Select ${design.title}`}
                              className="h-4 w-4 rounded border-zinc-300 text-[#00C4CC] focus:ring-[#00C4CC] disabled:cursor-not-allowed disabled:opacity-60 cursor-pointer"
                            />

                            <div className="h-14 w-20 shrink-0 overflow-hidden rounded-lg border border-zinc-200 bg-zinc-100 dark:border-zinc-800 dark:bg-zinc-950">
                              {design.thumbnailUrl && !brokenThumbs[design.id] ? (
                                // Canva signed CDN URLs vary by region/bucket; unoptimized <img> avoids remotePatterns failures
                                // eslint-disable-next-line @next/next/no-img-element
                                <img
                                  src={design.thumbnailUrl}
                                  alt={design.title}
                                  referrerPolicy="no-referrer"
                                  onError={() =>
                                    setBrokenThumbs((prev) => ({ ...prev, [design.id]: true }))
                                  }
                                  className="h-full w-full object-cover"
                                />
                              ) : (
                                <div className="flex h-full w-full items-center justify-center bg-gradient-to-br from-[#00C4CC]/15 to-[#7D2AE8]/15 text-xs font-bold text-[#7D2AE8] dark:text-[#00C4CC]">
                                  Canva
                                </div>
                              )}
                            </div>

                            <div className="min-w-0 flex-1 sm:hidden">
                              <div className="truncate text-xs font-bold text-zinc-900 dark:text-zinc-100">
                                {design.title}
                              </div>
                            </div>
                          </div>

                          {/* Title + Meta + Editable Overrides */}
                          <div className="min-w-0 flex-1 space-y-1.5">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="hidden truncate text-xs font-bold text-zinc-900 sm:inline dark:text-zinc-100">
                                {design.title}
                              </span>
                              {design.pageCount && design.pageCount > 0 && (
                                <span className="rounded bg-zinc-100 px-1.5 py-0.5 text-[10px] font-medium text-zinc-600 dark:bg-zinc-800 dark:text-zinc-300">
                                  {design.pageCount}p
                                </span>
                              )}
                              {alreadyInVault && (
                                <span className="rounded-full bg-emerald-100 px-2 py-0.5 text-[10.5px] font-bold text-emerald-800 dark:bg-emerald-900/60 dark:text-emerald-300">
                                  Already in Vault ✓
                                </span>
                              )}
                              <a
                                href={design.url}
                                target="_blank"
                                rel="noopener noreferrer"
                                onClick={(e) => e.stopPropagation()}
                                className="ml-auto text-[11px] font-semibold text-[#7D2AE8] hover:underline dark:text-[#00C4CC]"
                              >
                                Open ↗
                              </a>
                            </div>

                            {!alreadyInVault && (
                              <div className="flex flex-wrap items-center gap-2 pt-0.5">
                                <label className="flex items-center gap-1 text-[11px] text-zinc-500 dark:text-zinc-400">
                                  <span>Category:</span>
                                  <select
                                    value={rowCategory}
                                    onChange={(e) =>
                                      updateRowOverride(design, { category: e.target.value })
                                    }
                                    className="rounded-md border border-zinc-200 bg-zinc-50 px-2 py-1 text-[11px] font-medium text-zinc-800 dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-200"
                                  >
                                    {VAULT_CATEGORY_PRESETS.map((preset) => (
                                      <option key={preset.slug} value={preset.slug}>
                                        {preset.label}
                                      </option>
                                    ))}
                                    {!VAULT_CATEGORY_PRESETS.some((p) => p.slug === rowCategory) && (
                                      <option value={rowCategory}>
                                        {resolveVaultCategoryLabel(rowCategory)}
                                      </option>
                                    )}
                                  </select>
                                </label>

                                <div className="flex items-center gap-1.5 text-[11px] text-zinc-500 dark:text-zinc-400">
                                  <span>Month:</span>
                                  <button
                                    type="button"
                                    onClick={() =>
                                      updateRowOverride(design, {
                                        monthKey: isEvergreen
                                          ? currentCairoMonthKey()
                                          : "evergreen",
                                      })
                                    }
                                    className={`rounded-md border px-2 py-1 text-[11px] font-semibold transition cursor-pointer ${
                                      isEvergreen
                                        ? "border-violet-300 bg-violet-100 text-violet-800 dark:border-violet-800 dark:bg-violet-950/60 dark:text-violet-300"
                                        : "border-zinc-200 bg-zinc-50 text-zinc-600 hover:bg-zinc-100 dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-300"
                                    }`}
                                  >
                                    {isEvergreen ? "Evergreen ✓" : "Set Evergreen"}
                                  </button>
                                  {!isEvergreen && (
                                    <input
                                      type="month"
                                      value={rowMonthKey}
                                      onChange={(e) =>
                                        updateRowOverride(design, {
                                          monthKey: normalizeVaultMonthKey(e.target.value),
                                        })
                                      }
                                      aria-label={`Month for ${design.title}`}
                                      className="rounded-md border border-zinc-200 bg-zinc-50 px-2 py-0.5 text-[11px] font-medium text-zinc-800 dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-200"
                                    />
                                  )}
                                  <span className="hidden text-[10.5px] text-zinc-400 md:inline">
                                    ({formatVaultMonthLabel(rowMonthKey)})
                                  </span>
                                </div>
                              </div>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>

                  {browseMode !== "bulk" && continuation && (
                    <div className="flex justify-center pt-2">
                      <button
                        type="button"
                        onClick={() => void handleLoadMore()}
                        disabled={loadingMore}
                        className="rounded-xl border border-zinc-300 bg-white px-4 py-2 text-xs font-semibold text-zinc-700 transition hover:bg-zinc-100 disabled:opacity-50 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-200 dark:hover:bg-zinc-800 cursor-pointer"
                      >
                        {loadingMore ? "Loading more..." : "Load More"}
                      </button>
                    </div>
                  )}
                </div>
              )}
            </>
          )}
        </div>

        {/* Sticky Footer */}
        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-zinc-200 bg-zinc-50 px-4 py-3 sm:px-6 dark:border-zinc-800 dark:bg-zinc-900/70">
          <div className="text-xs text-zinc-600 dark:text-zinc-400">
            {selectedProject ? (
              <>
                Importing into{" "}
                <strong className="text-zinc-900 dark:text-zinc-100">{selectedProject.name}</strong>
              </>
            ) : (
              "Select a target project to import designs"
            )}
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              disabled={importing}
              className="rounded-xl border border-zinc-300 px-3.5 py-2 text-xs font-semibold text-zinc-700 transition hover:bg-zinc-100 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800 cursor-pointer"
            >
              Close
            </button>
            <button
              type="button"
              onClick={() => void handleImportSelected()}
              disabled={
                importing ||
                (browseMode !== "bulk" && !statusData?.connected) ||
                !selectedProject ||
                selectedDesignsToImport.length === 0 ||
                !isApprovedWorker
              }
              className="rounded-xl bg-gradient-to-r from-[#00C4CC] to-[#7D2AE8] px-4 py-2 text-xs font-bold text-white shadow-sm transition hover:opacity-95 disabled:cursor-not-allowed disabled:opacity-45 cursor-pointer"
            >
              {importing
                ? "Importing..."
                : `Add Selected (${selectedDesignsToImport.length}) to Vault`}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
