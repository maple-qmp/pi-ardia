// Detects non-retryable pi model/provider configuration errors from stderr.

const MODEL_CONFIG_ERROR = /unknown (provider|model)\b|use --list-models/i;

export function isModelConfigError(text: string): boolean {
  return MODEL_CONFIG_ERROR.test(text);
}

export class ModelConfigFallback {
  private applied = false;

  use(): boolean {
    if (this.applied) return false;
    this.applied = true;
    return true;
  }

  get used(): boolean {
    return this.applied;
  }

  reset(): void {
    this.applied = false;
  }
}
