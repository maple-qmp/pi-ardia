import { createContext, memo, useContext, useEffect, useMemo, useRef, useState } from "react";
import hljs from "highlight.js/lib/common";
import { Check, Copy, ExternalLink, Image as ImageIcon, RefreshCw } from "lucide-react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import type { LocaleId } from "../../shared/protocol.ts";
import { t } from "../lib/i18n.ts";
import {
  isFencedCodeBlockClosed,
  isMermaidLanguage,
  type MarkdownPosition,
} from "../lib/mermaid-fence.ts";
import { classifyMarkdownImageUrl } from "../lib/url-safety.ts";
import { MermaidBlock } from "./MermaidBlock.tsx";

export interface MarkdownRendererProps {
  content: string;
  locale: LocaleId;
  streaming?: boolean;
}

const MarkdownRenderContext = createContext<{ content: string; streaming: boolean }>({
  content: "",
  streaming: false,
});

function MermaidFenceBlock({
  code,
  position,
  locale,
}: {
  code: string;
  position?: MarkdownPosition;
  locale: LocaleId;
}) {
  const { content, streaming } = useContext(MarkdownRenderContext);
  const isClosed = isFencedCodeBlockClosed(content, position);
  return (
    <MermaidBlock
      code={code}
      isClosed={isClosed}
      streaming={streaming}
      locale={locale}
    />
  );
}

export type ImageCardStatus = "idle" | "loaded" | "error";

export function imageCardReducer(
  state: ImageCardStatus,
  action: "load" | "error" | "reset",
): ImageCardStatus {
  switch (action) {
    case "load":
      return "loaded";
    case "error":
      return "error";
    case "reset":
      return "idle";
    default:
      return state;
  }
}

export interface RemoteImageCardViewProps {
  src?: string;
  alt?: string;
  locale: LocaleId;
  status: ImageCardStatus;
  onLoad?: () => void;
  onError?: () => void;
}

