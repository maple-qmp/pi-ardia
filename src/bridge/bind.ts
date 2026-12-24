// Loopback-only binding guard for pi-ardia.

export const LOOPBACK_IP = "127.0.0.1";

export function isLoopbackAddress(address: string | undefined): boolean {
  if (!address) return false;
  return (
    address === LOOPBACK_IP || address === "::1" || address === `::ffff:${LOOPBACK_IP}`
  );
}
