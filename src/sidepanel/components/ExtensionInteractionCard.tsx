import { useState } from "react";
import { ShieldAlert } from "lucide-react";
import type { LocaleId } from "../../shared/protocol.ts";
import type { PendingExtensionInteraction } from "../lib/chat-state.ts";
import { t } from "../lib/i18n.ts";
import { Button } from "./ui/button.tsx";

export interface ExtensionInteractionCardProps {
  interaction: PendingExtensionInteraction;
  locale: LocaleId;
  onRespond: (response: {
    id: string;
    value?: string;
    confirmed?: boolean;
    cancelled?: true;
  }) => void;
}

export function ExtensionInteractionCard({
  interaction,
  locale,
  onRespond,
}: ExtensionInteractionCardProps) {
  const [inputValue, setInputValue] = useState(interaction.prefill ?? "");

  return (
    <div
      data-slot="extension-interaction-card"
      role="region"
      aria-label={interaction.title || t(locale, "interactionRequired")}
      className="rounded-xl border border-amber-500/45 bg-amber-500/10 p-3 text-xs text-foreground shadow-xs"
    >
      <div className="flex items-start gap-2">
        <ShieldAlert className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
        <div className="min-w-0 flex-1 space-y-2">
          <div>
            <div className="font-medium text-foreground">
              {interaction.title || t(locale, "interactionRequired")}
            </div>
            {interaction.message && (
              <p className="mt-0.5 whitespace-pre-wrap break-words text-[14.5px] text-muted-foreground">
                {interaction.message}
              </p>
            )}
          </div>

          {interaction.method === "confirm" && (
            <div className="flex flex-wrap items-center gap-1.5">
              <Button
                type="button"
                size="xs"
                onClick={() => onRespond({ id: interaction.id, confirmed: true })}
              >
                {t(locale, "interactionConfirm")}
              </Button>
              <Button
                type="button"
                variant="outline"
                size="xs"
                onClick={() => onRespond({ id: interaction.id, confirmed: false })}
              >
                {t(locale, "interactionCancel")}
              </Button>
            </div>
          )}

          {interaction.method === "select" && (
            <div className="flex flex-col gap-1">
              {(interaction.options ?? []).map((option) => (
                <button
                  key={option}
                  type="button"
                  onClick={() => onRespond({ id: interaction.id, value: option })}
                  className="w-full rounded-lg border border-border bg-card px-2.5 py-1.5 text-left text-[14.5px] transition-colors hover:bg-accent cursor-pointer"
                >
                  {option}
                </button>
              ))}
              <Button
                type="button"
                variant="ghost"
                size="xs"
                className="w-fit"
                onClick={() => onRespond({ id: interaction.id, cancelled: true })}
              >
                {t(locale, "interactionCancel")}
              </Button>
            </div>
          )}

          {(interaction.method === "input" || interaction.method === "editor") && (
            <div className="space-y-1.5">
              {interaction.method === "editor" ? (
                <textarea
                  value={inputValue}
                  onChange={(e) => setInputValue(e.target.value)}
                  placeholder={interaction.placeholder ?? t(locale, "interactionInputPlaceholder")}
                  rows={3}
                  className="block w-full resize-y rounded-lg border border-border bg-card px-2.5 py-1.5 text-[15px] text-foreground placeholder:text-muted-foreground/75 focus:outline-none focus:ring-2 focus:ring-ring/50"
                />
              ) : (
                <input
                  type="text"
                  value={inputValue}
                  onChange={(e) => setInputValue(e.target.value)}
                  placeholder={interaction.placeholder ?? t(locale, "interactionInputPlaceholder")}
                  className="block w-full rounded-lg border border-border bg-card px-2.5 py-1.5 text-[15px] text-foreground placeholder:text-muted-foreground/75 focus:outline-none focus:ring-2 focus:ring-ring/50"
                />
              )}
              <div className="flex items-center gap-1.5">
                <Button
                  type="button"
                  size="xs"
                  onClick={() => onRespond({ id: interaction.id, value: inputValue })}
                >
                  {t(locale, "interactionSubmit")}
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  onClick={() => onRespond({ id: interaction.id, cancelled: true })}
                >
                  {t(locale, "interactionCancel")}
                </Button>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
