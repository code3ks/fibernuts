import type { HostedSigner } from "../client";
import type { FundingWallet } from "../funding-wallet";
import { check, sha256, SignerError } from "../profile";
import { registrationBinding, signInMessage } from "../provider";
import { readJson } from "../transport";

async function post(origin: string, path: "challenge" | "sign-in", body: object) {
  try {
    const response = await fetch(origin + "/v1/" + path, {
      method: "POST", headers: { "Content-Type": "application/json" },
      cache: "no-store", credentials: "omit", redirect: "error", referrerPolicy: "no-referrer",
      signal: AbortSignal.timeout(12_000), body: JSON.stringify(body),
    });
    if (response.status === 409) throw new SignerError("ChallengeExpired");
    if (response.status === 429) throw new SignerError("SlowDown");
    check(response.status === 200, response.status === 403 ? "ScopeMismatch" : "Unavailable");
    return await readJson(response) as { binding: string; nonce?: string; expires?: number; registered?: boolean };
  } catch (error) {
    throw error instanceof SignerError ? error : new SignerError("Unavailable");
  }
}

export async function prepareSignIn(client: HostedSigner) {
  const { approval } = client;
  const site = location.origin;
  const binding = await sha256(registrationBinding(site, approval));
  const reply = await post(approval.origin, "challenge", { binding });
  check(reply?.binding === binding);
  if (reply.registered === true) {
    check(!client.provisional && Object.keys(reply).length === 2, "SignerConflict");
    return null;
  }
  const { nonce, expires } = reply;
  check(Object.keys(reply).length === 3 && nonce && /^[0-9a-f]{64}$/.test(nonce) &&
    expires && Number.isSafeInteger(expires) && expires <= Date.now() + 210_000);
  // The gateway supplies a nonce, never the text the wallet is asked to sign.
  const message = signInMessage(site, binding, nonce, expires);
  return {
    expires,
    async sign(wallet: FundingWallet, current: () => boolean) {
      check(current() && expires > Date.now(), "ChallengeExpired");
      const account = await wallet.signIn(message);
      check(current(), "SignerConflict");
      check(expires > Date.now(), "ChallengeExpired");
      const attestation = await client.proveDevice(message);
      check(current() && expires > Date.now(), "ChallengeExpired");
      const result = await post(approval.origin, "sign-in", {
        approval, wallet: wallet.lock, nonce, ...attestation, account,
      });
      check(result?.binding === binding && result.registered === true && Object.keys(result).length === 2);
    },
  };
}
