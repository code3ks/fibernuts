import type { ReactNode } from "react";
import { canCheckAtMint, type WalletOperation } from "../domain/operations";
import { Notice } from "./Primitives";

export function MintProgress({ operation, online, children }: {
  operation: WalletOperation;
  online: boolean;
  children: ReactNode;
}) {
  if (!canCheckAtMint(operation)) return null;
  return (
    <Notice tone={online ? "processing" : "recoverable"} title={online ? "Checking automatically" : "Checks paused"}>
      {!online && "Reconnect to the mint to resume. "}
      {children}
    </Notice>
  );
}
