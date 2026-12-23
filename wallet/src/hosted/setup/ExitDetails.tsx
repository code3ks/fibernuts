import { ccc } from "@ckb-ccc/ccc";
import { exact, walletOutput, type Progress } from "./progress";

export function ExitDetails({ view }: { view: Progress }) {
  const { config, exit } = view;
  if (!config) return null;
  if (view.forceReview) return <section className="review-receipt channel-terms" aria-label="Force close">
    <span className="eyebrow">CKB testnet · Pudge</span>
    <p>Funds can stay locked for several hours. Keep this browser and its data so you can sign a delayed payout after the waiting period.</p>
    <dl className="detail-list">
      {view.balances && <div><dt>Channel balance</dt><dd>{exact(view.balances.local)} RUSD</dd></div>}
      <div><dt>Wallet</dt><dd>{config.address}</dd></div>
      <div><dt>Channel peer</dt><dd>{config.profile.origin}</dd></div>
    </dl>
    <p>Network fees reduce the CKB returned. You can review the withdrawal fee when your payout is available.</p>
  </section>;
  if (!exit) return null;
  const output = walletOutput(view);
  if (!output) return <p role="alert">Cannot identify a unique wallet payout. Cancel and check the channel again.</p>;
  const fee = "local_fee" in exit ? exit.local_fee : exit.fee;
  const reserve = "request_id" in exit && exit.wallet_input;
  return <section className="review-receipt channel-terms" aria-label="Wallet payout">
    <span className="eyebrow">CKB testnet · Pudge</span>
    <div className="review-receipt__amount">
      <strong>{exact(ccc.numLeFromBytes(output.data))}</strong><span>RUSD</span>
    </div>
    <dl className="detail-list">
      {reserve && <div><dt>From your wallet</dt><dd>{exact(reserve.output.capacity)} CKB</dd></div>}
      <div><dt>CKB returned after fees</dt><dd>{exact(output.capacity)} CKB</dd></div>
      <div><dt>Your fee</dt><dd>{exact(fee)} CKB</dd></div>
      {"remote_fee" in exit && exit.remote_fee > 0 && <div><dt>Peer fee</dt><dd>{exact(exit.remote_fee)} CKB</dd></div>}
      <div><dt>Wallet</dt><dd>{config.address}</dd></div>
      <div><dt>Channel peer</dt><dd>{config.profile.origin}</dd></div>
    </dl>
    {reserve && "request_id" in exit && <p>{exit.replay
      ? "This withdrawal was already signed. Only the original transaction will be resubmitted."
      : view.connected
        ? "Your wallet will sign for one CKB input. The same address receives the RUSD and that CKB minus the fee."
        : "Cancel this review, reconnect the wallet shown above and review the withdrawal again."}</p>}
    {"request_id" in exit && exit.expires_at_ms <= Date.now() && <p>This payout request expired. Cancel and check again.</p>}
    <p>Your ecash stays in this browser. A delayed settlement can take several hours if the peer closes alone.</p>
  </section>;
}
