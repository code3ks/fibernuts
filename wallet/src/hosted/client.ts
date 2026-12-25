import {
  bindOpening, bindProfile, check, hex, randomId, sha256, SignerError, utf8,
  type Approval, type HostedProfile, type OpeningIntent, type PublicIdentity,
} from "./profile";
import { Transport } from "./transport";
import { Vault } from "./vault";
import { HostedChannel } from "./channel";

export type Phase = "SignedOut" | "RegistrationPending" | "CredentialIssued" |
  "Checking" | "SignerReady" | "ConfirmationRequired" | "AuthExpired" | "ReapprovalRequired" | "RecoveryRequired";

interface Proof {
  request_id: string;
}

interface Review {
  approval: string;
  channel: string;
  request: string;
  transition: "SendCommitmentSigned" | "CompleteReceivedCommitment";
  outpoint: string;
  terms: OpeningIntent;
  signed: boolean;
}

interface ChannelSignature {
  channel_id: string;
  request_id: string;
  partial_signature: string;
  next_material: Record<string, unknown> | null;
}

interface Inventory {
  ready: boolean;
  opening: { transition: Review["transition"]; remoteAmount: string } | null;
}

function decoded(raw: string) {
  let value;
  try { value = JSON.parse(raw); } catch { throw new SignerError("UnknownData"); }
  check(value && raw === JSON.stringify(value), "UnknownData");
  return value;
}

async function reconcile(
  vault: Vault, channels: readonly string[], rpc: Transport, signal: AbortSignal, requested?: string,
  checkpoint?: PublicIdentity["checkpoint"],
) {
  if (requested !== undefined) check(channels.includes(requested));
  const snapshot = requested && channels.length === 1 && checkpoint?.stage === "ProposalVerified" &&
    checkpoint.binding?.channel_id === requested
    ? await rpc.openingStatus(checkpoint.operation, requested, true, signal) : undefined;
  const all = snapshot?.all ?? await rpc.send("list_channels", { include_closed: true }, signal);
  const openings = snapshot?.pending ?? await rpc.send("list_channels", { only_pending: true }, signal);
  const { ready, opening } = await vault.step<Inventory>({ type: "channels", all, pending: openings, requested });
  let pending: string | undefined;
  let blocked = !ready;
  for (const channel_id of channels) {
    for (const method of ["get_channel_signing_status", "get_watchtower_signing_status"] as const) {
      const queue = method === "get_channel_signing_status" ? "signing" : "tower";
      const raw = snapshot ? snapshot[queue] : await rpc.send(method, { channel_id }, signal);
      check(raw, "RecoveryRequired");
      const result = decoded(raw);
      check(result.channel_id === channel_id && Object.keys(result).length === 2);
      if (method === "get_channel_signing_status" && channel_id === requested &&
          result.status?.type === "SignatureRequired" && opening &&
          result.status.transition === opening.transition &&
          result.status.settlement?.remote_amount === opening.remoteAmount) {
        pending = raw;
      } else if (result.status?.type !== "NoSignatureRequired" || Object.keys(result.status).length !== 1) {
        // Continue polling both sources, even when one already requires recovery.
        blocked = true;
      }
    }
  }
  check(!blocked && (!requested || pending), "RecoveryRequired");
  return pending;
}

/** Device-only client. Public enrollment, channel submission and settlement are separate gates. */
export class HostedSigner {
  readonly approval: Readonly<Approval>;
  readonly channel: HostedChannel;
  readonly #vault: Vault;
  readonly #rpc: Transport;
  readonly #profile: HostedProfile;
  #identity: PublicIdentity;
  #phase: Phase;
  #review?: { ticket: string; approval: string; channel: string; expires: number };
  #active?: Promise<unknown>;
  #controller = new AbortController();
  #session = Symbol();
  #ending = false;
  #closed = false;