export function RemoteImageCardView({
  src,
  alt,
  locale,
  status,
  onLoad,
  onError,
}: RemoteImageCardViewProps) {
  const label = typeof alt === "string" && alt.trim() ? alt.trim() : "";
  const classified = classifyMarkdownImageUrl(src);

  if (classified.kind === "blocked") {
    return (
      <span className="inline-flex items-center rounded border border-border bg-muted/40 px-1.5 py-0.5 text-[15px] text-muted-foreground">
        [{label || t(locale, "blockedImage")}]
      </span>
    );
  }

  if (classified.kind === "http") {
    return (
      <span className="my-1.5 inline-flex max-w-full flex-wrap items-center gap-2 rounded-xl border border-border bg-muted/40 px-2.5 py-2 text-[15px] text-muted-foreground">
        <ImageIcon className="h-3.5 w-3.5 shrink-0" />
        <span className="min-w-0 truncate font-medium text-foreground/85">
          {label || t(locale, "externalImage")}
        </span>
        <span className="truncate font-mono text-[13.5px] opacity-80">
          {classified.host}
        </span>
        <span className="text-[14px] text-amber-700 dark:text-amber-300">
          {t(locale, "httpImageCspNote")}
        </span>
        <a
          href={classified.href}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex items-center gap-1 rounded-md border border-border bg-background px-2 py-0.5 text-[14px] text-foreground no-underline hover:bg-accent"
        >
          <ExternalLink className="h-3 w-3 shrink-0" />
          <span>{t(locale, "openInNewTab")}</span>
        </a>
      </span>
    );
  }

  if (status === "loaded") {
    return (
      <span className="my-1.5 inline-flex max-w-full flex-col gap-1.5 rounded-xl border border-border bg-muted/30 p-2">
        <img
          src={classified.href}
          alt={label || t(locale, "externalImage")}
          referrerPolicy="no-referrer"
          loading="lazy"
          onError={onError}
          className="max-h-80 max-w-full rounded-lg object-contain"
        />
        <span className="flex items-center justify-between gap-2 text-[14px] text-muted-foreground">
          <span className="min-w-0 truncate">
            {label ? `${label} · ${classified.host}` : classified.host}
          </span>
          <a
            href={classified.href}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex shrink-0 items-center gap-1 text-[14px] text-muted-foreground no-underline hover:text-foreground"
          >
            <ExternalLink className="h-3 w-3 shrink-0" />
            <span>{t(locale, "openInNewTab")}</span>
          </a>
        </span>
      </span>
    );
  }

  if (status === "error") {
    return (
      <span className="my-1.5 inline-flex max-w-full flex-wrap items-center gap-2 rounded-xl border border-destructive/30 bg-destructive/10 px-2.5 py-2 text-[15px] text-destructive">
        <ImageIcon className="h-3.5 w-3.5 shrink-0" />
        <span className="min-w-0 truncate font-medium">
          {label || t(locale, "externalImage")}
        </span>
        <span className="truncate font-mono text-[13.5px] opacity-80">
          {classified.host}
        </span>
        <span className="text-[14px]">{t(locale, "imageLoadFailed")}</span>
        <button
          type="button"
          onClick={onLoad}
          className="inline-flex items-center gap-1 rounded-md border border-destructive/30 bg-background px-2 py-0.5 text-[14px] text-foreground hover:bg-accent cursor-pointer"
        >
          <RefreshCw className="h-3 w-3 shrink-0" />
          <span>{t(locale, "retry")}</span>
        </button>
        <a
          href={classified.href}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex items-center gap-1 rounded-md border border-border bg-background px-2 py-0.5 text-[14px] text-foreground no-underline hover:bg-accent"
        >
          <ExternalLink className="h-3 w-3 shrink-0" />
          <span>{t(locale, "openInNewTab")}</span>
        </a>
      </span>
    );
  }

  return (
    <span className="my-1.5 inline-flex max-w-full flex-wrap items-center gap-2 rounded-xl border border-border bg-muted/40 px-2.5 py-2 text-[15px] text-muted-foreground">
      <ImageIcon className="h-3.5 w-3.5 shrink-0" />
      <span className="min-w-0 truncate font-medium text-foreground/85">
        {label || t(locale, "externalImage")}
      </span>
      <span className="truncate font-mono text-[13.5px] opacity-80">
        {classified.host}
      </span>
      <button
        type="button"
        onClick={onLoad}
        className="inline-flex items-center gap-1 rounded-md border border-border bg-background px-2 py-0.5 text-[14px] font-medium text-foreground transition-colors hover:bg-accent cursor-pointer"
      >
        <span>{t(locale, "loadImage")}</span>
      </button>
      <a
        href={classified.href}
        target="_blank"
        rel="noopener noreferrer"
        className="inline-flex items-center gap-1 text-[14px] text-muted-foreground no-underline hover:text-foreground"
        title={t(locale, "openInNewTab")}
        aria-label={t(locale, "openInNewTab")}
      >
        <ExternalLink className="h-3 w-3 shrink-0" />
      </a>
    </span>
  );
}

function RemoteImageCard({
  src,
  alt,
  locale,
}: {
  src?: string;
  alt?: string;
  locale: LocaleId;
}) {
  const [status, setStatus] = useState<ImageCardStatus>("idle");

  useEffect(() => {
    setStatus((prev) => imageCardReducer(prev, "reset"));
  }, [src]);

  return (
    <RemoteImageCardView
      src={src}
      alt={alt}
      locale={locale}
      status={status}
      onLoad={() => setStatus((prev) => imageCardReducer(prev, "load"))}
      onError={() => setStatus((prev) => imageCardReducer(prev, "error"))}
    />
  );
}

export function highlightCodeBlock(
  code: string,
  language: string,
  streaming = false,
): string | null {
  const trimmed = code.replace(/\n$/, "");
  if (!trimmed) return null;
  try {
    if (language && hljs.getLanguage(language)) {
      return hljs.highlight(trimmed, { language }).value;
    }
    // Defer expensive multi-grammar auto-detection until streaming finishes.
    if (streaming) return null;
    return hljs.highlightAuto(trimmed).value;
  } catch {
    return null;
  }
}

