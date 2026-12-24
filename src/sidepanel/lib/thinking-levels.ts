// Thinking levels of the active model (ordered lowest → highest).
// Mirrors @earendil-works/pi-ai `getSupportedThinkingLevels(model)` and
// clamps unsupported levels when switching models.

export const EXTENDED_THINKING_LEVELS = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;

export interface ThinkingModelLike {
  reasoning?: boolean;
  thinkingLevelMap?: Record<string, unknown>;
  supportedThinkingLevels?: readonly unknown[];
  thinkingLevels?: readonly unknown[];
}

function normalizeLevelList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

export function deriveThinkingLevelsFromModel(
  model: ThinkingModelLike | null | undefined,
): string[] {
  if (!model) return [];
  const explicitSupported = normalizeLevelList(model.supportedThinkingLevels);
  if (explicitSupported.length > 0) return explicitSupported;

  const explicitLevels = normalizeLevelList(model.thinkingLevels);
  if (explicitLevels.length > 0) return explicitLevels;

  if (model.reasoning === true) {
    const map = model.thinkingLevelMap;
    return EXTENDED_THINKING_LEVELS.filter((level) => {
      const mapped = map?.[level];
      if (mapped === null) return false;
      if (level === "xhigh" || level === "max") {
        return mapped !== undefined;
      }
      return true;
    });
  }

  if (model.reasoning === false) {
    return ["off"];
  }

  return [];
}

export function resolveAvailableThinkingLevels(
  rpcLevels: unknown,
  model?: ThinkingModelLike | null,
): string[] {
  const normalized = normalizeLevelList(rpcLevels);
  if (normalized.length > 0) return normalized;
  return deriveThinkingLevelsFromModel(model);
}

export function clampThinkingLevel(level: string, levels: readonly string[]): string {
  if (levels.includes(level)) return level;
  return levels.length > 0 ? (levels[levels.length - 1] ?? "") : "";
}
