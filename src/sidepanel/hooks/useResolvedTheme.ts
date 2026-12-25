import { useEffect, useState } from "react";
import type { ResolvedTheme } from "../lib/mermaid-runtime.ts";

function readDocumentTheme(): ResolvedTheme {
  if (typeof document === "undefined") return "light";
  return document.documentElement.classList.contains("dark") ? "dark" : "light";
}

export function useResolvedTheme(): ResolvedTheme {
  const [resolved, setResolved] = useState<ResolvedTheme>(readDocumentTheme);

  useEffect(() => {
    if (typeof document === "undefined") return;
    const sync = () => {
      const next = readDocumentTheme();
      setResolved((prev) => (prev === next ? prev : next));
    };
    sync();

    if (typeof MutationObserver === "undefined") return;
    const observer = new MutationObserver(sync);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["class"],
    });
    return () => observer.disconnect();
  }, []);

  return resolved;
}
