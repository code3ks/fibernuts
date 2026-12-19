// Structured signer errors can include nested witnesses, proofs or multi-word
// recovery material. Replacing one word after the field name leaves the rest.
const SIGNER_FIELDS = /\b(?:(?:access|tenant)_?token|root(?:_?signer(?:_?pubkey)?)?|secret_?nonce|nonce_?pool|v2_?nonces|signed_?funding_?tx|witnesses|signature)\\?["']?\s*[:=]/i;
const WALLET_FIELDS = /\b(?:(?:reserved_?)?proofs|(?:proof_?)?secret|output_?data|(?:payment_?)?preimage|private_?key|mnemonic|seed(?:_?phrase)?)\\?["']?\s*[:=]/i;
const SIGNED_REQUEST = /\beyJ[\w-]+\.[\w-]+\.[\w-]+/;

export function containsPrivatePayload(raw: string): boolean {
  return SIGNER_FIELDS.test(raw) || WALLET_FIELDS.test(raw) || SIGNED_REQUEST.test(raw);
}

const SENSITIVE_PATTERNS: Array<[RegExp, string]> = [
  [/cashu[AB][A-Za-z0-9_-]+/gi, "[redacted Cashu token]"],
  [/creq[ab][A-Za-z0-9_-]+/gi, "[redacted payment request]"],
  [/fib(?:t|d|b)[0-9]*1[0-9a-z]+/gi, "[redacted Fiber invoice]"],
  [/(Bearer\s+)[A-Za-z0-9_-]{20,}={0,2}/gi, "$1[redacted]"],
  [/(\/v1\/deliver\/)[A-Za-z0-9_-]{20,}/gi, "$1[redacted]"],
  [/("?(?:secret|proofSecret|token|privateKey|publicKey|quotePrivateKey|quotePubkey|refundPrivateKey|refundPublicKey|readCapability|writeCapability|authorization|credential|mnemonic|seed|preimage|paymentHash|payment_hash|quoteId|quote_id|requestId|request_id|orderId|order_id|clientId|client_id|operationId|operation_id)"?\s*[:=]\s*"?)[^"\s,}]+/gi, "$1[redacted]"],
  [/\b(?:ckb|ckt)1[0-9a-z]{40,}\b/gi, "[redacted CKB address]"],
  [/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, "[redacted email]"],
  [/\b(?:0x)?(?:02|03)[a-f0-9]{64}\b/gi, "[redacted public key]"],
  [/0x[a-f0-9]{64}\b/gi, "[redacted 32-byte value]"],
  [/\b[a-f0-9]{64}\b/gi, "[redacted 32-byte value]"],
];

export function safeErrorMessage(reason: unknown, fallback = "The operation could not be completed."): string {
  const raw = reason instanceof Error ? reason.message : typeof reason === "string" ? reason : fallback;
  if (containsPrivatePayload(raw)) return fallback;
  let safe = raw || fallback;
  for (const [pattern, replacement] of SENSITIVE_PATTERNS) safe = safe.replace(pattern, replacement);
  return safe.length > 500 ? `${safe.slice(0, 497)}...` : safe;
}
