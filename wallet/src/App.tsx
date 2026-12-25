import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ComponentType } from "react";
import { UnknownKeysetError, type Proof } from "@cashu/cashu-ts";

import { AppShell, type MintConnectionStatus } from "./components/AppShell";
import { MintSwitcher } from "./components/MintSwitcher";
import { safeErrorMessage } from "./domain/errors";
import type { AppScreen } from "./domain/navigation";
import {
  addPaymentObserved,
  canCheckAtMint,
  createOperationId,
  isChangePending,
  operationNeedsAttention,
  recordPaidInvoice,
  type AddCashOperation,
  type CashOutOperation,
  type ReceiveOperation,
  type SendOperation,
  type WalletOperation,
} from "./domain/operations";
import {
  createOperatorSettlementDeclaration,
  createSettlementContext,
  type SettlementContext,
} from "./domain/settlement-context";
import { normalizeMintUrl, validatePaymentRequest, type DecodedPaymentRequest } from "./lib/payment-request";
import { mintChoices, PUBLIC_RUSD_MINT } from "./lib/mint-profiles";
import {
  loadActiveMint,
  loadWalletSnapshot,
  saveActiveMint,
  saveWalletSnapshot,
  type WalletSnapshot,
} from "./lib/storage";
import {
  DEFAULT_UNIT,
  FibernutsWallet,
  MintCompatibilityError,
  asMeltQuote,
  mintQuoteIsPaid,
  mintQuoteIsUnpaid,
  storeMeltQuote,
  sumProofs,
  units,
  type MeltQuote,
  type MintProfile,
  type MintQuote,
  type PreparedMint,
  type PreparedSend,
} from "./lib/wallet";
import { ActivityScreen, OperationDetailScreen } from "./screens/ActivityScreen";
import { AddCashScreen, type InvoiceRequest } from "./screens/AddCashScreen";
import { CashOutScreen, type CashOutPreparation } from "./screens/CashOutScreen";
import { HomeScreen } from "./screens/HomeScreen";
import { MintScreen } from "./screens/MintScreen";
import { PayScreen, type OutgoingPreparation } from "./screens/PayScreen";
import { RequestScreen } from "./screens/RequestScreen";
import { RUSD } from "./hosted/profile";

const hostedBuild = ["public", "hosted"].includes(import.meta.env.MODE);
const DEFAULT_MINT = import.meta.env.VITE_MINT_URL ??
  (!hostedBuild && window.location.port === "5174" ? window.location.origin : PUBLIC_RUSD_MINT);
const publicTestnet = hostedBuild && DEFAULT_MINT === PUBLIC_RUSD_MINT;
const channelScreen = "fibernuts:channel-transfer-open";
const pinnedAsset = publicTestnet && !import.meta.env.VITE_ASSET_CODE_HASH &&
  !import.meta.env.VITE_ASSET_HASH_TYPE && !import.meta.env.VITE_ASSET_ARGS ? RUSD : undefined;
const OPERATOR_SETTLEMENT = createOperatorSettlementDeclaration({
  mintUrl: DEFAULT_MINT,
  network: import.meta.env.VITE_NETWORK_LABEL || (publicTestnet ? "Pudge Testnet / Fiber" : undefined),
  assetCodeHash: pinnedAsset?.codeHash ?? import.meta.env.VITE_ASSET_CODE_HASH,
  assetHashType: pinnedAsset?.hashType ?? import.meta.env.VITE_ASSET_HASH_TYPE,
  assetArgs: pinnedAsset?.args ?? import.meta.env.VITE_ASSET_ARGS,
});
const MINTS = mintChoices(OPERATOR_SETTLEMENT, import.meta.env.VITE_SUSD_MINT_URL, window.location.origin);

function describe(reason: unknown): string {
  return safeErrorMessage(reason);
}

function isUnknownKeysetError(reason: unknown): boolean {
  if (reason instanceof UnknownKeysetError) return true;
  if (!(reason instanceof Error)) return false;
  return reason.name === "UnknownKeysetError" || /(?:unknown keyset|keyset ID.*known keysets)/i.test(reason.message);
}

function safeHost(value: string): string {
  try {
    return new URL(value).host;
  } catch {
    return value;
  }
}

function replaceOperation(operations: WalletOperation[], next: WalletOperation): WalletOperation[] {
  const exists = operations.some((operation) => operation.id === next.id);
  return exists
    ? operations.map((operation) => (operation.id === next.id ? next : operation))
    : [next, ...operations];
}

function proofFingerprint(proofs: Proof[]): string {
  const identities = proofs.map((proof) => [proof.id, proof.secret, units(proof.amount)] as const);
  identities.sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right)));
  return JSON.stringify(identities);
}

function assertSingleUseRequestAvailable(request: DecodedPaymentRequest, operations: WalletOperation[]): void {
  if (!request.singleUse || !request.id) return;
  const existing = operations.find(
    (operation) => operation.kind === "send" && operation.requestId === request.id && operation.state !== "reclaimed",
  );
  if (existing) {
    throw new Error("This single-use request already has a payment operation. Open Activity to check or recover it.");
  }
}

function assertMeltQuoteAvailable(quoteId: string, operations: WalletOperation[]): void {
  const existing = operations.find(
    (operation) => operation.kind === "cashout" && operation.quote.quote === quoteId,
  );
  if (existing) {
    throw new Error("This cash-out quote already has an operation. Open Activity to check its stored result.");
  }
}

function asMintQuote(operation: AddCashOperation, checked?: MintQuote): MintQuote {
  return {
    ...checked,
    quote: operation.quoteId,
    request: operation.invoice,
    amount: operation.amount,
    unit: operation.unit,
  } as unknown as MintQuote;
}

