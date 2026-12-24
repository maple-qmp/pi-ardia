// Windows-aware path equality shared by the bridge and session matching.

export function isWindowsPath(path: string): boolean {
  return /^[a-zA-Z]:[/\\]/.test(path) || path.includes("\\");
}

export function normalizePathForMatch(path: string): string {
  return path
    .replace(/\//g, "\\")
    .replace(/[\\]+$/, "")
    .toLowerCase();
}

export function samePath(left: string | null | undefined, right: string): boolean {
  if (!left) return false;
  if (left === right) return true;
  if (isWindowsPath(left) && isWindowsPath(right)) {
    return normalizePathForMatch(left) === normalizePathForMatch(right);
  }
  return false;
}
