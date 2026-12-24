// POLA-118 P0-2: 0ms composer unlock once state and history finish loading
// without loading-phase error logs. No hard 1,500ms silence wait.

export interface ComposerUnlockInput {
  connected: boolean;
  stateLoaded: boolean;
  historyLoaded: boolean;
}

export function canUnlockComposer(input: ComposerUnlockInput): boolean {
  return input.connected && input.stateLoaded && input.historyLoaded;
}
