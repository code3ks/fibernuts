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
    rpc, signal, vault,
    status(data: unknown) { result = data; return rpc.paymentStatus(operation, channel_id, signal, payment); },
    negotiate() { return rpc.send("list_channels", { include_closed: true }, signal); }, requests, cursor,
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it.each([
  ["open_channel_with_external_funding", 504, "Unavailable", "proposal"],
  ["open_channel_with_external_funding", 503, "Unavailable", "lsp"],
  ["open_channel_with_external_funding", 403, "ScopeMismatch", undefined],
  ["list_channels", 504, "Unavailable", "lsp"],
] as const)("classifies %s HTTP %s and keeps the pending cursor for recovery", async (method, code, reason, service) => {
  const { rpc, signal, cursor } = await fixture();
  const request = vi.fn(async () => new Response("{}", { status: code }));
  vi.stubGlobal("fetch", request);
  await expect(rpc.send(method, {}, signal)).rejects.toMatchObject({ reason, service });
  expect(request).toHaveBeenCalledOnce();
  expect(cursor.head).toBeNull();
  expect(cursor.pending).not.toBeNull();
});

it("keeps a verified response when IndexedDB commits after the deadline", async () => {
  const { negotiate, requests, cursor, vault } = await fixture();
  const clock = vi.spyOn(Date, "now").mockReturnValue(100);
  const move = vault.moveCursor.bind(vault);
  vi.spyOn(vault, "moveCursor").mockImplementation(update => {
    if ("head" in update && update.head) clock.mockReturnValue(40_000);
    return move(update);
  });
  expect(await negotiate()).toEqual(JSON.stringify(all));
  expect(requests).toHaveLength(1);
  expect(cursor.head).toBeTruthy();
  expect(cursor.pending).toBeNull();
});

it("checks the lease before a cursor reservation and unwinds a known unsent request", async () => {
  const { rpc, signal, requests, cursor, vault } = await fixture();
  const clock = vi.spyOn(Date, "now").mockReturnValue(100);
  const move = vault.moveCursor.bind(vault);
  const spy = vi.spyOn(vault, "moveCursor").mockImplementation(update => {
    clock.mockReturnValue(120);
    return move(update);
  });
  await expect(rpc.send("submit_signed_funding_tx", {}, signal)).rejects.toMatchObject({ reason: "ProtectionUnavailable" });
  expect(spy).not.toHaveBeenCalled();
  await expect(rpc.send("submit_watchtower_signature", {}, signal, 110)).rejects.toMatchObject({ reason: "ProtectionUnavailable" });
  expect(spy).toHaveBeenCalledTimes(2);
  expect(cursor.pending).toBeNull();
  expect(requests).toHaveLength(0);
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

it.each([true, false])("uses a current protection lease only after both balances are signed (balanced=%s)", async balanced => {
  const point = { stage: "ChannelReady", profile: "0xdevice", tenant: "tenant", operation,
    binding: { channel_id, funding_tx_hash: "0x" + "ab".repeat(32) } };
  const current = { ...payment, prepared: "digest", balanced: false };
  const identity = { checkpoint: point, payment: current };
  const until = Date.now() + 20_000;
  const owner = {
    approval: { profile: "device", tenant: point.tenant }, profile: { funding: { rpc: "https://chain.invalid" } },
    identity: () => identity, update: vi.fn(), vault: { step: () => {
      current.balanced = balanced;
      return { identity, value: null };
    } },
    run: (work: (signal: AbortSignal) => Promise<unknown>) => work(new AbortController().signal),
    rpc: { paymentStatus: async () => ({ node: { online: true, signing: JSON.stringify(signing) }, result: "{}" }) },
  };
  const channel = new HostedChannel(owner as unknown as ConstructorParameters<typeof HostedChannel>[0]);
  vi.spyOn(ChainReader.prototype, "payment").mockResolvedValue({} as Awaited<ReturnType<ChainReader["payment"]>>);
  const result = await channel.advancePayment(channel.checkpoint!, channel.payment!, "digest",
    async () => ({ protected_until: until, operation, binding: point.binding }));
  expect(result).toEqual({ advanced: false, protectedUntil: balanced ? until : undefined });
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
