"use client";

import { useCallback, useEffect, useSyncExternalStore } from "react";

export type Theme = "light" | "dark" | "system";

const STORAGE_KEY = "mft.theme";
const themeListeners = new Set<() => void>();

function emitThemeChange() {
  themeListeners.forEach((fn) => fn());
}

function getSystemPrefersDark(): boolean {
  if (typeof window === "undefined") return false;
  return window.matchMedia("(prefers-color-scheme: dark)").matches;
}

function readStoredTheme(): Theme {
  if (typeof window === "undefined") return "system";
  try {
    const saved = window.localStorage.getItem(STORAGE_KEY) as Theme | null;
    return saved === "light" || saved === "dark" || saved === "system" ? saved : "system";
  } catch {
    return "system";
  }
}

export function applyTheme(theme: Theme) {
  if (typeof document === "undefined") return;
  const isDark = theme === "dark" || (theme === "system" && getSystemPrefersDark());
  const root = document.documentElement;
  if (isDark) {
    root.classList.add("dark");
  } else {
    root.classList.remove("dark");
  }
}

function subscribeTheme(callback: () => void): () => void {
  themeListeners.add(callback);
  if (typeof window === "undefined") {
    return () => {
      themeListeners.delete(callback);
    };
  }
  const mql = window.matchMedia("(prefers-color-scheme: dark)");
  const onMediaChange = () => {
    if (readStoredTheme() === "system") {
      applyTheme("system");
    }
    callback();
  };
  const onStorage = (e: StorageEvent) => {
    if (e.key === STORAGE_KEY) {
      applyTheme(readStoredTheme());
      callback();
    }
  };
  mql.addEventListener("change", onMediaChange);
  window.addEventListener("storage", onStorage);
  return () => {
    themeListeners.delete(callback);
    mql.removeEventListener("change", onMediaChange);
    window.removeEventListener("storage", onStorage);
  };
}

function getThemeSnapshot(): Theme {
  return readStoredTheme();
}

function getServerThemeSnapshot(): Theme {
  return "system";
}

function getIsDarkSnapshot(): boolean {
  const t = readStoredTheme();
  return t === "dark" || (t === "system" && getSystemPrefersDark());
}

function getServerIsDarkSnapshot(): boolean {
  return false;
}

export function useTheme() {
  const theme = useSyncExternalStore(subscribeTheme, getThemeSnapshot, getServerThemeSnapshot);
  const isDark = useSyncExternalStore(subscribeTheme, getIsDarkSnapshot, getServerIsDarkSnapshot);

  useEffect(() => {
    applyTheme(theme);
  }, [theme]);

  const setTheme = useCallback((next: Theme) => {
    try {
      window.localStorage.setItem(STORAGE_KEY, next);
    } catch {
      /* ignore */
    }
    applyTheme(next);
    emitThemeChange();
  }, []);

  const toggleTheme = useCallback(() => {
    setTheme(isDark ? "light" : "dark");
  }, [isDark, setTheme]);

  return { theme, isDark, setTheme, toggleTheme };
}
