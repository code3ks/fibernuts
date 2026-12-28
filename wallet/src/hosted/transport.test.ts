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
async function fixture(receipts = false) {
  const cursor = { head: null, pending: null };
  const key = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const vault = { device: { signer: key.privateKey }, cursor, step: (_: object, update?: object) => {
    if (update) Object.assign(cursor, update);
    return "synthetic";
  },
    moveCursor(update: object) { Object.assign(cursor, update); } } as unknown as Vault;
  const profile = { origin: "https://gateway.invalid", node: "node", chain: PUDGE, unit: "rusd" as const,
    mint: "https://mint.invalid", asset: RUSD, wallet: RUSD, shutdown: RUSD };
  const rpc = new Transport(vault, profile, { ...profile, root: "root", profile: "profile",
    tenant: "tenant", device: "device", context: "context" });
  const signal = new AbortController().signal;
  const requests: string[] = [];
  let result: unknown = all;
  vi.stubGlobal("fetch", async (_: string, init: RequestInit) => {
    const { method, params, id } = JSON.parse(atob(String(init.body).split(".")[1].replaceAll("-", "+").replaceAll("_", "/")));
    requests.push(method);
    if (method === "submit_payment_signature") {
      expect(params.include_status).toBe(receipts ? true : undefined);
      expect(cursor.pending).toBe(id);
    }
    return Response.json({ id, result: JSON.stringify(result) }, { headers: {
      "FiberNuts-Payment-Status": "1", ...(receipts && { "FiberNuts-Payment-Receipt": "1" }),
    } });
  });
  return {
    rpc, signal, vault,
    status(data: unknown) { result = data; return rpc.paymentStatus(operation, channel_id, signal, payment); },
    submit(data: unknown) {
      result = data;
      return rpc.submitPaymentSignature({ operation, channel_id, payment: payment.id, payment_hash: payment.hash,
        request: {} }, payment, signal, Date.now() + 10_000);
    },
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

it.each([false, true])("negotiates a signature receipt without replaying the request (combined=%s)", async combined => {
  const { negotiate, submit, requests, cursor } = await fixture(combined);
  await negotiate();
  const receipt = { type: "AlreadyApplied" };
  const status = await submit(combined ? { receipt, status: snapshot } : receipt);
  if (combined) expect(status?.result).toEqual(JSON.stringify(snapshot.result));
  else expect(status).toBeNull();
  expect(cursor.pending).toBeNull();
  expect(requests).toEqual(["list_channels", "submit_payment_signature"]);
});

it("rejects a missing or conflicting status after a signature without replaying or downgrading", async () => {
  const { negotiate, submit, requests } = await fixture(true);
  await negotiate();
  const receipt = { type: "Applied" };
  for (const reply of [receipt, { receipt, status: { ...snapshot, result: { payment_hash: channel_id } } },
    { receipt, status: snapshot, extra: 1 }, { receipt: { ...receipt, extra: 1 }, status: snapshot },
    { receipt: { type: "Other" }, status: snapshot }]) {
    await expect(submit(reply)).rejects.toMatchObject({ reason: "UnknownData" });
  }
  expect(requests.slice(1)).toEqual(Array(5).fill("submit_payment_signature"));
});

function signingTurns() {
  const binding = { channel_id, funding_tx_hash: "0x" + "ab".repeat(32) };
  const point = { stage: "ChannelReady", profile: "0xdevice", tenant: "tenant", operation, binding, revision: 1 };
  const identity = { checkpoint: point, payment: { ...payment, prepared: "digest" } };
  const node = { online: true, signing: JSON.stringify(signing) };
  const rpc = {
    paymentStatus: vi.fn(async () => ({ node, result: "snapshot" })),
    send: vi.fn(async () => node.signing),
    submitPaymentSignature: vi.fn(async () => ({ node, result: "receipt" })),
  };
  const state = { session: Symbol(), signal: new AbortController().signal };
  const poll = vi.fn(({ action }: { action: { command?: { result: string } } }) => {
    const value = point.revision === 1 && action.command ? { signature: {} } : null;
    point.revision++;
    return { identity, value };
  });
  const owner = {
    approval: { profile: "device", tenant: point.tenant }, profile: { funding: { rpc: "https://chain.invalid" } },
    identity: () => identity, update: vi.fn(), vault: { step: poll }, rpc, session: () => state.session,
    run: (work: (signal: AbortSignal) => Promise<unknown>) => work(state.signal),
  };
  const channel = new HostedChannel(owner as unknown as ConstructorParameters<typeof HostedChannel>[0]);
  const monitor = vi.fn(async () => ({ protected_until: Date.now() + 20_000, operation, binding }));
  const chain = vi.spyOn(ChainReader.prototype, "payment").mockResolvedValue({} as Awaited<ReturnType<ChainReader["payment"]>>);
  const recheck = vi.spyOn(ChainReader.prototype, "nextPayment").mockResolvedValue({ payment: chain } as unknown as ChainReader);
  const loop = {};
  const advance = (series = loop) => channel.advancePayment(channel.checkpoint!, channel.payment!, "digest", monitor, series);
  return { advance, chain, monitor, poll, recheck, rpc, point, state };
}

it("uses a receipt once and repeats the chain and monitor checks even with a snapshot", async () => {
  const { advance, chain, monitor, poll, recheck, rpc } = signingTurns();
  await advance();
  await advance();
  await advance();
  expect(poll.mock.calls.map(([{ action }]) => action.command?.result)).toEqual(["snapshot", "receipt", "snapshot"]);
  expect(rpc.paymentStatus).toHaveBeenCalledTimes(2);
  expect(rpc.submitPaymentSignature).toHaveBeenCalledOnce();
  expect(recheck).toHaveBeenCalledOnce();
  expect(chain).toHaveBeenCalledTimes(3);
  expect(monitor).toHaveBeenCalledTimes(3);
});

it.each(["loop", "signal", "session", "revision", "age"])("discards a receipt after a change in %s", async change => {
  const { advance, point, rpc, state } = signingTurns();
  await advance();
  if (change === "signal") state.signal = new AbortController().signal;
  if (change === "session") state.session = Symbol();
  if (change === "revision") point.revision++;
  if (change === "age") vi.spyOn(Date, "now").mockReturnValue(Date.now() + 4_000);
  await advance(change === "loop" ? {} : undefined);
  expect(rpc.paymentStatus).toHaveBeenCalledTimes(2);
  expect(rpc.submitPaymentSignature).toHaveBeenCalledOnce();
});

it("refuses to submit when the exact signing request changes during the chain recheck", async () => {
  const { advance, rpc, recheck } = signingTurns();
  rpc.send.mockResolvedValueOnce("changed");
  await expect(advance()).rejects.toMatchObject({ reason: "SignerConflict" });
  expect(recheck).toHaveBeenCalledOnce();
  expect(rpc.submitPaymentSignature).not.toHaveBeenCalled();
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
