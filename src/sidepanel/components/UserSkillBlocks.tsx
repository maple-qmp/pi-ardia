import { useState } from "react";
import { BookOpen, ChevronRight } from "lucide-react";
import type { LocaleId } from "../../shared/protocol.ts";
import type { ParsedSkillBlock } from "../../shared/skill-blocks.ts";
import { t } from "../lib/i18n.ts";
import { cn } from "../lib/utils.ts";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "./ui/collapsible.tsx";

export interface UserSkillBlocksProps {
  skills: readonly ParsedSkillBlock[];
  userText: string;
  locale: LocaleId;
  defaultExpanded?: boolean;
}

function SkillBlockItem({
  skill,
  locale,
  defaultExpanded = false,
}: {
  skill: ParsedSkillBlock;
  locale: LocaleId;
  defaultExpanded?: boolean;
}) {
  const [open, setOpen] = useState(defaultExpanded);
  const label = `/skill:${skill.name}`;

  return (
    <Collapsible
      open={open}
      onOpenChange={setOpen}
      data-slot="user-skill-item"
      className="min-w-0"
    >
      <CollapsibleTrigger asChild>
        <button
          type="button"
          data-slot="user-skill-trigger"
          data-skill-name={skill.name}
          aria-expanded={open}
          aria-label={t(locale, open ? "skillCollapseAria" : "skillExpandAria", {
            name: skill.name,
          })}
          className={cn(
            "inline-flex w-full max-w-full min-w-0 items-center gap-1.5 rounded-lg border border-border/75 bg-background/75 px-2 py-1 text-left text-[11.5px] leading-snug text-foreground transition-colors hover:bg-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 cursor-pointer",
          )}
        >
          <ChevronRight
            className={cn(
              "h-3 w-3 shrink-0 text-muted-foreground transition-transform duration-150",
              open && "rotate-90",
            )}
          />
          <BookOpen className="h-3 w-3 shrink-0 text-muted-foreground" />
          <span className="min-w-0 flex-1 truncate font-mono font-medium">
            {label}
          </span>
          <span className="shrink-0 whitespace-nowrap text-[10.5px] font-normal text-muted-foreground">
            {t(locale, open ? "skillCollapse" : "skillExpand")}
          </span>
        </button>
      </CollapsibleTrigger>
      <CollapsibleContent
        data-slot="user-skill-content"
        className="mt-1.5 min-w-0 overflow-hidden rounded-lg border border-border/70 bg-background/85 text-foreground"
      >
        {skill.location && (
          <div
            data-slot="user-skill-location"
            title={skill.location}
            className="truncate border-b border-border/60 bg-muted/40 px-2 py-1 font-mono text-[10px] text-muted-foreground"
          >
            {skill.location}
          </div>
        )}
        <pre
          data-slot="user-skill-raw"
          className="max-h-60 overflow-auto whitespace-pre-wrap break-words p-2 font-mono text-[11px] leading-relaxed text-foreground/90"
        >
          {skill.content}
        </pre>
      </CollapsibleContent>
    </Collapsible>
  );
}

export function UserSkillBlocks({
  skills,
  userText,
  locale,
  defaultExpanded = false,
}: UserSkillBlocksProps) {
  return (
    <div data-slot="user-skill-blocks" className="flex min-w-0 flex-col gap-2">
      <div className="flex min-w-0 flex-col gap-1.5">
        {skills.map((skill, idx) => (
          <SkillBlockItem
            key={`${skill.name}-${idx}`}
            skill={skill}
            locale={locale}
            defaultExpanded={defaultExpanded}
          />
        ))}
      </div>
      {userText && (
        <div
          data-slot="user-skill-instruction"
          className="whitespace-pre-wrap break-words text-[13.5px] leading-relaxed"
        >
          {userText}
        </div>
      )}
    </div>
  );
}