  private constructor(profile: HostedProfile, vault: Vault, identity: PublicIdentity) {
    this.#vault = vault;
    this.#profile = profile;
    this.#identity = identity;
    this.approval = Object.freeze({
      profile: vault.device.id, context: vault.device.context, node: profile.node, origin: profile.origin,
      root: identity.root, tenant: identity.tenant, device: vault.device.publicKey,
    });
    this.#rpc = new Transport(vault, profile, this.approval);
    this.channel = new HostedChannel({
      profile, approval: this.approval, vault, rpc: this.#rpc,
      session: () => this.#session,
      run: (operation, access) => this.#run(operation, access),
      identity: () => this.#identity,
      update: identity => {
        this.#identity = identity;
        const point = identity.checkpoint;
        if (point?.binding && identity.expires && !identity.registering) {
          this.#phase = point.stage === "ChannelReady" && !point.problem ? "SignerReady" : "RecoveryRequired";
        }
      },
      check: signal => this.#check(signal),
    });
    this.#phase = identity.registering ? "RegistrationPending"
      : identity.expires === null ? "SignedOut" : "CredentialIssued";
  }

  static create(profile: HostedProfile) {
    return this.#open(bindProfile(profile));
  }

  static async prepare(profile: HostedProfile) {
    const pinned = bindProfile(profile);
    const { vault, identity } = await Vault.open(pinned, undefined, true);
    return new HostedSigner(pinned, vault, identity);
  }

  get provisional() { return this.#vault.provisional; }

  proveDevice(message: string) {
    return this.#run(async () => {
      check(!this.#identity.invoice && !this.#identity.registering, "SignerConflict");
      const challenge = await crypto.subtle.digest("SHA-256", utf8.encode("FiberNuts root\n" + message));
      const proof = await this.#vault.step<Proof>({ type: "prove_device", challenge: [...new Uint8Array(challenge)] });
      const signature = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" },
        this.#vault.device.signer, utf8.encode("FiberNuts browser\n" + message));
      // Persist before the first request that can establish a server-side
      // identity. Cancellation at the wallet prompt leaves no account behind.
      await this.#vault.persist();
      return { proof, deviceSignature: hex(new Uint8Array(signature)) };
    }, "local");
  }

  static restore(profile: HostedProfile, profileId: string) {
    check(typeof profileId === "string" && /^[0-9a-f]{64}$/.test(profileId));
    return this.#open(bindProfile(profile), profileId);
  }

  static async existing(profile: HostedProfile | HostedProfile[], selected?: string) {
    const profiles = (Array.isArray(profile) ? profile : [profile]).map(bindProfile);
    const saved = await Vault.matchProfile(profiles, selected);
    return saved ? this.#open(saved.profile, saved.id) : null;
  }

