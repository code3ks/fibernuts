import { readFileSync } from "node:fs";
import { database } from "./tenant-registry.mjs";
import { isDeepStrictEqual as equal } from "node:util";
import { JsonRpcTransformers } from "@ckb-ccc/core/advanced";
import { provider, recoveryCapacity as reserve } from "../../wallet/src/hosted/provider.ts";
import { independentChain } from "./chain-observer.mjs";
import { webService } from "./public-gateway.mjs";
import { fiberRpc } from "./tenant-gateway.mjs";
import { acknowledged, asset, channel, fields, hash, noLockedTransfers, requireThat } from "./tenant-scope.mjs";

const rusd = { code_hash: asset.codeHash, hash_type: asset.hashType, args: asset.args };
const txHash = tx => JsonRpcTransformers.transactionTo(tx).hash();
const point = (tx_hash, index = 0) => ({ tx_hash, index: "0x" + index.toString(16) });
const ready = row => row.enabled && row.state?.state_name === "ChannelReady" && equal(row.funding_udt_type_script, rusd);

export function liquidity(channels) {
  // RC2 uses one part on this route. Summing channels overstates what fits.
  const routes = channels.filter(row => row.pubkey === provider.mintNode && ready(row) &&
    row.channel_features === "0x1" && noLockedTransfers(row));
  const largest = side => routes.reduce((max, row) => BigInt(row[side]) > max ? BigInt(row[side]) : max, 0n).toString();
  return { outbound: largest("local_balance"), inbound: largest("remote_balance") };
}

// Observe the provider's side and two separate chain services. A lease
// cannot be obtained from a health check or from the requester alone.
export async function observe(watch, rows, chain, prior, started = Date.now()) {
  const { tx, lock, channel_id } = watch;
  const id = txHash(tx);
  const matches = rows.filter(c => c.channel_id === channel_id);
  const [row] = matches;
  requireThat(matches.length === 1 && row.channel_features === "0x1" && equal(row.funding_udt_type_script, rusd) &&
    row.channel_outpoint === id + "00000000" && equal(tx.outputs[0].type, rusd) &&
    tx.outputs[0].lock.code_hash === "0x6c67887fe201ee0c7853f1682c0b77c0e6214044c156c7558269390a8afa6d7c", 503);
  const { height, median } = await chain.head();
  requireThat(Array.isArray(row.pending_tlcs), 503);
  const active = row.pending_tlcs.filter(t => !acknowledged(t));
  if (!active.length && row.pending_tlcs.length) requireThat(noLockedTransfers(row), 503);
  for (const tlc of active) {
    requireThat(Number.isSafeInteger(Number(tlc.expiry)) &&
      Number(tlc.expiry) > Math.max(median, Date.now()) + 9_660_000, 503);
  }
  const committed = await chain.funding(tx, height);
  if (committed) {
    requireThat(["AwaitingTxSignatures", "AwaitingChannelReady", "ChannelReady", "ShuttingDown"].includes(row.state.state_name), 503);
    const output = await chain.live(point(id));
    requireThat(equal(output.output, tx.outputs[0]) && output.data.content === tx.outputs_data[0], 503);
  } else {
    // RC2 holds the provider actor here until the external wallet signs.
    // A single commitment flag is insufficient, even if the outpoint exists.
    const commitments = row.state.state_name === "SigningCommitment" &&
      row.state.state_flags === "OUR_COMMITMENT_SIGNED_SENT|THEIR_COMMITMENT_SIGNED_SENT|COMMITMENT_SIGNED_SENT";
    requireThat(!prior && (commitments || row.state.state_name === "AwaitingTxSignatures") &&
      tx.inputs.length > 0 && tx.inputs.length <= 64, 503);
    for (let i = 0; i < tx.inputs.length; i += 4) {
      const cells = await Promise.all(tx.inputs.slice(i, i + 4).map(input => chain.live(input.previous_output)));
      if (i === 0) requireThat(equal(cells[0].output.lock, lock) && equal(cells[0].output.type, rusd), 503);
    }
  }
  // A frozen plain change cell is usable only if this exact transaction
  // lands. Once mined, require independent confirmation that it remains free.
  const change = tx.outputs.some((output, i) => output.type === null && tx.outputs_data[i] === "0x" &&
    equal(output.lock, lock) && BigInt(output.capacity) >= reserve);
  if (committed || !change) await chain.recovery(lock, tx);
  requireThat(Date.now() - started < 15_000, 503);
  return { id, committed, checked: Date.now(), until: started + 45_000 };
}

