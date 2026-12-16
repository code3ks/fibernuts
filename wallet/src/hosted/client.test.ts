import { beforeEach, describe, expect, it, vi } from "vitest";
import { HostedSigner } from "./client";
import { PUDGE, RUSD, type PublicIdentity } from "./profile";

// Exercise the browser coordinator with a synthetic, already-bound channel.
// The Rust tests verify real RC2 signatures separately.
const mock = vi.hoisted(() => ({ step: vi.fn(), send: vi.fn() }));
vi.mock("./vault", () => ({
  Vault: { open: async () => ({
    vault: { device: { id: "device", context: "profile", publicKey: "public" }, step: mock.step },
    identity: await mock.step({ type: "inspect" }),
  }) },
}));
vi.mock("./transport", () => ({
  Transport: class { send = mock.send; async recover() {} },
}));

const id = "0x" + "ab".repeat(32);
const profile = {
  origin: "https://private.example", node: "02" + "22".repeat(32), chain: PUDGE,
  mint: "https://mint.fibernuts.xyz", unit: "rusd" as const, asset: RUSD, wallet: RUSD, shutdown: RUSD,
};
const idle = { type: "NoSignatureRequired" };
const request = { type: "SignatureRequired", request_id: "0x" + "cc".repeat(32),
  transition: "CompleteReceivedCommitment", settlement: { remote_amount: "0x0" } };

describe("bound opening recovery", () => {
  let identity: PublicIdentity;
  let channel: object;
  let tower: object;
  let client: HostedSigner;
  beforeEach(async () => {
    identity = { root: "root", tenant: "tenant", invoice: "invoice", expires: Date.now() + 60_000,
      registering: false, pending: null, channels: [id], unresolved: false };
    channel = request;
    tower = idle;
    mock.send.mockReset().mockImplementation(async (method, args) => {
      if (method === "list_channels") return JSON.stringify({ channels: args.only_pending ? [] : [id] });
      expect(args).toEqual({ channel_id: id });
      return JSON.stringify({ channel_id: id, status: method === "get_channel_signing_status" ? channel : tower });
    });
    mock.step.mockReset().mockImplementation(async ({ type, approval }, update) => {
      if (type === "inspect" || type === "checked") return structuredClone(identity);
      if (type === "channels") return { ready: true, opening: { transition: request.transition, remoteAmount: "0x0" } };
      if (type === "clear") return { ...identity, expires: null };
      if (type === "review") {
        expect(update).toBeDefined();
        identity.unresolved = true;
        return { approval: "digest", terms: { expires: Date.now() + 30_000 }, channel: id };
      }
      if (type === "confirm") {
        expect(approval).toBe("digest");
        expect(update).toBeDefined();
        return { channel_id: id, request_id: request.request_id, partial_signature: "synthetic" };
      }
      throw new Error("Unexpected operation");
    });
    client = await HostedSigner.restore(profile, "55".repeat(32));
  });

  it("polls both sources before resuming and stalls on backoff or an unacknowledged local signature", async () => {
    await expect(client.resume()).rejects.toMatchObject({ reason: "RecoveryRequired" });
    expect(mock.send.mock.calls.map(([method]) => method)).toEqual([
      "list_channels", "list_channels", "get_channel_signing_status", "get_watchtower_signing_status",
    ]);
    channel = idle;
    tower = { type: "Backoff" };
    await expect(client.resume()).rejects.toMatchObject({ reason: "RecoveryRequired" });
    tower = idle;
    identity.unresolved = true;
    await expect(client.resume()).rejects.toMatchObject({ reason: "RecoveryRequired" });
    identity.unresolved = false;
    await client.resume();
    expect(client.status.phase).toBe("SignerReady");
  });

  it("rejects unbound channels and withholds approval while watchtower action is required", async () => {
    expect(() => client.reviewOpening("0x" + "ff".repeat(32))).toThrow("ScopeMismatch");
    expect(mock.send).not.toHaveBeenCalled();
    tower = { type: "ExternalFundingRequired" };
    await expect(client.reviewOpening(id)).rejects.toMatchObject({ reason: "RecoveryRequired" });
    expect(mock.step.mock.calls.some(([cmd]) => cmd.type === "review")).toBe(false);
  });

  it("requires the opening phase and both balance views to agree with the signing request", async () => {
    for (const change of [{ transition: "SendCommitmentSigned" }, { settlement: { remote_amount: "0x1" } }]) {
      channel = { ...request, ...change };
      await expect(client.reviewOpening(id)).rejects.toMatchObject({ reason: "RecoveryRequired" });
    }
    expect(mock.step.mock.calls.some(([cmd]) => cmd.type === "review")).toBe(false);
  });

  it("consumes a one-session approval and checks both sources again after the signature commit", async () => {
    const { ticket } = await client.reviewOpening(id);
    expect(client.status.phase).toBe("ConfirmationRequired");
    expect(() => client.confirmOpening("substituted")).toThrow("SignerConflict");
    expect((await client.confirmOpening(ticket)).request_id).toBe(request.request_id);
    expect(mock.send.mock.calls.filter(([name]) => name === "get_watchtower_signing_status")).toHaveLength(3);
    expect(() => client.confirmOpening(ticket)).toThrow("SignerConflict");
    expect(client.status.phase).toBe("RecoveryRequired");
  });

  it("blocks a stale callback after logout and a changed request after local signing", async () => {
    const a = await client.reviewOpening(id);
    const b = await client.reviewOpening(id);
    expect(() => client.confirmOpening(a.ticket)).toThrow("SignerConflict");
    const step = mock.step.getMockImplementation()!;
    mock.step.mockImplementation(async (...args) => {
      const result = await step(...args);
      if (args[0].type === "confirm") channel = { ...request, request_id: "different" };
      return result;
    });
    await expect(client.confirmOpening(b.ticket)).rejects.toMatchObject({ reason: "SignerConflict" });
    channel = request;
    const c = await client.reviewOpening(id);
    await client.logout();
    expect(() => client.confirmOpening(c.ticket)).toThrow("SignerConflict");
    expect(client.status.phase).toBe("SignedOut");
  });
});
