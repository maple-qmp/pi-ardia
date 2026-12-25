import { useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  Check,
  Copy,
  Loader2,
  PowerOff,
  RefreshCw,
  Terminal,
} from "lucide-react";
import type { LocaleId, NativeLaunchErrorCode } from "../../shared/protocol.ts";
import type { ConnectionPhase } from "../lib/bridge-client.ts";
import { t, translateNativeError } from "../lib/i18n.ts";
import { Button } from "./ui/button.tsx";

export interface ConnectionStatusProps {
  locale: LocaleId;
  phase: ConnectionPhase;
  reconnectAttempt: number;
  maxReconnectAttempts: number;
  errorCode: NativeLaunchErrorCode | null;
  errorMessage: string | null;
  errorDetail: string | null;
  installCommand: string | null;
  onRetry: () => void;
  onRestart: () => void;
  onReconnect: () => void;
}

export function ConnectionStatus({
  locale,
  phase,
  reconnectAttempt,
  maxReconnectAttempts,
  errorCode,
  errorMessage,
  errorDetail,
  installCommand,
  onRetry,
  onRestart,
  onReconnect,
}: ConnectionStatusProps) {
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  if (phase === "connected" || phase === "idle") return null;

  const handleCopy = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => {
        copyTimerRef.current = null;
        setCopied(false);
      }, 1800);
    } catch {
      // Ignore clipboard failures in restricted environments.
    }
  };

  if (phase === "launching" || phase === "connecting" || phase === "loading") {
    const label =
      phase === "launching"
        ? t(locale, "launching")
        : phase === "connecting"
          ? t(locale, "connecting")
          : t(locale, "loadingHistory");
    return (
      <div className="mx-3 mt-2.5 flex items-center gap-2 rounded-xl border border-border bg-card px-3 py-2 text-xs text-muted-foreground shadow-xs">
        <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-foreground/70" />
        <span className="truncate">{label}</span>
      </div>
    );
  }

  if (phase === "reconnecting") {
    return (
      <div className="mx-3 mt-2.5 flex items-center gap-2 rounded-xl border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-200">
        <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" />
        <span>
          {t(locale, "reconnecting", {
            attempt: reconnectAttempt,
            max: maxReconnectAttempts,
          })}
        </span>
      </div>
    );
  }

  if (phase === "stopped") {
    return (
      <div className="mx-3 mt-2.5 rounded-xl border border-border bg-card p-3 shadow-xs">
        <div className="flex items-start gap-2.5">
          <PowerOff className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" />
          <div className="min-w-0 flex-1 space-y-1">
            <p className="text-xs font-medium text-foreground">
              {t(locale, "stoppedTitle")}
            </p>
            <p className="text-[14px] leading-relaxed text-muted-foreground">
              {t(locale, "stoppedDesc")}
            </p>
            <div className="pt-1.5">
              <Button size="sm" onClick={onRestart}>
                <RefreshCw className="h-3 w-3" />
                {t(locale, "restart")}
              </Button>
            </div>
          </div>
        </div>
      </div>
    );
  }

  if (phase === "taken_over") {
    return (
      <div className="mx-3 mt-2.5 rounded-xl border border-border bg-card p-3 shadow-xs">
        <div className="flex items-start gap-2.5">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />
          <div className="min-w-0 flex-1 space-y-1">
            <p className="text-xs font-medium text-foreground">
              {t(locale, "takenOverTitle")}
            </p>
            <p className="text-[14px] leading-relaxed text-muted-foreground">
              {t(locale, "takenOverDesc")}
            </p>
            <div className="pt-1.5">
              <Button size="sm" variant="outline" onClick={onReconnect}>
                <RefreshCw className="h-3 w-3" />
                {t(locale, "reconnect")}
              </Button>
            </div>
          </div>
        </div>
      </div>
    );
  }

  if (phase === "disconnected") {
    return (
      <div className="mx-3 mt-2.5 rounded-xl border border-border bg-card p-3 shadow-xs">
        <div className="flex items-start gap-2.5">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" />
          <div className="min-w-0 flex-1 space-y-1">
            <p className="text-xs font-medium text-foreground">
              {t(locale, "disconnectedTitle")}
            </p>
            <p className="text-[14px] leading-relaxed text-muted-foreground">
              {t(locale, "disconnectedDesc")}
            </p>
            <div className="pt-1.5">
              <Button size="sm" variant="outline" onClick={onRetry}>
                <RefreshCw className="h-3 w-3" />
                {t(locale, "retry")}
              </Button>
            </div>
          </div>
        </div>
      </div>
    );
  }

  // phase === "error"
  const localizedReason = translateNativeError(locale, errorCode ?? undefined);
  const showDetail = errorDetail || (errorMessage && errorMessage !== localizedReason);

  return (
    <div className="mx-3 mt-2.5 rounded-xl border border-destructive/30 bg-card p-3 shadow-xs">
      <div className="flex items-start gap-2.5">
        <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-destructive" />
        <div className="min-w-0 flex-1 space-y-2">
          <div>
            <p className="text-xs font-medium text-foreground">
              {t(locale, "errorTitle")}
            </p>
            <p className="mt-0.5 text-[14px] leading-relaxed text-muted-foreground">
              {localizedReason}
            </p>
          </div>

          {installCommand && (
            <div className="space-y-1.5">
              <p className="text-[14px] text-muted-foreground">
                {t(locale, "installHint")}
              </p>
              <div className="flex items-center gap-1.5 rounded-lg border border-border bg-muted/60 px-2.5 py-2">
                <Terminal className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                <code className="min-w-0 flex-1 overflow-x-auto whitespace-nowrap font-mono text-[14px] text-foreground">
                  {installCommand}
                </code>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  onClick={() => void handleCopy(installCommand)}
                  aria-label={t(locale, "copyCommand")}
                >
                  {copied ? (
                    <Check className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />
                  ) : (
                    <Copy className="h-3.5 w-3.5" />
                  )}
                </Button>
              </div>
            </div>
          )}

          {showDetail && (
            <details className="text-[14px] text-muted-foreground">
              <summary className="cursor-pointer select-none hover:text-foreground">
                {t(locale, "errorDetail")}
              </summary>
              <pre className="mt-1 max-h-24 overflow-auto whitespace-pre-wrap break-all rounded-md border border-border bg-muted/50 p-2 font-mono text-[13.5px]">
                {[errorCode, errorMessage, errorDetail].filter(Boolean).join("\n")}
              </pre>
            </details>
          )}

          <div className="flex items-center gap-2 pt-0.5">
            <Button size="sm" onClick={onRetry}>
              <RefreshCw className="h-3 w-3" />
              {t(locale, "retry")}
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}