function CodeBlock({
  language,
  code,
  locale,
}: {
  language: string;
  code: string;
  locale: LocaleId;
}) {
  const { streaming } = useContext(MarkdownRenderContext);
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

  const highlighted = useMemo(
    () => highlightCodeBlock(code, language, streaming),
    [code, language, streaming],
  );

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(code.replace(/\n$/, ""));
      setCopied(true);
      if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => {
        copyTimerRef.current = null;
        setCopied(false);
      }, 1600);
    } catch {
      // Ignore clipboard failures.
    }
  };

  return (
    <div className="my-2 overflow-hidden rounded-xl border border-border bg-muted/50">
      <div className="flex h-7 items-center justify-between border-b border-border bg-muted/80 px-2.5 text-[14px] text-muted-foreground">
        <span className="font-mono lowercase">{language || "code"}</span>
        <button
          type="button"
          onClick={() => void handleCopy()}
          className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[13.5px] transition-colors hover:bg-accent hover:text-foreground cursor-pointer"
          aria-label={t(locale, "copyCode")}
        >
          {copied ? (
            <>
              <Check className="h-3 w-3 text-emerald-600 dark:text-emerald-400" />
              <span>{t(locale, "copied")}</span>
            </>
          ) : (
            <>
              <Copy className="h-3 w-3" />
              <span>{t(locale, "copy")}</span>
            </>
          )}
        </button>
      </div>
      <pre className="overflow-x-auto p-2.5 font-mono text-[15px] leading-relaxed">
        {highlighted !== null ? (
          <code
            className={`hljs ${language ? `language-${language}` : ""}`}
            dangerouslySetInnerHTML={{ __html: highlighted }}
          />
        ) : (
          <code className="hljs">{code.replace(/\n$/, "")}</code>
        )}
      </pre>
    </div>
  );
}

export const MarkdownRenderer = memo(function MarkdownRenderer({
  content,
  locale,
  streaming = false,
}: MarkdownRendererProps) {
  const renderContextValue = useMemo(
    () => ({ content, streaming }),
    [content, streaming],
  );

  const components = useMemo<Components>(
    () => ({
      a({ href, children, ...props }) {
        const classified = classifyMarkdownImageUrl(href);
        const safeHref = classified.kind === "blocked" ? null : classified.href;
        if (!safeHref) {
          return <span className="underline decoration-dotted">{children}</span>;
        }
        return (
          <a
            {...props}
            href={safeHref}
            target="_blank"
            rel="noopener noreferrer"
          >
            {children}
          </a>
        );
      },
      img({ src, alt }) {
        // Zero-click safe placeholder; never auto-renders <img> or preloads remote URLs.
        return (
          <RemoteImageCard
            src={typeof src === "string" ? src : undefined}
            alt={typeof alt === "string" ? alt : undefined}
            locale={locale}
          />
        );
      },
      pre({ children }) {
        return <>{children}</>;
      },
      code({ node, className, children, ...props }) {
        const raw = String(children ?? "");
        const match = /language-([^\s]+)/.exec(className ?? "");
        const isBlock = Boolean(match) || raw.includes("\n");
        if (isBlock) {
          const language = match?.[1] ?? "";
          if (isMermaidLanguage(language)) {
            return (
              <MermaidFenceBlock
                code={raw}
                position={node?.position}
                locale={locale}
              />
            );
          }
          return (
            <CodeBlock
              language={language}
              code={raw}
              locale={locale}
            />
          );
        }
        return (
          <code className={className} {...props}>
            {children}
          </code>
        );
      },
    }),
    [locale],
  );

  return (
    <MarkdownRenderContext.Provider value={renderContextValue}>
      <div className="pi-md text-[16.5px] leading-relaxed text-foreground">
        <ReactMarkdown remarkPlugins={[remarkGfm]} components={components}>
          {content}
        </ReactMarkdown>
      </div>
    </MarkdownRenderContext.Provider>
  );
});
