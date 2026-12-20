import { ccc } from "@ckb-ccc/ccc";
import { exact, walletOutput, type Progress } from "./progress";

export function ExitDetails({ view }: { view: Progress }) {
  const { config, exit } = view;
  if (!config || !exit) return null;
  const output = walletOutput(view);
  if (!output) return <p role="alert">Cannot identify a unique wallet payout. Cancel and check the channel again.</p>;
  const fee = "local_fee" in exit ? exit.local_fee : exit.fee;
  return <section className="review-receipt channel-terms" aria-label="Wallet payout">
    <span className="eyebrow">CKB testnet · Pudge</span>
    <div className="review-receipt__amount">
      <strong>{exact(ccc.numLeFromBytes(output.data))}</strong><span>RUSD</span>
    </div>
    <dl className="detail-list">
      <div><dt>CKB returned after fees</dt><dd>{exact(output.capacity)} CKB</dd></div>
      <div><dt>Your fee</dt><dd>{exact(fee)} CKB</dd></div>
      <div><dt>Wallet</dt><dd>{config.address}</dd></div>
      <div><dt>Channel peer</dt><dd>{config.profile.origin}</dd></div>
    </dl>
    {"request_id" in exit && exit.expires_at_ms <= Date.now() && <p>This payout request expired. Cancel and check again.</p>}
    <p>Your ecash stays in this browser. A delayed settlement can take several hours if the peer closes alone.</p>
  </section>;
}
