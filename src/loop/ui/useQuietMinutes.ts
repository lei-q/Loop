import { useEffect, useRef, useState } from "react";

const MINUTE = 60_000;
const threshold = 2 * MINUTE;

// An unchanged poll is not progress. Start at the persisted time if available,
// otherwise measure only the inactivity we have actually observed.
export function useQuietMinutes(running: boolean, signal: string, updatedAt?: number) {
  const [minutes, setMinutes] = useState(0);
  const last = useRef({ signal, at: updatedAt || Date.now() });
  useEffect(() => {
    if (last.current.signal !== signal) {
      last.current = { signal, at: Date.now() };
      setMinutes(0);
    }
  }, [signal]);

  useEffect(() => {
    if (!running) { setMinutes(0); return; }
    const check = () => {
      const idle = Date.now() - Math.max(last.current.at, updatedAt || 0);
      setMinutes(idle >= threshold ? Math.floor(idle / MINUTE) : 0);
    };
    check();
    const timer = window.setInterval(check, 5000);
    return () => window.clearInterval(timer);
  }, [running, updatedAt]);
  return running ? minutes : 0;
}
