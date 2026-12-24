export function shouldRestartPiForNewSession(
  commandType: unknown,
  piRunning: boolean,
): boolean {
  return commandType === "new_session" && !piRunning;
}
