'use client';

import { useEffect, useState } from 'react';

/**
 * The current time, safe to use while rendering.
 *
 * Calling Date.now() during render is impure (React may render more than
 * once and get different answers), which the react-hooks/purity lint rule
 * rejects. This reads the clock once when the component mounts and then
 * refreshes it on a timer from an effect, so the diary's "now" line and
 * "too late" checks stay current.
 */
export function useNow(refreshMs = 30_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), refreshMs);
    return () => clearInterval(t);
  }, [refreshMs]);
  return now;
}