export interface HostedUI {
  Entry: ComponentType<{ onOpen: () => void }>;
  Screen: ComponentType<{ context: SettlementContext; status: MintConnectionStatus; onDone: () => void; retryMint: () => void;
    account: import("./hosted/settlement").Account }>;
  returning: boolean;
  subscribe: (notify: () => void) => () => void;
  busy: () => boolean;
  leave(): void;
  release(): void;
  openTransfer(profile: string): void;
}

const noSubscription = () => () => {};
const idle = () => false;

export default function App({ hosted }: { hosted?: HostedUI }) {
  // Another tab may have changed its active mint while JoyID was open.
  // The callback belongs only to the initiating tab's RUSD channel.
  const [mintUrl, setMintUrl] = useState(() =>
    hosted?.returning && DEFAULT_MINT === PUBLIC_RUSD_MINT ? PUBLIC_RUSD_MINT : loadActiveMint(DEFAULT_MINT));
  // Switch the identity, balance and all temporary payment state in the same render.
  return <WalletSession key={mintUrl} mintUrl={mintUrl} onSelectMint={setMintUrl}
    hosted={mintUrl === PUBLIC_RUSD_MINT ? hosted : undefined} />;
}

function WalletSession({ mintUrl, onSelectMint, hosted }: {
  mintUrl: string; onSelectMint: (url: string) => void; hosted?: HostedUI;
}) {
  const choice = MINTS.choices.find((item) => item.mintUrl === mintUrl);
  const [snapshot, setSnapshot] = useState<WalletSnapshot>(() => loadWalletSnapshot(mintUrl));
  const [wallet, setWallet] = useState<FibernutsWallet | null>(null);
  const [profile, setProfile] = useState<MintProfile | null>(null);
  const [mintStatus, setStatus] = useState<MintConnectionStatus>("connecting");
  const [connected, setConnected] = useState(navigator.onLine);
  const status = !connected && mintStatus !== "incompatible" ? "offline" : mintStatus;
  const hostedBusy = useSyncExternalStore(hosted?.subscribe ?? noSubscription, hosted?.busy ?? idle);
  const [connectionError, setConnectionError] = useState<string | null>(null);
  const [screen, setScreen] = useState<AppScreen>(hosted?.returning ? "setup" : "home");
  const [selectedOperationId, setSelectedOperationId] = useState<string | null>(null);
  const [invoice, setInvoice] = useState<InvoiceRequest>();
  const [reloadKey, setReloadKey] = useState(0);
  const [toast, setToast] = useState<string | null>(null);
  const [inFlightOperationIds, setInFlightOperationIds] = useState<Set<string>>(() => new Set());
  const snapshotRef = useRef(snapshot);
  const inFlightRef = useRef(new Set<string>());
  const pendingChannel = hosted && snapshot.operations.filter(op =>
    "hosted" in op && op.hosted && operationNeedsAttention(op));
  const transfer = pendingChannel?.length === 1 ? pendingChannel[0] : undefined;
  const transferProfile = transfer && "hosted" in transfer && transfer.hosted?.profile;

  // A navigation hint only. The saved operation and signer must independently
  // agree before the channel screen can resume a submitted payment.
  useEffect(() => {
    if (!hosted || hosted.returning) return;
    try {
      if (sessionStorage.getItem(channelScreen) !== "1") return;
      sessionStorage.removeItem(channelScreen);
    } catch { return; }
    if (transferProfile) {
      hosted.openTransfer(transferProfile);
      setScreen("setup");
    }
  }, [hosted]);

  useEffect(() => {
    if (screen !== "setup" || !transferProfile) return;
    try { sessionStorage.setItem(channelScreen, "1"); } catch { return; }
    return () => {
      try { sessionStorage.removeItem(channelScreen); } catch { /* Optional navigation hint. */ }
    };
  }, [screen, transferProfile]);

  useEffect(() => {
    const update = () => {
      setConnected(navigator.onLine);
      if (navigator.onLine && mintStatus === "offline") setReloadKey(key => key + 1);
    };
    window.addEventListener("offline", update);
    window.addEventListener("online", update);
    return () => {
      window.removeEventListener("offline", update);
      window.removeEventListener("online", update);
    };
  }, [mintStatus]);

  useEffect(() => {
    if (screen !== "setup" || mintStatus !== "offline") return;
    const reconnect = () => {
      if (navigator.onLine && !document.hidden) setReloadKey(key => key + 1);
    };
    const timer = window.setTimeout(reconnect, 15_000);
    document.addEventListener("visibilitychange", reconnect);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", reconnect);
    };
  }, [screen, mintStatus]);

  const unit = wallet?.unit ?? snapshot.unit ?? choice?.unit ?? profile?.unit ?? DEFAULT_UNIT;
  const awaitingProofUnit = Boolean(choice && !snapshot.unit && snapshot.proofs.length);
  const metadataSource = wallet ? "mint_response" : choice && !snapshot.unit ? "operator_configuration" : "stored_operation";
  const settlementContext = useMemo(
    () => createSettlementContext({
      mintUrl,
      mintName: wallet ? profile?.name : undefined,
      unit,
      operatorDeclaration: choice ?? OPERATOR_SETTLEMENT,
      metadataSource,
    }),
    [choice, metadataSource, mintUrl, profile, unit, wallet],
  );

  useEffect(() => {
    if (choice?.unit !== "susd") return;
    const title = document.title;
    document.title = "FiberNuts | SUSD on Pudge testnet";
    return () => { document.title = title; };
  }, [choice]);

  const commitSnapshot = useCallback(
    (next: WalletSnapshot) => {
      saveWalletSnapshot(mintUrl, next, localStorage, snapshotRef.current);
      snapshotRef.current = next;
      setSnapshot(next);
    },
    [mintUrl],
  );

  const persistOperation = useCallback(
    (operation: WalletOperation, proofs?: Proof[], clearMatchingRequest = false) => {
      const current = snapshotRef.current;
      const next: WalletSnapshot = {
        version: current.version,
        unit: current.unit,
        proofs: proofs ?? current.proofs,
        operations: replaceOperation(current.operations, operation),
        openRequest:
          clearMatchingRequest && operation.kind === "receive" && operation.requestId === current.openRequest?.id
            ? undefined
            : current.openRequest,
      };
      commitSnapshot(next);
      return operation;
    },
    [commitSnapshot],
  );

  useEffect(() => {
    let cancelled = false;
    setWallet(null);
    setProfile(null);
    setStatus("connecting");
    setConnectionError(null);

    const nextWallet = new FibernutsWallet(mintUrl, choice?.unit);
    void nextWallet
      .load()
      .then(() => {
        if (cancelled) return;
        const current = snapshotRef.current;
        if (current.unit && current.unit !== nextWallet.unit) {
          setProfile(nextWallet.profile);
          setStatus("incompatible");
          setConnectionError(
            `Stored wallet value is bound to ${current.unit.toUpperCase()}, but this mint now advertises ${nextWallet.ticker}. No proofs or operations were changed.`,
          );
          return;
        }
        if (choice && !nextWallet.recognizesProofKeysets(current.proofs)) {
          throw new MintCompatibilityError(
            "Stored proofs do not match this mint's keysets. The original wallet data is unchanged.",
          );
        }
        if (!current.unit) {
          const bound = {
            ...current,
            unit: nextWallet.unit,
            operations: current.operations.filter((operation) => operation.unit.toLowerCase() === nextWallet.unit),
            openRequest: current.openRequest?.unit.toLowerCase() === nextWallet.unit ? current.openRequest : undefined,
          };
          saveWalletSnapshot(mintUrl, bound, localStorage, current);
          snapshotRef.current = bound;
          setSnapshot(bound);
        }
        setWallet(nextWallet);
        setProfile(nextWallet.profile);
        setStatus("online");
      })
      .catch((reason: unknown) => {
        if (cancelled) return;
        if (reason instanceof MintCompatibilityError) {
          setProfile(nextWallet.profile);
          setStatus("incompatible");
        } else {
          setStatus("offline");
        }
        setConnectionError(describe(reason));
      });

    return () => {
      cancelled = true;
    };
  }, [choice, mintUrl, reloadKey]);

  useEffect(() => {
    if (!toast) return;
    const timeout = window.setTimeout(() => setToast(null), 3200);
    return () => window.clearTimeout(timeout);
  }, [toast]);

  const runLocked = useCallback(async <T,>(id: string, task: () => Promise<T>): Promise<T | undefined> => {
    if (inFlightRef.current.has(id)) return undefined;
    inFlightRef.current.add(id);
    setInFlightOperationIds((current) => new Set(current).add(id));
    try {
      return await task();
    } finally {
      inFlightRef.current.delete(id);
      setInFlightOperationIds((current) => {
        const next = new Set(current);
        next.delete(id);
        return next;
      });
    }
  }, []);

  const prepareOutgoing = useCallback(
    async (request: DecodedPaymentRequest): Promise<OutgoingPreparation> => {
      if (!wallet) throw new Error("The mint is not reachable.");
      const proofs = snapshotRef.current.proofs;
      const balance = sumProofs(proofs);
      assertSingleUseRequestAvailable(request, snapshotRef.current.operations);
      validatePaymentRequest(request, mintUrl, wallet.ticker, balance);
      const prepared = await wallet.prepareSend(request.amount, proofs);
      return {
        request: request.encoded,
        prepared,
        balance,
        debit: prepared.debit,
        fee: prepared.fee,
        proofFingerprint: proofFingerprint(proofs),
      };
    },
    [mintUrl, wallet],
  );

  const createOutgoing = useCallback(
    async (request: DecodedPaymentRequest, preparation: OutgoingPreparation): Promise<SendOperation> => {
      if (!wallet) throw new Error("The mint is not reachable.");
      const currentProofs = snapshotRef.current.proofs;
      assertSingleUseRequestAvailable(request, snapshotRef.current.operations);
      validatePaymentRequest(request, mintUrl, wallet.ticker, sumProofs(currentProofs));
      if (
        preparation.request !== request.encoded ||
        preparation.proofFingerprint !== proofFingerprint(currentProofs)
      ) {
        throw new Error("The wallet balance changed. Review the recalculated amount before paying.");
      }
      saveWalletSnapshot(mintUrl, snapshotRef.current);
      const prepared: PreparedSend = preparation.prepared;
      const now = Date.now();
      if (prepared.mode === "offline") {
        const operation: SendOperation = {
          id: createOperationId(),
          kind: "send",
          state: "awaiting_acceptance",
          amount: request.amount,
          createdAt: now,
          updatedAt: now,
          mintUrl,
          unit: wallet.unit,
          context: settlementContext,
          note: request.description,
          requestId: request.id,
          token: wallet.encodeProofs(prepared.send),
          fee: prepared.fee,
        };
        persistOperation(operation, prepared.keep);
        return operation;
      }

      const preparing: SendOperation = {
        id: createOperationId(),
        kind: "send",
        state: "preparing",
        amount: request.amount,
        createdAt: now,
        updatedAt: now,
        mintUrl,
        unit: wallet.unit,
        context: settlementContext,
        note: request.description,
        requestId: request.id,
        swap: prepared.swap,
        fee: prepared.fee,
      };
      persistOperation(preparing, prepared.swap.unselectedProofs ?? []);
      const completed = await runLocked(preparing.id, async () => {
        try {
          saveWalletSnapshot(mintUrl, snapshotRef.current);
          const result = await wallet.completePreparedSend(prepared.swap);
          const ready: SendOperation = {
            ...preparing,
            state: "awaiting_acceptance",
            updatedAt: Date.now(),
            token: result.token,
            swap: undefined,
          };
          persistOperation(ready, [...snapshotRef.current.proofs, ...result.change]);
          return ready;
        } catch (reason) {
          const recoverable: SendOperation = {
            ...preparing,
            state: "recovery_required",
            updatedAt: Date.now(),
            error: `Token preparation is stored for retry. ${describe(reason)}`,
          };
          persistOperation(recoverable);
          return recoverable;
        }
      });
      return completed ?? preparing;
    },
    [mintUrl, persistOperation, runLocked, settlementContext, wallet],
  );

  const settleReceive = useCallback(
    async (operation: ReceiveOperation): Promise<ReceiveOperation> => {
      if (!wallet) throw new Error("The mint is not reachable.");
      let latest = operation;
      try {
        if (!latest.swap) {
          if (!latest.token) throw new Error("The stored token is not available for recovery.");
          const token = latest.token;
          const checking: ReceiveOperation = { ...latest, state: "checking", updatedAt: Date.now(), error: undefined };
          persistOperation(checking);
          latest = checking;
          let swap;
          try {
            swap = await wallet.prepareReceive(token);
          } catch (reason) {
            const unresolved: ReceiveOperation = {
              ...checking,
              state: isUnknownKeysetError(reason) ? "rejected" : "recoverable",
              updatedAt: Date.now(),
              error: isUnknownKeysetError(reason)
                ? `The issuing mint does not recognize this token's keyset. ${describe(reason)}`
                : `Token validation could not finish. The bearer token remains stored. ${describe(reason)}`,
            };
            persistOperation(unresolved);
            return unresolved;
          }
          if (latest.requestedAmount !== undefined && swap.amount !== latest.requestedAmount) {
            const rejected: ReceiveOperation = {
              ...checking,
              state: "rejected",
              amount: swap.amount,
              updatedAt: Date.now(),
              error: `The token settles to ${wallet.ticker} ${swap.amount} units, but the open request requires ${latest.requestedAmount}. It was not claimed.`,
            };
            persistOperation(rejected);
            return rejected;
          }
          const tokenState = await wallet.checkTokenState(token);
          if (tokenState === "spent" || tokenState === "mixed") {
            const rejected: ReceiveOperation = {
              ...checking,
              state: tokenState === "spent" ? "spent" : "rejected",
              updatedAt: Date.now(),
              error: tokenState === "spent"
                ? "These bearer proofs were already spent. No value was added to this wallet."
                : "The token contains conflicting proof states. It cannot be settled as one payment.",
            };
            persistOperation(rejected);
            return rejected;
          }
          if (tokenState === "pending") {
            const recoverable: ReceiveOperation = {
              ...checking,
              state: "recoverable",
              updatedAt: Date.now(),
              error: "These proofs are pending at the mint. The token is stored and will be checked again.",
            };
            persistOperation(recoverable);
            return recoverable;
          }
          latest = {
            ...checking,
            state: "securing",
            amount: swap.amount,
            updatedAt: Date.now(),
            swap,
          };
          persistOperation(latest);
        }
        if (!latest.swap) throw new Error("Prepared receive recovery data is unavailable.");
        saveWalletSnapshot(mintUrl, snapshotRef.current);
        const received = await wallet.completePreparedReceive(latest.swap);
        const settled: ReceiveOperation = {
          ...latest,
          state: "settled",
          updatedAt: Date.now(),
          token: undefined,
          swap: undefined,
          error: undefined,
        };
        persistOperation(settled, [...snapshotRef.current.proofs, ...received], true);
        setToast(`${received.length} fresh ${wallet.ticker} proofs stored`);
        return settled;
      } catch (reason) {
        let state: ReceiveOperation["state"] = "recoverable";
        if (!latest.swap && latest.token) {
          try {
            const tokenState = await wallet.checkTokenState(latest.token);
            if (tokenState === "spent") state = "spent";
            if (tokenState === "mixed") state = "rejected";
          } catch {
            state = "recoverable";
          }
        }
        const recoverable: ReceiveOperation = {
          ...latest,
          state,
          updatedAt: Date.now(),
          error: describe(reason),
        };
        persistOperation(recoverable);
        return recoverable;
      }
    },
    [mintUrl, persistOperation, wallet],
  );

  const receiveToken = useCallback(
    async (token: string, note: string, onStored: (id: string) => void): Promise<void> => {
      if (!wallet) throw new Error("The mint is not reachable.");
      const inspected = wallet.inspectTokenEnvelope(token);
      if (normalizeMintUrl(inspected.mint) !== normalizeMintUrl(mintUrl)) {
        throw new Error(`This token was issued by ${safeHost(inspected.mint)}, not the active mint.`);
      }
      if (inspected.unit !== wallet.unit.toLowerCase()) {
        throw new Error(`This token is denominated in ${inspected.unit.toUpperCase()}, not ${wallet.ticker}.`);
      }
      saveWalletSnapshot(mintUrl, snapshotRef.current);
      const now = Date.now();
      const openRequest = snapshotRef.current.openRequest;
      const operation: ReceiveOperation = {
        id: createOperationId(),
        kind: "receive",
        state: "detected",
        amount: inspected.amount,
        createdAt: now,
        updatedAt: now,
        mintUrl,
        unit: wallet.unit,
        context: settlementContext,
        note,
        requestId: openRequest?.id,
        requestedAmount: openRequest?.amount,
        token: token.trim(),
      };
      persistOperation(operation);
      onStored(operation.id);
      await runLocked(operation.id, () => settleReceive(operation));
    },
    [mintUrl, persistOperation, runLocked, settlementContext, settleReceive, wallet],
  );

  const requestAdd = useCallback(
    async (amount: number) => {
      await runLocked("mint-quote", async () => {
        setInvoice({ state: "creating", amount });
        try {
          if (!wallet) throw new Error("The mint is not reachable.");
          const quote = await wallet.requestMint(amount);
          const now = Date.now();
          const operation: AddCashOperation = {
            id: createOperationId(),
            kind: "add",
            state: "awaiting_payment",
            amount,
            createdAt: now,
            updatedAt: now,
            mintUrl,
            unit: wallet.unit,
            context: settlementContext,
            quoteId: quote.quote,
            invoice: quote.request,
            expiry: quote.expiry ?? undefined,
          };
          persistOperation(operation);
          setInvoice({ state: "ready", operationId: operation.id });
        } catch (reason) {
          setInvoice({ state: "failed", amount, message: safeErrorMessage(reason, "The mint invoice could not be created.") });
        }
      });
    },
    [mintUrl, persistOperation, runLocked, settlementContext, wallet],
  );

  const refreshAdd = useCallback(
    async ({ id }: AddCashOperation): Promise<void> => {
      if (!wallet) throw new Error("The mint is not reachable.");
      await runLocked(id, async () => {
        const operation = snapshotRef.current.operations.find(item => item.id === id);
        if (operation?.kind !== "add" || !canCheckAtMint(operation)) return;
        let latest = operation;
        try {
          const checked = await wallet.checkMintQuote(asMintQuote(operation));
          const paid = mintQuoteIsPaid(checked);
          if (!paid) {
            if (addPaymentObserved(operation) || !mintQuoteIsUnpaid(checked)) {
              throw new Error("The mint could not confirm the invoice status. Keep the original quote and do not pay again.");
            }
            if (operation.expiry && operation.expiry * 1000 < Date.now()) {
              persistOperation({ ...operation, state: "expired", updatedAt: Date.now(), error: "The Fiber invoice expired before payment was observed." });
            } else if (operation.state === "recoverable") {
              persistOperation({ ...operation, state: "awaiting_payment", updatedAt: Date.now(), error: undefined });
            }
            return;
          }

          let issuing: AddCashOperation = {
            ...operation,
            state: "payment_observed",
            updatedAt: Date.now(),
            error: undefined,
          };
          persistOperation(issuing);
          latest = issuing;

          if (!issuing.outputData || !issuing.keysetId) {
            const prepared = await wallet.prepareMint(asMintQuote(issuing, checked));
            issuing = {
              ...issuing,
              state: "issuing",
              updatedAt: Date.now(),
              outputData: prepared.outputData,
              keysetId: prepared.keysetId,
              legacySignature: prepared.legacySignature,
              payloadSignature: prepared.payloadSignature,
            };
            persistOperation(issuing);
            latest = issuing;
          }

          if (!issuing.outputData || !issuing.keysetId) {
            throw new Error("Prepared mint recovery data was not available after persistence.");
          }

          const prepared: PreparedMint = {
            outputData: issuing.outputData,
            keysetId: issuing.keysetId,
            legacySignature: issuing.legacySignature,
            payloadSignature: issuing.payloadSignature,
          };
          saveWalletSnapshot(mintUrl, snapshotRef.current);
          const proofs = await wallet.completeMint(asMintQuote(issuing, checked), prepared);
          const settled: AddCashOperation = {
            ...issuing,
            state: "settled",
            updatedAt: Date.now(),
            outputData: undefined,
            keysetId: undefined,
            legacySignature: undefined,
            payloadSignature: undefined,
            error: undefined,
          };
          persistOperation(settled, [...snapshotRef.current.proofs, ...proofs]);
          setToast(`${wallet.ticker} ecash issued and stored`);
        } catch (reason) {
          persistOperation({
            ...latest,
            state: latest.state === "payment_observed" ? "payment_observed" : "recoverable",
            updatedAt: Date.now(),
            error: describe(reason),
          });
          throw reason;
        }
      });
    },
    [mintUrl, persistOperation, runLocked, wallet],
  );

  const quoteCashOut = useCallback(
    async (invoice: string): Promise<MeltQuote> => {
      if (!wallet) throw new Error("The mint is not reachable.");
      const quote = await runLocked("melt-quote", () => wallet.requestMelt(invoice));
      if (!quote) throw new Error("A cash-out quote is already being requested.");
      return quote;
    },
    [runLocked, wallet],
  );

  const prepareCashOut = useCallback(
    async (quote: MeltQuote): Promise<CashOutPreparation> => {
      if (!wallet) throw new Error("The mint is not reachable.");
      const proofs = snapshotRef.current.proofs;
      const balance = sumProofs(proofs);
      const prepared = await wallet.prepareMelt(quote, proofs);
      return {
        quote,
        prepared,
        balance,
        maximumDebit: units(quote.amount) + units(quote.fee_reserve) + prepared.inputFee,
        proofFingerprint: proofFingerprint(proofs),
      };
    },
    [wallet],
  );

  const refreshCashOut = useCallback(
    async (operation: CashOutOperation): Promise<void> => {
      if (!wallet) throw new Error("The mint is not reachable.");
      await runLocked(operation.id, async () => {
        const current = snapshotRef.current.operations.find((item) => item.id === operation.id);
        if (current?.kind !== "cashout" || !operationNeedsAttention(current)) return;
        let latest = current;
        try {
          const stored = asMeltQuote(latest.quote);
          const checked = isChangePending(latest) ? stored : await wallet.checkMeltQuote(stored);
          if (checked.state === "PAID") {
            const change = await wallet.recoverMeltChange(checked, latest);
            persistOperation(
              recordPaidInvoice(latest, change, Date.now()),
              [...snapshotRef.current.proofs, ...(change ?? [])],
            );
            if (change) setToast("Fiber invoice reported paid");
            return;
          }

          if (checked.state === "PENDING") {
            persistOperation({
              ...latest,
              state: "pending",
              updatedAt: Date.now(),
              quote: { ...latest.quote, state: "PENDING" },
              error: undefined,
            });
            return;
          }

          if (!latest.reservedProofs?.length) {
            throw new Error("The payment is unpaid, but no reserved proofs are available for recovery.");
          }
          if (!latest.recoverySwap) {
            const proofState = await wallet.checkProofsState(latest.reservedProofs);
            if (proofState !== "unspent") {
              persistOperation({
                ...latest,
                state: "unknown",
                updatedAt: Date.now(),
                error: `The quote is unpaid, but its reserved proofs are ${proofState}.`,
              });
              return;
            }
            const recoverySwap = await wallet.prepareReceive(wallet.encodeProofs(latest.reservedProofs));
            latest = {
              ...latest,
              state: "unknown",
              updatedAt: Date.now(),
              recoverySwap,
              error: "The mint confirmed the payment was unpaid. Recovering the reserved proofs.",
            };
            persistOperation(latest);
          }
          if (!latest.recoverySwap) throw new Error("Prepared cash-out recovery data is unavailable.");
          saveWalletSnapshot(mintUrl, snapshotRef.current);
          const recovered = await wallet.completePreparedReceive(latest.recoverySwap);
          persistOperation(
            {
              ...latest,
              state: "failed",
              updatedAt: Date.now(),
              quote: { ...latest.quote, state: "UNPAID" },
              reservedProofs: undefined,
              outputData: undefined,
              keysetId: undefined,
              recoverySwap: undefined,
              error: "The mint confirmed the payment was unpaid. Reserved value was recovered.",
            },
            [...snapshotRef.current.proofs, ...recovered],
          );
        } catch (reason) {
          persistOperation({ ...latest, state: "unknown", updatedAt: Date.now(), error: describe(reason) });
          throw reason;
        }
      });
    },
    [mintUrl, persistOperation, runLocked, wallet],
  );

  const confirmCashOut = useCallback(
    async (preparation: CashOutPreparation, onReserved: (id: string) => void): Promise<void> => {
      if (!wallet) throw new Error("The mint is not reachable.");
      const currentProofs = snapshotRef.current.proofs;
      assertMeltQuoteAvailable(preparation.quote.quote, snapshotRef.current.operations);
      if (preparation.proofFingerprint !== proofFingerprint(currentProofs)) {
        throw new Error("The wallet balance changed. Review the recalculated maximum debit before cashing out.");
      }
      const { quote, prepared } = preparation;
      saveWalletSnapshot(mintUrl, snapshotRef.current);
      const now = Date.now();
      const operation: CashOutOperation = {
        id: createOperationId(),
        kind: "cashout",
        state: "dispatching",
        amount: units(quote.amount),
        createdAt: now,
        updatedAt: now,
        mintUrl,
        unit: wallet.unit,
        context: settlementContext,
        invoice: quote.request,
        quote: storeMeltQuote(quote),
        cashuFee: prepared.inputFee,
        reservedProofs: prepared.reservedProofs,
        outputData: prepared.outputData,
        keysetId: prepared.keysetId,
      };
      persistOperation(operation, prepared.keep);
      onReserved(operation.id);

      await runLocked(operation.id, async () => {
        try {
          const result = await wallet.executeMelt(quote, prepared);
          if (result.state === "PAID") {
            const paid = recordPaidInvoice(operation, result.change, Date.now());
            persistOperation(paid, [...snapshotRef.current.proofs, ...(result.change ?? [])]);
            return;
          }
          const unresolved: CashOutOperation = {
            ...operation,
            state: result.state === "PENDING" ? "pending" : "unknown",
            updatedAt: Date.now(),
            quote: { ...operation.quote, state: result.state },
            outputData: result.outputData,
            error: result.state === "UNPAID" ? "The mint returned unpaid; check status to recover reserved value." : undefined,
          };
          persistOperation(unresolved);
        } catch (reason) {
          const unknown: CashOutOperation = {
            ...operation,
            state: "unknown",
            updatedAt: Date.now(),
            error: describe(reason),
          };
          persistOperation(unknown);
        }
      });
    },
    [mintUrl, persistOperation, runLocked, settlementContext, wallet],
  );

  const refreshSend = useCallback(
    async (operation: SendOperation): Promise<void> => {
      if (!wallet) return;
      await runLocked(operation.id, async () => {
        if (operation.swap) {
          try {
            saveWalletSnapshot(mintUrl, snapshotRef.current);
            if (operation.token) {
              const proofs = await wallet.completePreparedReceive(operation.swap);
              persistOperation(
                { ...operation, state: "reclaimed", updatedAt: Date.now(), token: undefined, swap: undefined, error: undefined },
                [...snapshotRef.current.proofs, ...proofs],
              );
              setToast("Unclaimed token reclaimed");
            } else {
              const result = await wallet.completePreparedSend(operation.swap);
              persistOperation(
                { ...operation, state: "awaiting_acceptance", updatedAt: Date.now(), token: result.token, swap: undefined, error: undefined },
                [...snapshotRef.current.proofs, ...result.change],
              );
              setToast("Outgoing token prepared");
            }
          } catch (reason) {
            persistOperation({ ...operation, state: "recovery_required", updatedAt: Date.now(), error: describe(reason) });
            throw reason;
          }
          return;
        }
        if (operation.token) {
          try {
            const tokenState = await wallet.checkTokenState(operation.token);
            if (tokenState === "spent") {
              persistOperation({ ...operation, state: "accepted", updatedAt: Date.now(), token: undefined, error: undefined });
            } else if (tokenState === "pending") {
              persistOperation({
                ...operation,
                state: "acceptance_pending",
                updatedAt: Date.now(),
                error: "The mint reports the outgoing proofs pending. They cannot be safely reclaimed yet.",
              });
            } else if (tokenState === "mixed") {
              persistOperation({ ...operation, state: "recovery_required", updatedAt: Date.now(), error: "The token's proofs do not share one spend state." });
            } else {
              persistOperation({ ...operation, state: "awaiting_acceptance", updatedAt: Date.now(), error: undefined });
            }
          } catch (reason) {
            persistOperation({
              ...operation,
              state: "recovery_required",
              updatedAt: Date.now(),
              error: `Acceptance status could not be established. ${describe(reason)}`,
            });
            throw reason;
          }
        }
      });
    },
    [mintUrl, persistOperation, runLocked, wallet],
  );

  const reclaimSend = useCallback(
    async (operation: SendOperation): Promise<void> => {
      if (!wallet || !operation.token) throw new Error("The stored bearer token is unavailable.");
      const token = operation.token;
      await runLocked(operation.id, async () => {
        const tokenState = await wallet.checkTokenState(token);
        if (tokenState === "spent") {
          persistOperation({ ...operation, state: "accepted", updatedAt: Date.now(), token: undefined, error: undefined });
          return;
        }
        if (tokenState === "pending") {
          persistOperation({
            ...operation,
            state: "acceptance_pending",
            updatedAt: Date.now(),
            error: "The mint reports the outgoing proofs pending. They cannot be safely reclaimed yet.",
          });
        } else if (tokenState === "mixed") {
          persistOperation({
            ...operation,
            state: "recovery_required",
            updatedAt: Date.now(),
            error: "The outgoing proofs do not share one spend state, so reclaim is unsafe.",
          });
        }
        if (tokenState !== "unspent") {
          throw new Error("The token is not safely reclaimable yet.");
        }
        let reclaiming: SendOperation = { ...operation, state: "reclaiming", updatedAt: Date.now(), error: undefined };
        try {
          const swap = await wallet.prepareReceive(token);
          reclaiming = { ...reclaiming, swap };
          persistOperation(reclaiming);
          saveWalletSnapshot(mintUrl, snapshotRef.current);
          const proofs = await wallet.completePreparedReceive(swap);
          persistOperation(
            { ...reclaiming, state: "reclaimed", updatedAt: Date.now(), token: undefined, swap: undefined, error: undefined },
            [...snapshotRef.current.proofs, ...proofs],
          );
          setToast("Unclaimed token reclaimed");
        } catch (reason) {
          persistOperation({ ...reclaiming, state: "recovery_required", updatedAt: Date.now(), error: describe(reason) });
          throw reason;
        }
      });
    },
    [mintUrl, persistOperation, runLocked, wallet],
  );

  const refreshOperation = useCallback(
    async (operation: WalletOperation): Promise<void> => {
      if ("hosted" in operation) return;
      if (operation.kind === "add") return refreshAdd(operation);
      if (operation.kind === "send") return refreshSend(operation);
      if (operation.kind === "receive") {
        await runLocked(operation.id, () => settleReceive(operation));
        return;
      }
      return refreshCashOut(operation);
    },
    [refreshAdd, refreshCashOut, refreshSend, runLocked, settleReceive],
  );

  const reclaimOperation = useCallback(
    async (operation: WalletOperation): Promise<void> => {
      if (operation.kind !== "send") throw new Error("Only an unclaimed outgoing token can be reclaimed here.");
      return reclaimSend(operation);
    },
    [reclaimSend],
  );

  const discardIncomingToken = useCallback(
    async (operation: WalletOperation): Promise<void> => {
      const discarded = await runLocked(operation.id, async () => {
        const latest = snapshotRef.current.operations.find((item) => item.id === operation.id);
        if (latest?.kind !== "receive" || !latest.token) {
          throw new Error("The stored incoming token is no longer available.");
        }
        if (latest.swap) {
          throw new Error("Recovery has already started. Keep the stored outputs until the mint returns a definitive result.");
        }
        const removed: ReceiveOperation = {
          ...latest,
          state: "discarded",
          updatedAt: Date.now(),
          token: undefined,
          error: undefined,
        };
        persistOperation(removed);
        return removed;
      });
      if (!discarded) throw new Error("This operation is being checked. Try removal again after the check finishes.");
    },
    [persistOperation, runLocked],
  );

  useEffect(() => {
    if (status !== "online" || !wallet) return;
    const refreshUnresolved = () => {
      if (!navigator.onLine) return;
      snapshotRef.current.operations.filter(canCheckAtMint).forEach((operation) => {
        void refreshOperation(operation).catch(() => undefined);
      });
    };
    refreshUnresolved();
    const interval = window.setInterval(refreshUnresolved, 12000);
    window.addEventListener("focus", refreshUnresolved);
    return () => {
      window.clearInterval(interval);
      window.removeEventListener("focus", refreshUnresolved);
    };
  }, [refreshOperation, status, wallet]);

  const navigate = (next: AppScreen) => {
    if (screen === "setup" && next !== screen && hosted?.busy()) return;
    if (screen === "setup" && next !== screen) hosted?.leave();
    if (screen === "add" && next !== screen && invoice?.state !== "creating") setInvoice(undefined);
    if (next !== "operation") setSelectedOperationId(null);
    setScreen(next);
    window.scrollTo({ top: 0, behavior: "auto" });
  };

  const openOperation = (operation: WalletOperation) => {
    if (hosted && "hosted" in operation && operation.hosted && operationNeedsAttention(operation)) {
      hosted.openTransfer(operation.hosted.profile);
      navigate("setup");
      return;
    }
    setSelectedOperationId(operation.id);
    setScreen("operation");
    window.scrollTo({ top: 0, behavior: "auto" });
  };

  const changeMint = (next: string) => {
    if (inFlightRef.current.size > 0 || hosted?.busy()) {
      setToast("Wait for the current wallet operation to finish before changing mint.");
      return;
    }
    try {
      saveActiveMint(next);
    } catch {
      setToast("The mint selection could not be saved. Check browser storage and retry.");
      return;
    }
    if (next !== mintUrl) hosted?.release();
    onSelectMint(next);
    window.scrollTo({ top: 0, behavior: "auto" });
    setScreen("home");
    setSelectedOperationId(null);
  };

  const saveOpenRequest = useCallback(
    (request: DecodedPaymentRequest) => {
      const current = snapshotRef.current;
      if (status === "incompatible" || awaitingProofUnit) {
        throw new Error("Check this mint and its unit before creating a request.");
      }
      commitSnapshot({ ...current, unit: current.unit ?? choice?.unit, openRequest: request });
    },
    [awaitingProofUnit, choice, commitSnapshot, status],
  );

  const clearOpenRequest = useCallback(() => {
    const current = snapshotRef.current;
    commitSnapshot({ ...current, openRequest: undefined });
  }, [commitSnapshot]);

  const ticker = unit.toUpperCase();
  const mintName = profile?.name || safeHost(mintUrl);
  const selectedOperation = snapshot.operations.find((operation) => operation.id === selectedOperationId);
  const balance = sumProofs(snapshot.proofs);
  const orderedOperations = useMemo(
    () => [...snapshot.operations].sort((left, right) => right.createdAt - left.createdAt),
    [snapshot.operations],
  );

  let content;
  if (screen === "home") {
    const checkingStored = inFlightOperationIds.size > 0 && [...inFlightOperationIds].every(id =>
      snapshot.operations.some(op => op.id === id && canCheckAtMint(op)));
    content = <HomeScreen
      balance={awaitingProofUnit ? null : balance} ticker={ticker} mintName={mintName}
      status={status} connectionError={connectionError} operations={orderedOperations}
      onNavigate={navigate} onOpenOperation={openOperation} onRetry={() => setReloadKey((value) => value + 1)}
      mintSwitcher={<MintSwitcher {...MINTS} mintUrl={mintUrl} onSelect={changeMint}
        busy={inFlightOperationIds.size > 0} checking={checkingStored} />}
      channelSetup={hosted && <hosted.Entry onOpen={() => navigate("setup")} />}
    />;
  } else if (screen === "setup" && hosted) {
    content = <hosted.Screen context={settlementContext} status={status} onDone={() => navigate("home")}
      retryMint={() => setReloadKey(key => key + 1)}
      account={{ wallet, context: settlementContext, snapshot: () => snapshotRef.current, save: persistOperation }} />;
  } else if (screen === "pay") {
    content = <PayScreen ticker={ticker} mintName={mintName} mintUrl={mintUrl} context={settlementContext} online={status === "online"} operations={orderedOperations} onPreparePayment={prepareOutgoing} onCreatePayment={createOutgoing} onDone={() => navigate("home")} />;
  } else if (screen === "request") {
    content = <RequestScreen ticker={ticker} mintUrl={mintUrl} mintName={mintName} online={status === "online"} operations={orderedOperations} savedRequest={snapshot.openRequest} onSaveRequest={saveOpenRequest} onClearRequest={clearOpenRequest} onReceive={receiveToken} onDone={() => navigate("home")} />;
  } else if (screen === "add") {
    content = <AddCashScreen
      ticker={ticker} mintName={mintName} mintRange={profile?.mintRange} testHubUrl={choice?.testHubUrl}
      online={status === "online"} operations={orderedOperations} checking={inFlightOperationIds}
      invoice={invoice} onClear={() => setInvoice(undefined)}
      onRequest={requestAdd} onRefresh={refreshAdd} onDone={() => navigate("home")}
    />;
  } else if (screen === "cashout") {
    content = <CashOutScreen balance={balance} ticker={ticker} mintName={mintName} mintUrl={mintUrl} context={settlementContext} online={status === "online"} operations={orderedOperations} checking={inFlightOperationIds} onQuote={quoteCashOut} onPrepare={prepareCashOut} onConfirm={confirmCashOut} onRefresh={refreshCashOut} onDone={() => navigate("home")} />;
  } else if (screen === "activity") {
    content = <ActivityScreen operations={orderedOperations} onOpen={openOperation} />;
  } else if (screen === "operation" && selectedOperation) {
    content = <OperationDetailScreen operation={selectedOperation} ticker={ticker} online={status === "online"} checking={inFlightOperationIds.has(selectedOperation.id)} onRefresh={refreshOperation} onReclaim={reclaimOperation} onDiscard={discardIncomingToken} />;
  } else if (screen === "mint") {
    content = <MintScreen mintUrl={mintUrl} ticker={ticker} context={settlementContext} status={status} profile={profile}
      balance={awaitingProofUnit ? null : balance} proofCount={snapshot.proofs.length}
      connectionError={connectionError} onChangeMint={changeMint} onRetry={() => setReloadKey((value) => value + 1)} />;
  } else {
    content = <ActivityScreen operations={orderedOperations} onOpen={openOperation} />;
  }

  return (
    <AppShell
      screen={screen}
      mintName={mintName}
      mintHost={safeHost(mintUrl)}
      network={settlementContext.network?.value ?? "Network not declared"}
      ticker={ticker}
      status={status}
      navigationLocked={screen === "setup" && hostedBusy}
      onNavigate={navigate}
      onBack={() => navigate(screen === "operation" ? "activity" : "home")}
      toast={toast}
    >
      {content}
    </AppShell>
  );
}
