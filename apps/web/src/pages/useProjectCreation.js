import { useRef } from 'react';

// Retry the same in-flight intent after an uncertain response. A changed
// payload or a completed save is a fresh intent, even for the same title.
export function useProjectCreation() {
  const last = useRef(null);
  return {
    headers(body) {
      const value = JSON.stringify(body);
      if (last.current?.value !== value) last.current = { value, key: crypto.randomUUID() };
      return { 'Idempotency-Key': last.current.key };
    },
    committed() { last.current = null; },
  };
}
