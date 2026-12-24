// Typed safe accessors for Chromium/Ardia MV3 extension APIs.
// All helpers degrade cleanly when running in tests or standalone dev preview.

export interface ChromeRuntimePort {
  name: string;
  postMessage(message: unknown): void;
  disconnect(): void;
  onMessage: {
    addListener(listener: (message: unknown) => void): void;
    removeListener(listener: (message: unknown) => void): void;
  };
  onDisconnect: {
    addListener(listener: () => void): void;
    removeListener(listener: () => void): void;
  };
}

export interface ChromeRuntimeLike {
  id?: string;
  connect?(connectInfo: { name: string }): ChromeRuntimePort;
  connectNative?(application: string): ChromeRuntimePort;
  lastError?: { message?: string };
}

export interface ChromeWindowsLike {
  getCurrent?(): Promise<{ id?: number; type?: string }>;
}

export interface ChromeStorageAreaLike {
  get(keys: string | string[]): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
  remove(keys: string | string[]): Promise<void>;
}

export interface ChromeGlobalLike {
  runtime?: ChromeRuntimeLike;
  windows?: ChromeWindowsLike;
  storage?: {
    local?: ChromeStorageAreaLike;
  };
}

export function getChromeApi(): ChromeGlobalLike | null {
  const api = (globalThis as unknown as { chrome?: ChromeGlobalLike }).chrome;
  return api ?? null;
}

export function getChromeRuntime(): ChromeRuntimeLike | null {
  return getChromeApi()?.runtime ?? null;
}

export function getChromeWindows(): ChromeWindowsLike | null {
  return getChromeApi()?.windows ?? null;
}

export function getChromeStorageLocal(): ChromeStorageAreaLike | null {
  return getChromeApi()?.storage?.local ?? null;
}

const EXTENSION_ID_RE = /^[a-p]{32}$/;

export function isValidExtensionId(id?: string): id is string {
  return typeof id === "string" && EXTENSION_ID_RE.test(id);
}

export function getExtensionId(): string {
  const id = getChromeRuntime()?.id?.trim();
  return isValidExtensionId(id) ? id : "<EXTENSION_ID>";
}

export function buildInstallCommand(extensionId?: string): string {
  const candidate = extensionId?.trim();
  const id = isValidExtensionId(candidate) ? candidate : getExtensionId();
  return `pnpm native-host:install --extension-id ${id} --browser ardia`;
}

export interface KeyValueStorage {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
  remove(key: string): Promise<void>;
}

export function createBrowserStorage(): KeyValueStorage {
  return {
    async get(key: string): Promise<string | null> {
      const area = getChromeStorageLocal();
      if (area) {
        try {
          const result = await area.get(key);
          const value = result[key];
          return typeof value === "string" ? value : null;
        } catch {
          // Fall through to localStorage.
        }
      }
      try {
        return typeof localStorage !== "undefined" ? localStorage.getItem(key) : null;
      } catch {
        return null;
      }
    },
    async set(key: string, value: string): Promise<void> {
      const area = getChromeStorageLocal();
      if (area) {
        try {
          await area.set({ [key]: value });
          return;
        } catch {
          // Fall through to localStorage.
        }
      }
      try {
        if (typeof localStorage !== "undefined") localStorage.setItem(key, value);
      } catch {
        // Ignore storage errors.
      }
    },
    async remove(key: string): Promise<void> {
      const area = getChromeStorageLocal();
      if (area) {
        try {
          await area.remove(key);
          return;
        } catch {
          // Fall through to localStorage.
        }
      }
      try {
        if (typeof localStorage !== "undefined") localStorage.removeItem(key);
      } catch {
        // Ignore storage errors.
      }
    },
  };
}
