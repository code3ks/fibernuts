import { afterEach, expect, it, vi } from "vitest";
import { PUDGE, RUSD, SignerError } from "./profile";
import { Transport } from "./transport";
import { HostedChannel, type PaymentView } from "./channel";
import { ChainReader } from "./chain";
import type { Vault } from "./vault";

const channel_id = "0x" + "ac".repeat(32);
const operation = "ab".repeat(16);
const payment = { id: "fa".repeat(16), inbound: false, hash: "0x" + "11".repeat(32) } as PaymentView;
const all = { channels: [{ channel_id, state: { state_name: "ChannelReady" } }] };
const signing = { channel_id, status: { type: "NoSignatureRequired" } };
const snapshot = { all, pending: { channels: [] }, signing, tower: signing, online: true,
  result: { status: "Inflight", payment_hash: payment.hash } };

// Synthetic tenant. Exercise negotiation and actual request ordering without a live credential.
async function fixture() {
  const cursor = { head: null, pending: null };
  const key = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const vault = { device: { signer: key.privateKey }, cursor, step: () => "synthetic",
    moveCursor(update: object) { Object.assign(cursor, update); } } as unknown as Vault;
  const profile = { origin: "https://gateway.invalid", node: "node", chain: PUDGE, unit: "rusd" as const,
    mint: "https://mint.invalid", asset: RUSD, wallet: RUSD, shutdown: RUSD };
  const rpc = new Transport(vault, profile, { ...profile, root: "root", profile: "profile",
    tenant: "tenant", device: "device", context: "context" });
  const signal = new AbortController().signal;
  const requests: string[] = [];
  let result: unknown = all;
  vi.stubGlobal("fetch", async (_: string, init: RequestInit) => {
    const { method, id } = JSON.parse(atob(String(init.body).split(".")[1].replaceAll("-", "+").replaceAll("_", "/")));
    requests.push(method);
    return Response.json({ id, result: JSON.stringify(result) }, { headers: { "FiberNuts-Payment-Status": "1" } });
  });
  return {
    status(data: unknown) { result = data; return rpc.paymentStatus(operation, channel_id, signal, payment); },
    negotiate() { return rpc.send("list_channels", { include_closed: true }, signal); }, requests, cursor,
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("negotiates payment snapshots without an extra request and keeps the original RPC payloads", async () => {
  const { negotiate, status, requests, cursor } = await fixture();
  expect(await status(all)).toBeNull();
  expect(requests).toHaveLength(0);
  await negotiate();
  expect(await status(snapshot)).toMatchObject({ node: { all: JSON.stringify(all), signing: JSON.stringify(signing) },
    result: JSON.stringify(snapshot.result) });
  expect(requests).toEqual(["list_channels", "get_payment_status"]);
  expect(cursor.pending).toBeNull();
  const closing = { channels: [{ channel_id, state: { state_name: "ShuttingDown" } }] };
  expect((await status({ ...snapshot, all: closing }))?.node.online).toBe(false);
});

it("never retries an inconsistent snapshot as a series of legacy reads", async () => {
  const { negotiate, status, requests } = await fixture();
  await negotiate();
  for (const edit of [{ result: { payment_hash: channel_id } }, { tower: { channel_id: payment.hash } },
    { all: { channels: [...all.channels, ...all.channels] } }, { pending: null }, { online: "true" }, { extra: true }]) {
    await expect(status({ ...snapshot, ...edit })).rejects.toMatchObject({ reason: "UnknownData" });
  }
  expect(requests.slice(1)).toEqual(Array(6).fill("get_payment_status"));
});

it.each(["ChainConflict", "ScopeMismatch", "SlowDown"] as const)(
  "keeps %s when the parallel gateway read also times out", async reason => {
    const point = { stage: "ChannelReady", profile: "0xdevice", tenant: "tenant", operation,
      binding: { channel_id, funding_tx_hash: "0x" + "ab".repeat(32) } };
    const identity = { checkpoint: point, payment: { ...payment, prepared: "digest" } };
    const send = vi.fn(), step = vi.fn(async () => ({ identity }));
    const owner = {
      approval: { profile: "device", tenant: point.tenant }, profile: { funding: { rpc: "https://chain.invalid" } },
      identity: () => identity, update: vi.fn(), vault: { step },
      run: (work: (signal: AbortSignal) => Promise<unknown>) => work(new AbortController().signal),
      rpc: { send, paymentStatus: async () => { throw new SignerError("Unavailable", "lsp"); } },
    };
    const channel = new HostedChannel(owner as unknown as ConstructorParameters<typeof HostedChannel>[0]);
    vi.spyOn(ChainReader.prototype, "payment").mockRejectedValue(new SignerError(reason));
    await expect(channel.advancePayment(channel.checkpoint!, channel.payment!, "digest", async () => null))
      .rejects.toMatchObject({ reason });
    expect(send).not.toHaveBeenCalled();
    expect(step).toHaveBeenCalledOnce();
    expect(step).toHaveBeenCalledWith(expect.objectContaining({ action: expect.objectContaining({ kind: "problem" }) }),
      { checkedAt: null });
  });
