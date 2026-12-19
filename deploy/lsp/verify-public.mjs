// Opt-in metadata check for the project deployment. No credentials or payment calls.
import { isDeepStrictEqual as equal } from "node:util";
import { asset, genesis } from "./tenant-scope.mjs";

export const referenceNode = "024e61c5fa3b83c32b4bc3ccf4ac8dde418e2685d56a2faa4933741c287a73b165";
const identity = {
  network: "ckb-testnet", chain_hash: genesis, public_node_id: referenceNode,
  fiber_version: "0.11.0-rc2", fiber_commit: "b6f722f-dirty 2026-12-02",
  asset: { symbol: "RUSD", decimals: 8,
    script: { code_hash: asset.codeHash, hash_type: asset.hashType, args: asset.args } },
  registration_enabled: false, automatic_channel_acceptance: false,
  funding_enabled: false, hosted_payments_enabled: false,
};

function issuer(info, unit) {
  return info?.version === "cdk-mintd/0.18.3" && info.nuts?.[9]?.supported === true &&
    [4, 5].every(n => {
      const nut = info.nuts[n];
      return nut?.disabled === false && Array.isArray(nut.methods) && nut.methods.length === 1 &&
        nut.methods[0]?.method === "fiber" && nut.methods[0].unit === unit;
    });
}

const checks = [
  ["health", "https://lsp.fibernuts.xyz/healthz", data => equal(data, { status: "ok" })],
  ["readOnlyLsp", "https://lsp.fibernuts.xyz/v1/info", data => equal(data, identity)],
  ["rusdMint", "https://mint.fibernuts.xyz/v1/info", data => issuer(data, "rusd")],
  ["susdMint", "https://susd.fibernuts.xyz/v1/info", data => issuer(data, "susd")],
];

export async function verifyPublic(request) {
  const results = await Promise.all(checks.map(async ([name, url, matches]) => {
    try {
      const reply = await request(url, {
        method: "GET", redirect: "error", credentials: "omit", signal: AbortSignal.timeout(10_000),
      });
      if (reply.status === 200) return [name, matches(await reply.json()) ? "match" : "mismatch"];
    } catch { /* Do not reproduce upstream response bodies or errors. */ }
    return [name, "unavailable"];
  }));
  return Object.fromEntries(results);
}

if (import.meta.main) {
  const result = await verifyPublic(fetch);
  console.log(JSON.stringify(result));
  if (Object.values(result).some(value => value !== "match")) process.exitCode = 1;
}
