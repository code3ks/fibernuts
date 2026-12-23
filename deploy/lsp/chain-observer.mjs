import { isDeepStrictEqual as equal } from "node:util";
import { JsonRpcTransformers } from "@ckb-ccc/core/advanced";
import { provider, recoveryCapacity as reserve } from "../../wallet/src/hosted/provider.ts";
import { channel, genesis, requireThat } from "./tenant-scope.mjs";

const endpoints = [provider.rpc, "https://testnet.ckbapp.dev"];
const txHash = tx => JsonRpcTransformers.transactionTo(tx).hash();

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
  async function confirmed(id, height) {
    const results = await pair("get_transaction", id);
    if (results.every(r => !r || ["unknown", "rejected", "pending", "proposed"].includes(r.tx_status?.status))) return null;
    const first = results[0]?.tx_status;
    requireThat(first?.status === "committed" && channel(first.block_hash) &&
      height >= Number(first.block_number) + 2 && results.every(r => r?.tx_status?.status === "committed" &&
        r.tx_status.block_hash === first.block_hash && r.tx_status.block_number === first.block_number &&
        r.transaction?.hash === id && txHash(r.transaction) === id), 503);
    requireThat(await both("get_block_hash", first.block_number) === first.block_hash, 503);
    return results[0].transaction;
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
      return !!await confirmed(id, height);
    },
    // A verified withdrawal may leave a live cell owned only by the peer.
    // Trace the approved transaction to the recorded close at both nodes.
    async withdrawn(close, hashes) {
      const { height } = await this.head();
      for (const id of hashes) {
        requireThat(channel(id) && channel(close), 409);
        let tx = await confirmed(id, height);
        for (let depth = 0; tx && depth < 3; depth++) {
          const source = tx.inputs[0]?.previous_output;
          requireThat(channel(source?.tx_hash) && source.index === "0x0", 409);
          if (source.tx_hash === close) return true;
          tx = await confirmed(source.tx_hash, height);
        }
      }
      return false;
    },
    async recovery(lock, tx) {
      // Indexers can disagree about the newest block or page boundaries.
      // Require an identical candidate and a fresh live-cell check at both.
      const search = { script: lock, script_type: "lock", script_search_mode: "exact", with_data: true,
        filter: { script_len_range: ["0x0", "0x1"], output_data_len_range: ["0x0", "0x1"] } };
      const sources = endpoints.map(url => ({ url, candidates: new Map(), cursors: new Set() }));
      const started = Date.now();
      for (let page = 0; page < 16 && Date.now() - started < 12_000; page++) {
        await Promise.all(sources.map(async source => {
          if (source.done) return;
          const params = [search, "desc", "0x40"];
          if (source.cursor) params.push(source.cursor);
          const { objects, last_cursor } = await call(source.url, "get_cells", params);
          requireThat(Array.isArray(objects) && objects.length <= 64, 503);
          for (const cell of objects) {
            const out = cell.out_point;
            if (cell.output?.type !== null || !equal(cell.output.lock, lock) || cell.output_data !== "0x" ||
              !(Number(cell.tx_index) > 0) || BigInt(cell.output.capacity) < reserve ||
              tx.inputs.some(i => equal(i.previous_output, out))) continue;
            requireThat(channel(out?.tx_hash) && /^0x(0|[1-9a-f][0-9a-f]{0,7})$/.test(out.index), 503);
            source.candidates.set(out.tx_hash + ":" + out.index, cell);
          }
          source.done = objects.length < 64;
          if (!source.done) {
            requireThat(typeof last_cursor === "string" && /^0x[0-9a-f]+$/.test(last_cursor) &&
              !source.cursors.has(last_cursor), 503);
            source.cursors.add(last_cursor);
            source.cursor = last_cursor;
          }
        }));
        for (const [key, cell] of sources[0].candidates) {
          const other = sources[1].candidates.get(key);
          if (!other || !equal(cell.output, other.output) || cell.block_number !== other.block_number ||
              cell.tx_index !== other.tx_index) continue;
          const views = await pair("get_live_cell", cell.out_point, true, true);
          if (views.every(v => v?.status === "live" && equal(v.cell?.output, cell.output) &&
              v.cell.data?.content === "0x") && equal(...views)) return;
          sources[0].candidates.delete(key);
          if (Date.now() - started >= 12_000) break;
        }
        if (sources.every(source => source.done)) break;
      }
      requireThat(false, 503);
    },
  };
}
