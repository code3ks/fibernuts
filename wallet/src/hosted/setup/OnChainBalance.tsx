import { ccc } from "@ckb-ccc/ccc";
import { useEffect, useState } from "react";
import { ChainReader, script } from "../chain";
import { testnet } from "../funding-transaction";
import { provider } from "../provider";
import { exact } from "./progress";

type Balances = { address: string; capacity: bigint; rusd: bigint };

export function OnChainBalance({ address }: { address: string }) {
  const [balance, setBalance] = useState<Balances | null>();
  const [attempt, refresh] = useState(0);
  useEffect(() => {
    const stop = new AbortController();
    const reader = new ChainReader({ rpc: provider.rpc }, AbortSignal.any([stop.signal, AbortSignal.timeout(20_000)]));
    setBalance(undefined);
    void ccc.Address.fromString(address, testnet).then(({ script: lock }) =>
      reader.fundingCells(script(lock))).then(cells => {
        if (!stop.signal.aborted) setBalance({
          address,
          capacity: cells.reduce((sum, cell) => sum + BigInt(cell.output.capacity), 0n),
          rusd: cells.reduce((sum, cell) => cell.output.type ? sum + ccc.numLeFromBytes(cell.data) : sum, 0n),
        });
      }).catch(() => { if (!stop.signal.aborted) setBalance(null); });
    return () => stop.abort();
  }, [address, attempt]);
  return <section className="on-chain" aria-label="On-chain testnet funds">
    <div aria-live="polite">
      {balance === null ? "Couldn’t read on-chain funds." : balance?.address !== address ? "Checking on-chain funds…" :
        <><strong>{exact(balance.rusd)} RUSD · {exact(balance.capacity)} CKB</strong>
          <small>CKB includes capacity holding RUSD. Keep 200 CKB in one plain cell for recovery after funding. This stays in your wallet.</small></>}
    </div>
    <button type="button" onClick={() => refresh(n => n + 1)} disabled={balance === undefined}>Refresh</button>
  </section>;
}
