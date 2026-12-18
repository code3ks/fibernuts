import { describe, expect, it } from "vitest";

import { safeErrorMessage } from "./errors";

describe("safe wallet error messages", () => {
  it("uses a safe fallback for structured wallet and hosted signer diagnostics", () => {
    for (const field of ["root", "root_signer", "secret_nonce", "v2_nonces", "signed_funding_tx", "witnesses",
      "outputData", "reservedProofs", "secret", "access_token", "tenant_token", "payment_preimage", "mnemonic", "private_key"]) {
      const diagnostic = JSON.stringify({ [field]: ["synthetic material", "second word"] });
      expect(safeErrorMessage(new Error(diagnostic), "Check again.")).toBe("Check again.");
      expect(safeErrorMessage(JSON.stringify({ detail: diagnostic }), "Check again.")).toBe("Check again.");
    }
    const envelope = `eyJ${"a".repeat(55)}.${"b".repeat(90)}.${"c".repeat(86)}`;
    expect(safeErrorMessage("RPC failed " + envelope, "Check again.")).toBe("Check again.");
    expect(safeErrorMessage("Bearer " + "x".repeat(50) + "==")).toBe("Bearer [redacted]");
    expect(safeErrorMessage("Keep bearer tokens private.")).toBe("Keep bearer tokens private.");
  });

  it("hides the amount prefix as well as the payload of a hosted invoice", () => {
    expect(safeErrorMessage("failure fibt20000001" + "q".repeat(120))).toBe("failure [redacted Fiber invoice]");
  });

  it("redacts bearer data and user-linked payment payloads", () => {
    const token = `cashuB${"a".repeat(80)}`;
    const request = `creqA${"b".repeat(80)}`;
    const invoice = `fibt1${"q".repeat(120)}`;
    const message = safeErrorMessage(new Error(`failed ${token} ${request} ${invoice}`));

    expect(message).not.toContain(token);
    expect(message).not.toContain(request);
    expect(message).not.toContain(invoice);
    expect(message).toContain("[redacted Cashu token]");
    expect(message).toContain("[redacted payment request]");
    expect(message).toContain("[redacted Fiber invoice]");
  });

  it("redacts named secrets and bounds untrusted errors", () => {
    const canaries = {
      secret: "s".repeat(80),
      refundPrivateKey: "1".repeat(64),
      quote_id: "quote-user-linked-canary",
      readCapability: "c".repeat(43),
      publicKey: `0x03${"4".repeat(64)}`,
      address: `ckt1${"a".repeat(64)}`,
      owner: "person@example.test",
    };
    for (const [field, canary] of Object.entries(canaries)) {
      expect(safeErrorMessage(new Error(`${field}=${canary}`))).not.toContain(canary);
    }
    expect(safeErrorMessage({ message: "not trusted" }, "Safe fallback")).toBe("Safe fallback");
    expect(safeErrorMessage(new Error("x".repeat(800)))).toHaveLength(500);
  });
});