  static async #open(profile: HostedProfile, id?: string) {
    const { vault, identity } = await Vault.open(profile, id);
    return new HostedSigner(profile, vault, identity);
  }

  get status() {
    const { expires, pending, invoice } = this.#identity;
    const phase = !this.#closed && expires && expires <= Date.now() && !this.#identity.registering
      ? "AuthExpired" : this.#phase;
    return { phase, expires, invoice, openingPending: pending !== null, channels: [...this.#identity.channels] };
  }

  get pendingOpening(): OpeningIntent | null {
    return this.#identity.pending ? structuredClone(this.#identity.channelIntent ?? this.#identity.pending) : null;
  }

  #run<T>(operation: (signal: AbortSignal) => Promise<T>, access: "session" | "register" | "local" = "session"): Promise<T> {
    check(!this.#closed, "SignedOut");
    check(!this.#active && !this.#ending, "Busy");
    this.#review = undefined;
    if (access === "register") this.#session = Symbol();
    // A lost reply can leave a pending cursor after logout. Even the recovery
    // query identifies this device, so defer it until explicit registration.
    if (access === "session" && (this.#identity.registering || this.#identity.expires === null)) {
      const reason = this.#phase === "ReapprovalRequired" || this.#phase === "AuthExpired"
        ? this.#phase : "SignedOut";
      return Promise.reject(new SignerError(reason));
    }
    const signal = this.#controller.signal;
    const work = (async () => {
      try {
        if (access !== "local") await this.#rpc.recover(signal);
        signal.throwIfAborted();
        const result = await operation(signal);
        signal.throwIfAborted();
        return result;
      } catch (error) {
        if (signal.aborted) throw new SignerError("SignedOut");
        this.#phase = "RecoveryRequired";
        if (error instanceof SignerError && (error.reason === "AuthExpired" || error.reason === "ReapprovalRequired")) {
          this.#identity = await this.#vault.step<PublicIdentity>({ type: "clear" }, { checkedAt: null });
          this.#phase = error.reason;
        } else if (error instanceof SignerError && error.reason === "SignedOut") {
          this.#phase = this.#identity.registering ? "RegistrationPending" : "SignedOut";
        }
        throw error instanceof SignerError ? error : new SignerError("UnknownData");
      } finally {
        this.#active = undefined;
      }
    })();
    this.#active = work;
    return work;
  }

  /** New enrollment and explicit renewal always start with a fresh proof from the same root. */
  register() {
    return this.#run(async signal => {
      this.#phase = "RegistrationPending";
      const proof = await this.#vault.step<Proof>({ type: "begin" }, { checkedAt: null });
      this.#identity = await this.#vault.step<PublicIdentity>({ type: "inspect" });
      const result = await this.#rpc.send("register", proof, signal);
      signal.throwIfAborted();
      this.#identity = await this.#vault.step<PublicIdentity>(
        { type: "finish", id: proof.request_id, result }, { checkedAt: null },
      );
      this.#phase = "CredentialIssued";
      await this.#check(signal);
    }, "register");
  }

  needsRenewal(advanceMs = 300_000) {
    check(Number.isSafeInteger(advanceMs) && advanceMs >= 0);
    if (this.#closed || this.#ending || this.#phase === "SignedOut" || this.#phase === "ReapprovalRequired") {
      return false;
    }
    return this.#identity.registering || (this.#identity.expires ?? 0) - Date.now() <= advanceMs;
  }

  resume() {
    return this.#run(signal => this.#check(signal));
  }

  async #poll(signal: AbortSignal, requested?: string) {
    this.#phase = "Checking";
    const identity = await this.#vault.step<PublicIdentity>({ type: "inspect" });
    check(!identity.registering && identity.expires !== null, "SignedOut");
    if (identity.checkpoint?.stage === "Unregistered") {
      const reused = await this.#vault.step<{ identity: PublicIdentity }>(
        { type: "channel", expected: identity.checkpoint, action: { kind: "reuse" } }, { checkedAt: null });
      this.#identity = reused.identity;
    }
    const pending = await reconcile(this.#vault, identity.channels, this.#rpc, signal, requested, identity.checkpoint);
    signal.throwIfAborted();
    check(identity.expires > Date.now(), "AuthExpired");
    // A disappearing request is not an acknowledgement of the saved signature.
    check(requested !== undefined || !identity.unresolved, "RecoveryRequired");
    return pending;
  }

  async #check(signal: AbortSignal) {
    await this.#poll(signal);
    this.#identity = await this.#vault.step<PublicIdentity>({ type: "checked" }, { checkedAt: Date.now() });
    this.#phase = "SignerReady";
  }

  /** Review a provider request only for an already verified, locally bound channel. */
  reviewOpening(channel: string) {
    check(this.#identity.channels.includes(channel));
    return this.#run(async signal => {
      const status = await this.#poll(signal, channel);
      signal.throwIfAborted();
      const result = await this.#vault.step<Review>({ type: "review", status }, { checkedAt: null });
      check(result.channel === channel && result.terms.expires > Date.now());
      const ticket = randomId();
      this.#review = { ticket, approval: result.approval, channel, expires: result.terms.expires };
      this.#phase = "ConfirmationRequired";
      return { ...result, ticket };
    });
  }

  /** Consumes one review in this session. The channel owner handles submission separately. */
  confirmOpening(ticket: string) {
    return this.#confirm(ticket, false);
  }

  /** Submit only the response for this session's exact, still-outstanding review. */
  submitOpening(ticket: string) {
    check(this.#identity.checkpoint?.stage === "ProposalVerified", "SignerConflict");
    return this.#confirm(ticket, true);
  }

  #confirm(ticket: string, submit: boolean) {
    const review = this.#review;
    check(review && review.ticket === ticket && this.#phase === "ConfirmationRequired", "SignerConflict");
    return this.#run(async signal => {
      const status = await this.#poll(signal, review.channel);
      signal.throwIfAborted();
      const response = await this.#vault.step<ChannelSignature>(
        { type: "confirm", approval: review.approval, status }, { checkedAt: null },
      );
      // Advance the remote cursor past the local nonce commit before releasing any bytes.
      check(await this.#poll(signal, review.channel) === status, "SignerConflict");
      check(review.expires > Date.now(), "RecoveryRequired");
      check(!this.needsRenewal(0), "AuthExpired");
      this.#phase = "RecoveryRequired";
      if (submit) {
        const checkpoint = this.#identity.checkpoint;
        check(checkpoint?.binding?.channel_id === response.channel_id, "SignerConflict");
        const receipt = decoded(await this.#rpc.send("submit_channel_signature",
          { operation: checkpoint.operation, request: response }, signal));
        check(Object.keys(receipt).length === 1 &&
          (receipt.type === "Applied" || receipt.type === "AlreadyApplied"), "UnknownData");
      }
      return response;
    });
  }

  /** Returns only the SDK's private-channel public material. Never opens or funds a channel. */
  prepareOpening(input: OpeningIntent) {
    check(!this.#profile.funding, "SignerConflict");
    const intent = bindOpening(input, this.#profile, this.approval.tenant);
    const pending = this.#identity.pending;
    if (pending) {
      check(JSON.stringify(intent) === JSON.stringify(bindOpening(pending, this.#profile, this.approval.tenant)),
        "SignerConflict");
    }
    return this.#run(async signal => {
      await this.#check(signal);
      check(intent.expires > Date.now());
      const material = await this.#vault.step<Record<string, unknown>>({ type: "allocate", intent }, {});
      this.#identity = await this.#vault.step<PublicIdentity>({ type: "inspect" });
      const fingerprint = await sha256(JSON.stringify(material));
      const receipt = await this.#rpc.send("reserve_opening", { intent, fingerprint }, signal);
      check(receipt === fingerprint, "SignerConflict");
      check(intent.expires > Date.now(), "RecoveryRequired");
      check(!this.needsRenewal(0), "AuthExpired");
      return material;
    });
  }

  /** Clear access, never the signer, in-flight cursor or recovery duties. */
  logout() {
    return this.#stop(true);
  }

  /** Release writer ownership without discarding the durable session. */
  close() {
    return this.#stop(false);
  }

  async #stop(logout: boolean) {
    check(!this.#ending && !this.#closed, "Busy");
    this.#ending = true;
    this.#session = Symbol();
    this.#review = undefined;
    this.#controller.abort();
    try {
      await this.#active?.catch(() => {});
      if (logout) {
        this.#phase = "RecoveryRequired";
        this.#identity = await this.#vault.step<PublicIdentity>({ type: "clear" }, { checkedAt: null });
        this.#phase = "SignedOut";
        this.#controller = new AbortController();
      } else {
        this.#closed = true;
        this.#phase = "SignedOut";
        this.#vault.close();
      }
    } finally {
      this.#ending = false;
    }
  }
}
