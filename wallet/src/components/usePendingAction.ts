import { useRef, useState } from "react";

export function usePendingAction<Action extends string>() {
  const [pending, setPending] = useState<Action>();
  const locked = useRef(false);

  async function run(action: Action, task: () => Promise<void>) {
    // A second click can arrive before React disables the button. Only the
    // original task may clear its indicator, even if the wallet skips a duplicate.
    if (locked.current) return;
    locked.current = true;
    setPending(action);
    try {
      await task();
    } finally {
      locked.current = false;
      setPending(undefined);
    }
  }

  return [pending, run] as const;
}
