import { ccc } from "@ckb-ccc/ccc";
import {
  buildJoyIDURL, DappRequestType, openPopup, runPopup, PopupTimeoutError, RedirectErrorWithState, signMessageCallback,
  signMessageWithPopup, signMessageWithRedirect, type SignMessageResponseData,
} from "@joyid/common";
import { ChainReader } from "./chain";
import type { Checkpoint, HostedChannel } from "./channel";
import { testnet } from "./funding-transaction";
import { FundingWallet, returnPage, WalletError } from "./funding-wallet";
import { account, checkProfile, JOYID, joyIdDependencies, signedFunding, signingRequest, verifyAssertion, type Account } from "./joyid-transaction";
import { check, hex, sha256 } from "./profile";

function redirectState(point: Checkpoint, continuation: string, address: string, challenge: string) {
  return sha256(JSON.stringify(["joyid-funding-v1", returnPage(), point.profile, point.tenant, point.operation,
    point.binding!.channel_id, point.binding!.funding_tx_hash, continuation, address, challenge]));
}

class JoyIdSigner extends ccc.JoyId.CkbSigner {
  override async connect() {
    try { await super.connect(); }
    catch { throw new Error("Allow pop-ups and approve the connection in JoyID testnet."); }
  }

  override async signMessageRaw(message: string | ccc.BytesLike) {
    if (typeof message !== "string") return super.signMessageRaw(message);
    // Let the wallet show a keyboard-accessible retry when the browser blocks
    // a second popup after connection. Never reopen it without another click.
    const popup = openPopup();
    if (!popup) throw new WalletError("PopupBlocked");
    try {
      const address = await this.getInternalAddress();
      const reply = await signMessageWithPopup({
        address, challenge: message, isData: false, redirectURL: returnPage(),
        joyidAppURL: JOYID, name: "FiberNuts", logo: location.origin + "/icon-192.png",
      }, { popup, timeoutInSeconds: 180 });
      return JSON.stringify({ signature: reply.signature, alg: reply.alg, message: reply.message });
    } finally { if (!popup.closed) popup.close(); }
  }
}

// Reserve the window during the user's click. CCC's default JoyID adapter
// opens it after chain lookups and has no API for a pre-opened window.
function fundingPrompt(owner: Account) {
  const popup = openPopup();
  if (!popup) throw new WalletError("PopupBlocked");
  return {
    close() { if (!popup.closed) popup.close(); },
    async sign(tx: ccc.Transaction) {
      const script = ccc.Script.from(owner.wallet);
      const witnessIndexes = tx.inputs.flatMap((input, i) => input.cellOutput?.lock.eq(script) ? [i] : []);
      check(witnessIndexes.length > 0 && !popup.closed, "SignerConflict");
      await tx.prepareSighashAllWitness(script, 0, testnet);
      for (const input of tx.inputs) {
        input.cellOutput = undefined;
        input.outputData = undefined;
      }
      const config = { joyidAppURL: JOYID, redirectURL: returnPage(),
        name: "FiberNuts", logo: location.origin + "/icon-192.png" };
      popup.location.href = buildJoyIDURL({ ...config, tx: JSON.parse(tx.stringify()),
        signerAddress: owner.address, witnessIndexes }, "popup", "/sign-ckb-raw-tx");
      const reply = await runPopup({ ...config, popup, timeoutInSeconds: 180, type: DappRequestType.SignCkbRawTx });
      return ccc.Transaction.from(reply.tx);
    },
  };
}

export class JoyIdWallet extends FundingWallet {
  static readonly dependencies = joyIdDependencies;

  private constructor(signer: ccc.JoyId.CkbSigner, owner: Account) {
    super({
      signer, address: owner.address, wallet: owner.wallet, witnessSize: 129,
      prompt: signer instanceof JoyIdSigner ? () => fundingPrompt(owner) : undefined,
      async accountProof(message, raw) {
        const data = JSON.parse(raw);
        check(data?.alg === -7);
        const signature = compact(bytes(data.signature));
        const assertion = bytes(data.message);
        await verifyAssertion(owner, message, signature, assertion);
        return { key: owner.publicKey.slice(2), assertion: hex(assertion), signature: hex(signature) };
      },
      async connected() {
        if (!await signer.isConnected()) throw new WalletError("ProviderDisconnected");
        const address = await signer.getInternalAddress();
        check(address === owner.address && address.startsWith("ckt1"));
        const identity = JSON.parse(await signer.getIdentity());
        check(identity.keyType === "main_key" && "0x" + identity.publicKey === owner.publicKey);
      },
      verifyProfile: (profile, signal) => checkProfile(owner, profile, signal),
      signedFunding: (request, lock) => signedFunding(owner, request, lock),
      timeout: error => error instanceof PopupTimeoutError,
      async redirect(point, continuation, challenge, redirectURL) {
        const state = await redirectState(point, continuation, owner.address, challenge);
        return () => signMessageWithRedirect({ address: owner.address, challenge, state, redirectURL,
          joyidAppURL: JOYID, requestNetwork: "nervos", name: "FiberNuts", logo: location.origin + "/icon-192.png" });
      },
    });
  }

