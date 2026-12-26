/** The provider may issue a new call id for the same operation after reconnecting. */
export function operationKey(name: string, args: unknown): string {
  // The wait limit does not affect which local command runs.
  if (name === "shell" && args && typeof args === "object") {
    const { command, cwd } = args as { command?: string; cwd?: string };
    args = { command, cwd: cwd || undefined };
  }
  return JSON.stringify([name, args], (_, value) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return value;
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, value[key]]),
    );
  });
}

export function toolFailed(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  const result = value as Record<string, unknown>;
  return (
    !!result.error ||
    result.ok === false ||
    result.status === "failed" ||
    result.status === "blocked" ||
    result.timedOut === true ||
    (typeof result.exitCode === "number" && result.exitCode !== 0)
  );
}
