import { check, SignerError } from "./profile";
import { readJson } from "./transport";

export interface Liquidity { outbound: bigint; inbound: bigint }

function amount(value: unknown) {
  check(typeof value === "string" && /^(0|[1-9]\d{0,38})$/.test(value) && BigInt(value) < 1n << 128n);
  return BigInt(value);
}

// Direction is from the LSP towards the RUSD mint. The response is a
// snapshot, never a reservation, and cannot authorize a payment.
export async function routeLiquidity(origin: string, signal?: AbortSignal): Promise<Liquidity> {
  try {
    const timeout = AbortSignal.timeout(6000);
    const response = await fetch(origin + "/v1/liquidity", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: "{}",
      credentials: "omit", cache: "no-store", redirect: "error", referrerPolicy: "no-referrer",
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    check(response.status === 200, "Unavailable");
    const data = await readJson(response) as Record<string, unknown>;
    check(data && Object.keys(data).length === 2);
    return { outbound: amount(data.outbound), inbound: amount(data.inbound) };
  } catch (error) {
    throw error instanceof SignerError ? error : new SignerError("Unavailable");
  }
}
