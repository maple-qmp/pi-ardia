import { useCallback, useEffect, useState } from "react";
import type { ThemePreference } from "../../shared/protocol.ts";

const THEME_STORAGE_KEY = "pi_ardia_theme";

function normalizeTheme(value: unknown): ThemePreference {
  if (value === "light" || value === "dark" || value === "system") return value;
  return "system";
}

function readStoredTheme(): ThemePreference {
  try {
    return normalizeTheme(localStorage.getItem(THEME_STORAGE_KEY));
  } catch {
    return "system";
  }
}

function applyThemeClass(theme: ThemePreference): void {
  if (typeof document === "undefined") return;
  const prefersDark =
    typeof window !== "undefined" &&
    window.matchMedia?.("(prefers-color-scheme: dark)").matches;
  const isDark = theme === "dark" || (theme === "system" && prefersDark);
  document.documentElement.classList.toggle("dark", isDark);
}

export function useTheme(
  serverTheme?: ThemePreference,
  onPersist?: (theme: ThemePreference) => void,
) {
  const [theme, setThemeState] = useState<ThemePreference>(readStoredTheme);

  useEffect(() => {
    if (serverTheme && serverTheme !== theme) {
      setThemeState(serverTheme);
      try {
        localStorage.setItem(THEME_STORAGE_KEY, serverTheme);
      } catch {
        // Ignore storage errors.
      }
    }
    // Only sync when serverTheme changes externally.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [serverTheme]);

  useEffect(() => {
    applyThemeClass(theme);
    if (theme !== "system" || typeof window === "undefined" || !window.matchMedia) {
      return;
    }
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const listener = () => applyThemeClass("system");
    mq.addEventListener("change", listener);
    return () => mq.removeEventListener("change", listener);
  }, [theme]);

  const setTheme = useCallback(
    (next: ThemePreference) => {
      setThemeState(next);
      try {
        localStorage.setItem(THEME_STORAGE_KEY, next);
      } catch {
        // Ignore storage errors.
      }
      applyThemeClass(next);
      onPersist?.(next);
    },
    [onPersist],
  );

  return { theme, setTheme };
}