export function openHistory(history) {
  const state = database(history);
  state.exec("CREATE TABLE IF NOT EXISTS confirmed (channel TEXT PRIMARY KEY, hash TEXT NOT NULL) STRICT");
  return state;
}

export function monitor({ accounts, history, channels, chain = independentChain() }) {
  const watches = database(accounts, { readOnly: true });
  const state = openHistory(history);
  const recorded = state.prepare("SELECT hash FROM confirmed WHERE channel=?");
  const save = state.prepare("INSERT OR IGNORE INTO confirmed VALUES(?,?)");
  const find = watches.prepare("SELECT * FROM watches WHERE channel=?");
  const inflight = new Map();
  const cache = new Map();
  async function inspect(row) {
    const started = Date.now();
    const id = row.channel;
    const previous = recorded.get(id)?.hash;
    const observation = await observe({ tx: JSON.parse(row.tx), lock: JSON.parse(row.lock), channel_id: id },
      await channels(), chain, previous, started);
    requireThat(!previous || previous === observation.id, 503);
    if (observation.committed) save.run(id, observation.id);
    cache.set(id, observation);
    return observation;
  }
  function check(row) {
    const id = row.channel;
    if (!inflight.has(id)) {
      inflight.set(id, inspect(row).catch(error => {
        cache.delete(id);
        throw error;
      }).finally(() => inflight.delete(id)));
    }
    return inflight.get(id);
  }
  async function current(channel_id, operation, txid) {
    requireThat(channel(channel_id) && typeof operation === "string" && /^[0-9a-f]{32}$/.test(operation));
    const row = find.get(channel_id);
    requireThat(row && operation === row.operation && (!txid || txid === txHash(JSON.parse(row.tx))), 403);
    const hit = cache.get(channel_id);
    const age = hit && Date.now() - hit.checked;
    const observed = age >= 0 && age < 10_000 ? hit : await check(row);
    requireThat(observed.until > Date.now() + 10_000, 503);
    return observed.until;
  }
  return {
    close() { state.close(); watches.close(); },
    async poll() {
      const rows = await channels();
      for (const row of rows) {
        const watch = find.get(row.channel_id);
        if (!watch) continue;
        if (row.state?.state_name === "Closed") cache.delete(row.channel_id);
        else await check(watch).catch(() => {});
      }
    },
    async protect(body) {
      fields(body, "operation binding challenge");
      fields(body.binding, "channel_id funding_tx_hash");
      const { channel_id, funding_tx_hash } = body.binding;
      requireThat(hash(body.challenge) && channel(funding_tx_hash));
      const protected_until = await current(channel_id, body.operation, funding_tx_hash);
      return { ...body, protected_until };
    },
    async covered(body) {
      const { channel_id, operation, funding_tx_hash } = body;
      return { until: await current(channel_id, operation, funding_tx_hash) };
    },
  };
}

if (import.meta.main) {
  process.umask(0o077);
  const token = readFileSync("/observer/token", "utf8").trim();
  const channels = async () => (await fiberRpc("list_channels", { include_closed: false }, token)).channels;
  const service = monitor({ accounts: "/accounts/accounts.sqlite", history: "/history/monitor.sqlite", channels });
  const server = webService({
    site: "https://fibernuts.xyz", origin: provider.monitor,
    routes: {
      "/v1/protection": service.protect,
      "/internal/coverage": service.covered,
      "/v1/liquidity": async body => {
        requireThat(equal(body, {}));
        return liquidity(await channels());
      },
    },
  });
  server.listen(8095, "0.0.0.0");
  const poll = async () => {
    try { await service.poll(); }
    catch { console.warn("Provider unavailable for channel observation"); }
    setTimeout(poll, 12_000).unref();
  };
  void poll();
}
