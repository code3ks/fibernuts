import { matches, script } from "../chain";
import { walletNames } from "./config";
import { exact, type Progress } from "./progress";

export function FundingDetails({ view }: { view: Progress }) {
  const { config, estimate, review } = view;
  if (!config) return null;
  const { profile, address } = config;
  const wallet = view.connected ? view.account?.name ?? walletNames[config.provider] : "Wallet";
  const { policy, rpc, monitor } = profile.funding!;
  const intent = view.another ? null : view.intent;
  const tx = review?.transaction;
  const costs = review?.costs;
  const amount = costs?.rusd ?? estimate?.amount ?? intent?.amount;
  return (
    <section className="review-receipt channel-terms" aria-label="Channel terms">
      {amount && <div className="channel-funding">
        <span className="eyebrow">{review ? "Your funding" : estimate ? "Estimated funding" : "Saved amount"}</span>
        <div className="review-receipt__amount"><strong>{exact(amount)}</strong><span>RUSD</span></div>
      </div>}
      <dl className="detail-list">
        <div><dt>Hosted by (LSP)</dt><dd>{profile.origin}</dd></div>
        <div><dt>RUSD mint</dt><dd>{profile.mint}</dd></div>
        <div aria-live="polite" aria-atomic="true"><dt>{view.connected ? wallet + " account" : "Funding account"}</dt>
          <dd>{address.slice(0, 9)}…{address.slice(-9)}</dd></div>
        {costs ? <>
          <div><dt>CKB reserved</dt><dd>{exact(costs.reserve)} CKB</dd></div>
          <div><dt>Your opening fee</dt><dd>{exact(costs.wallet_fee)} CKB</dd></div>
          <div><dt>LSP fee</dt><dd>{exact(costs.service_fee)} CKB</dd></div>
          <div><dt>Full network fee</dt><dd>{exact(costs.funding_fee)} CKB</dd></div>
          <div><dt>Wallet change</dt><dd>{exact(costs.change_rusd)} RUSD<br />{exact(costs.change)} CKB</dd></div>
          <div className="detail-list__total"><dt>CKB from wallet</dt><dd>{exact(costs.debit)} CKB</dd></div>
        </> : <>
          {estimate && <>
            <div><dt>CKB reserved</dt><dd>{exact(estimate.reserve)} CKB</dd></div>
            <div><dt>Capacity for change</dt><dd>{exact(estimate.changeCapacity + estimate.plainChangeMinimum)} CKB</dd></div>
            <div><dt>RUSD change</dt><dd>{exact(estimate.changeRusd)} RUSD</dd></div>
          </>}
          <div><dt>Funding fee cap</dt><dd>{exact(policy.max_fee)} CKB</dd></div>
          <div><dt>LSP fee</dt><dd>0.00 CKB</dd></div>
        </>}
      </dl>
      {(costs || estimate) && <p>Reserve includes {exact(policy.minimum_shutdown_fee)} CKB for closing.
        {costs ? " The network fee includes your opening fee." : " Change stays in your wallet. Fiber chooses the final inputs."}</p>}
      <details>
        <summary>Wallet, RUSD script{review ? " and transaction" : " and network"}</summary>
        <dl className="channel-identifiers">
          <dt>Network</dt><dd>CKB testnet · Pudge</dd>
          <dt>Funding and return address</dt><dd>{address}</dd>
          <dt>RUSD code hash</dt><dd>{profile.asset.codeHash}</dd>
          <dt>Hash type</dt><dd>{profile.asset.hashType}</dd>
          <dt>RUSD args</dt><dd>{profile.asset.args}</dd>
          <dt>Peer public key</dt><dd>{profile.node}</dd>
          <dt>Testnet genesis</dt><dd>{profile.chain}</dd>
          <dt>Chain service</dt><dd>{rpc}</dd>
          <dt>Independent protection monitor</dt><dd>{monitor}</dd>
          <dt>Required confirmations</dt><dd>{policy.confirmations}</dd>
          <dt>Close fee cap</dt><dd>{exact(policy.max_close_fee)} CKB</dd>
        </dl>
        {review && <dl className="channel-identifiers" aria-label="Funding transaction and inputs">
          <dt>Channel ID</dt><dd>{review.binding.channel_id}</dd>
          <dt>Funding output · {exact(review.transaction.outputs[0].capacity)} CKB</dt>
          <dd>{review.binding.funding_tx_hash}:0</dd>
          {review.inputs.map((input, i) => (
            <div key={i}>
              <dt>Input {i + 1} · {matches(input.output.lock, script(profile.wallet)) ? wallet : "Peer"} · {exact(input.output.capacity)} CKB</dt>
              <dd>{input.out_point.tx_hash}:{Number(input.out_point.index)}</dd>
            </div>
          ))}
        </dl>}
        {tx && <details>
          <summary>Raw funding transaction</summary>
          <pre className="channel-transaction">{JSON.stringify({
            version: tx.version, cell_deps: tx.cell_deps, header_deps: tx.header_deps,
            inputs: tx.inputs, outputs: tx.outputs, outputs_data: tx.outputs_data,
          }, null, 2)}</pre>
        </details>}
      </details>
    </section>
  );
}