  static signer() {
    // Never restore an unverified account from CCC's default localStorage repo.
    return new JoyIdSigner(testnet, "FiberNuts", location.origin + "/icon-192.png", JOYID,
      undefined, { async get() { return undefined; }, async set() {} });
  }

  static async connect() {
    returnPage();
    const signer = this.signer();
    try { await signer.connect(); } catch { throw new WalletError("ProviderDisconnected"); }
    return this.fromSigner(signer);
  }

  static async fromSigner(signer: ccc.JoyId.CkbSigner) {
    returnPage();
    const identity = JSON.parse(await signer.getIdentity());
    check(identity.keyType === "main_key");
    const wallet = new JoyIdWallet(signer, await account("0x" + identity.publicKey));
    await wallet.checkConnection();
    return wallet;
  }
}

// JoyID returns the assertion as hex or base64url, with DER or compact
// ECDSA scalars. Normalize before Web Crypto verification and serialization.
function bytes(value: string) {
  check(typeof value === "string" && value.length <= 8192, "UnknownData");
  if (/^(0x)?([0-9a-fA-F]{2})+$/.test(value)) return ccc.bytesFrom(value);
  check(/^[a-zA-Z0-9_-]+={0,2}$/.test(value), "UnknownData");
  return Uint8Array.from(atob(value.replaceAll("-", "+").replaceAll("_", "/")), c => c.charCodeAt(0));
}

function compact(signature: Uint8Array) {
  if (signature.length === 64) return signature;
  check(signature[0] === 0x30 && signature[1] === signature.length - 2, "UnknownData");
  const result = new Uint8Array(64);
  let index = 2;
  for (const end of [32, 64]) {
    check(signature[index++] === 2, "UnknownData");
    const length = signature[index++];
    const scalar = signature.slice(index, index + length);
    check(length >= 1 && length <= 33 && scalar.length === length && scalar[0] < 128 &&
      (length !== 33 || scalar[0] === 0) && (scalar[0] !== 0 || scalar[1] >= 128), "UnknownData");
    index += length;
    const magnitude = scalar.slice(scalar[0] === 0 ? 1 : 0);
    result.set(magnitude, end - magnitude.length);
  }
  check(index === signature.length, "UnknownData");
  return result;
}

/** Capture and scrub the provider response before restoring the approved device.
 * Nothing from the URL selects a profile, RPC origin, transaction or return path. */
export function takeJoyIdReturn() {
  const url = new URL(location.href);
  if (!url.searchParams.has("joyid-redirect") && !url.searchParams.has("_data_")) return null;
  history.replaceState(history.state, "", url.origin + url.pathname);
  check(url.href.length <= 32_768 && url.searchParams.size === 2 && !url.hash &&
    url.searchParams.get("joyid-redirect") === "true" && url.searchParams.has("_data_"), "UnknownData");
  // The SDK callback extracts data without checking which operation returned it.
  const envelope = new URLSearchParams(url.searchParams.get("_data_")!);
  check(envelope.getAll("type").length === 1 && envelope.get("type") === DappRequestType.SignMessage &&
    envelope.getAll("data").length + envelope.getAll("error").length === 1, "UnknownData");
  let data: SignMessageResponseData;
  try { data = signMessageCallback(url.href); }
  catch (error) {
    throw new WalletError(error instanceof RedirectErrorWithState ? "SignatureRejected" : "InvalidWalletResponse");
  }
  check(data?.keyType === "main_key" && data.alg === -7 &&
    (data.requestNetwork === undefined || data.requestNetwork === "nervos") &&
    typeof data.state === "string" && /^[0-9a-f]{64}$/.test(data.state));
  return async (channel: HostedChannel) => {
    const point = channel.checkpoint;
    check(point?.stage === "AwaitingWalletSignature" && point.binding, "SignerConflict");
    let owner: Account, lock: string;
    try {
      owner = await account("0x" + hex(bytes(data.pubkey)));
      lock = "0x01" + owner.publicKey.slice(2) + hex(compact(bytes(data.signature))) + hex(bytes(data.message));
    } catch { throw new WalletError("InvalidWalletResponse"); }
    check(!("address" in data) || data.address === owner.address);
    const config = await checkProfile(owner, channel.profile);
    const { continuation, inputs, proposal } = await channel.pendingWallet(point);
    check(point.binding.channel_id === proposal.channel_id, "SignerConflict");
    const request = await signingRequest(owner, point.binding, proposal.unsigned_funding_tx, inputs);
    check(data.challenge === request.challenge &&
      data.state === await redirectState(point, continuation, owner.address, request.challenge), "SignerConflict");
    const signed = await signedFunding(owner, request, lock);
    await new ChainReader(config, new AbortController().signal).inputs(signed, inputs);
    return channel.recordFunding(point, continuation, signed);
  };
}
