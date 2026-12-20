import { useEffect, useState } from "react";
import { readSession } from "./operations";

// The owning component must be keyed by the same stable business ID.
export function useSessionDraft<T>(key: string, fallback: T) {
  const pair = useState(() => readSession(key, fallback));
  const [value] = pair;
  useEffect(() => {
    try { sessionStorage.setItem(key, JSON.stringify(value)); } catch { /* keep the in-memory draft */ }
  }, [key, value]);
  return pair;
}
