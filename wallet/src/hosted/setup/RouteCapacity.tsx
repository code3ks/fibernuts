import { useEffect, useState } from "react";
import { routeLiquidity, type Liquidity } from "../liquidity";
import { exact } from "./progress";

export function RouteCapacity({ origin, revision }: { origin: string; revision?: number }) {
  const [value, set] = useState<Liquidity | null>();
  const [attempt, refresh] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    set(undefined);
    // A remount can cancel this display read before it reaches the network.
    queueMicrotask(() => {
      if (controller.signal.aborted) return;
      void routeLiquidity(origin, controller.signal).then(
        route => { if (!controller.signal.aborted) set(route); },
        () => { if (!controller.signal.aborted) set(null); },
      );
    });
    return () => controller.abort();
  }, [origin, revision, attempt]);
  return <section className="on-chain" aria-label="RUSD mint route">
    <div aria-live="polite">
      {value === undefined ? "Checking the mint route…" : !value ? "Mint route unavailable." : <>
        <strong>Mint route · RUSD</strong>
        <small>Add cash up to {exact(value.outbound)} · Cash out up to {exact(value.inbound)}</small>
        <small>Capacity can change. Your own channel balance and fees also apply.</small>
      </>}
    </div>
    <button type="button" onClick={() => refresh(n => n + 1)} disabled={value === undefined}
      aria-label="Refresh mint route">Refresh</button>
  </section>;
}
