import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual as equal } from "node:util";
import { JsonRpcTransformers } from "@ckb-ccc/core/advanced";
import { provider, recoveryCapacity as reserve } from "../../wallet/src/hosted/provider.ts";
import { webService } from "./public-gateway.mjs";
import { fiberRpc } from "./tenant-gateway.mjs";
import { asset, channel, fields, genesis, hash, noLockedTransfers, requireThat } from "./tenant-scope.mjs";

const rusd = { code_hash: asset.codeHash, hash_type: asset.hashType, args: asset.args };
const endpoints = [provider.rpc, "https://testnet.ckbapp.dev"];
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

async function query(url, method, params) {
  const response = await fetch(url, {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(4500),
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ id: 1, jsonrpc: "2.0", method, params }),
  });
  requireThat(response.ok, 503);
  const data = await response.json();
  requireThat(data?.id === 1 && data.jsonrpc === "2.0" && !data.error && Object.hasOwn(data, "result"), 503);
  return data.result;
}

export function independentChain(call = query) {
  const pair = (method, ...params) => Promise.all(endpoints.map(url => call(url, method, params)));
  async function both(method, ...params) {
    const result = await pair(method, ...params);
    requireThat(equal(...result), 503);
    return result[0];
  }
  let pending, cached;
  async function tip() {
    const start = Date.now();
    const [network, heights] = await Promise.all([both("get_block_hash", "0x0"), pair("get_tip_block_number")]);
    const height = Math.min(...heights.map(Number));
    requireThat(network === genesis && Number.isSafeInteger(height) && height > 0 &&
      Math.max(...heights.map(Number)) - height <= 6, 503);
    const anchor = await both("get_block_hash", "0x" + height.toString(16));
    requireThat(channel(anchor), 503);
    const median = Number(await both("get_block_median_time", anchor));
    requireThat(Number.isSafeInteger(median) && Math.abs(start - median) < 600_000, 503);
    return { height, median, start };
  }
  return {
    async head() {
      if (!cached || Date.now() - cached.start > 10_000) {
        pending ??= tip().finally(() => { pending = undefined; });
        cached = await pending;
      }
      return cached;
    },
    async live(outpoint) {
      const cell = await both("get_live_cell", outpoint, true, true);
      requireThat(cell?.status === "live" && cell.cell?.output, 503);
      return cell.cell;
    },
    async funding(tx, height) {
      const id = txHash(tx);
      const results = await pair("get_transaction", id);
      if (results.every(r => !r || r.tx_status?.status === "unknown")) return false;
      const first = results[0]?.tx_status;
      requireThat(first?.status === "committed" && channel(first.block_hash) &&
        height >= Number(first.block_number) + 2 && results.every(r => r?.tx_status?.status === "committed" &&
          r.tx_status.block_hash === first.block_hash && r.tx_status.block_number === first.block_number &&
          r.transaction?.hash === id && txHash(r.transaction) === id), 503);
      requireThat(await both("get_block_hash", first.block_number) === first.block_hash, 503);
      return true;
    },
    async recovery(lock, tx) {
      const search = { script: lock, script_type: "lock", script_search_mode: "exact", with_data: true };
      const { objects } = await both("get_cells", search, "desc", "0x40");
      const cell = objects.find(item => item.output.type === null && equal(item.output.lock, lock) &&
        item.output_data === "0x" && Number(item.tx_index) > 0 && BigInt(item.output.capacity) >= reserve &&
        !tx.inputs.some(i => equal(i.previous_output, item.out_point)));
      requireThat(cell, 503);
      const live = await this.live(cell.out_point);
      requireThat(equal(live.output, cell.output) && live.data.content === "0x", 503);
    },
  };
}

// Observe the provider's side and two separate chain services. A lease
// cannot be obtained from a health check or from the requester alone.
export async function observe(watch, rows, chain, prior, started = Date.now()) {
  const { tx, lock, channel_id } = watch;
  const id = txHash(tx);
  const row = rows.find(c => c.channel_id === channel_id);
  requireThat(row && row.channel_features === "0x1" && equal(row.funding_udt_type_script, rusd) &&
    row.channel_outpoint === id + "00000000" && equal(tx.outputs[0].type, rusd) &&
    tx.outputs[0].lock.code_hash === "0x6c67887fe201ee0c7853f1682c0b77c0e6214044c156c7558269390a8afa6d7c", 503);
  const { height, median } = await chain.head();
  if (!noLockedTransfers(row)) {
    for (const tlc of row.pending_tlcs) {
      requireThat(Number(tlc.expiry) > Math.max(median, Date.now()) + 9_660_000, 503);
    }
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

export function monitor({ accounts, history, channels, chain = independentChain() }) {
  const watches = new DatabaseSync(accounts, { readOnly: true });
  const state = new DatabaseSync(history);
  state.exec("CREATE TABLE IF NOT EXISTS confirmed (channel TEXT PRIMARY KEY, hash TEXT NOT NULL) STRICT");
  const recorded = state.prepare("SELECT hash FROM confirmed WHERE channel=?");
  const save = state.prepare("INSERT OR IGNORE INTO confirmed VALUES(?,?)");
  const find = watches.prepare("SELECT * FROM watches WHERE channel=?");
  const inflight = new Map();
  const cache = new Map();
  async function inspect(row, rows) {
    const id = row.channel;
    const previous = recorded.get(id)?.hash;
    const observation = await observe({ tx: JSON.parse(row.tx), lock: JSON.parse(row.lock), channel_id: id },
      rows ?? await channels(), chain, previous);
    requireThat(!previous || previous === observation.id, 503);
    if (observation.committed) save.run(id, observation.id);
    cache.set(id, observation);
    return observation;
  }
  function check(row, rows) {
    const id = row.channel;
    if (!inflight.has(id)) {
      cache.delete(id);
      inflight.set(id, inspect(row, rows).finally(() => inflight.delete(id)));
    }
    return inflight.get(id);
  }
  async function current(channel_id, operation, txid) {
    requireThat(channel(channel_id) && typeof operation === "string" && /^[0-9a-f]{32}$/.test(operation));
    const row = find.get(channel_id);
    requireThat(row && operation === row.operation && (!txid || txid === txHash(JSON.parse(row.tx))), 403);
    const hit = cache.get(channel_id);
    const observed = hit && Date.now() - hit.checked < 10_000 ? hit : await check(row);
    requireThat(observed.until > Date.now() + 10_000, 503);
    return observed.until;
  }
  return {
    close() { state.close(); watches.close(); },
    async poll() {
      const rows = await channels();
      for (const row of rows) {
        const watch = find.get(row.channel_id);
        if (watch && row.state?.state_name !== "Closed") await check(watch, rows).catch(() => {});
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
