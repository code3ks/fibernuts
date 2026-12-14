import { readFileSync } from "node:fs";
import { Ajv2020 } from "ajv/dist/2020";
import { describe, expect, it } from "vitest";

const docs = new URL("../../../docs/", import.meta.url);
const schema = JSON.parse(readFileSync(new URL("hosted-channel-checkpoint.schema.json", docs), "utf8"));
const validate = new Ajv2020({ strict: true }).compile(schema);

// Synthetic identifiers only. A checkpoint indexes private evidence, never signer or wallet data.
const ids = {
  version: 1,
  revision: 7,
  operation: "11".repeat(16),
  profile: `0x${"22".repeat(32)}`,
  tenant: "33".repeat(32),
};
const binding = { channel_id: `0x${"44".repeat(32)}`, funding_tx_hash: `0x${"55".repeat(32)}` };
const unbound = ["Unregistered", "CredentialIssued", "SignerRestored", "FundingReview"];
const reviewed = ["ProposalVerified", "AwaitingWalletSignature"];
const submitted = ["FundingDispatchRecorded", "FundingSubmitted"];
const funded = ["ChannelPending", "ChannelReady", "Closing", "Closed"];
const recoverable = [
  "AuthExpired", "ScopeMismatch", "UnknownData", "SignerUnavailable", "SignerConflict",
  "StorageFailure", "UnknownOutcome", "ChainConflict", "ProtectionUnavailable",
];

describe("hosted channel checkpoint v1", () => {
  it("validates the published synthetic example as a recoverable funding dispatch", () => {
    const doc = readFileSync(new URL("hosted-lsp-contract.md", docs), "utf8");
    const example = JSON.parse(doc.match(/```json\r?\n([\s\S]+?)\r?\n```/)?.[1] ?? "null");
    expect(example).toMatchObject({
      stage: "FundingDispatchRecorded",
      problem: { status: "Recoverable", reason: "UnknownOutcome" },
    });
    expect(validate(example), JSON.stringify(validate.errors)).toBe(true);
  });

  it.each([...unbound, ...reviewed, ...submitted, ...funded])("checks binding and failure rules at %s", (stage) => {
    const bare = { ...ids, stage };
    const bound = { ...bare, binding };
    const record = unbound.includes(stage) ? bare : bound;
    expect(validate(bare)).toBe(unbound.includes(stage));
    expect(validate(bound)).toBe(!unbound.includes(stage));
    const accepts = (status: string, reason: string) => validate({ ...record, problem: { status, reason } });
    for (const reason of recoverable) {
      expect(accepts("Recoverable", reason), reason).toBe(stage !== "Closed");
      expect(accepts("Failed", reason), reason).toBe(false);
    }
    expect(accepts("Recoverable", "FundingAborted")).toBe(false);
    expect(accepts("Failed", "FundingAborted")).toBe(submitted.includes(stage));
    for (const reason of ["UserDeclined", "OpeningRejected"]) {
      expect(accepts("Recoverable", reason)).toBe(false);
      expect(accepts("Failed", reason)).toBe(stage === "FundingReview" || reviewed.includes(stage));
    }
  });

  it("rejects malformed identifiers, unsafe revisions, unknown data and private fields", () => {
    expect(validate({ ...ids, stage: "Unregistered", revision: 0 })).toBe(true);
    const record = { ...ids, stage: "ChannelReady", binding };
    for (const field of Object.keys(record)) {
      const incomplete = Object.fromEntries(Object.entries(record).filter(([key]) => key !== field));
      expect(validate(incomplete), field).toBe(false);
    }
    for (const change of [
      { version: 2 }, { revision: -1 }, { revision: 1.5 }, { revision: Number.MAX_SAFE_INTEGER + 1 },
      { stage: "Ready" }, { operation: "x".repeat(32) }, { tenant: ids.profile }, { profile: ids.tenant },
      { version: "1" }, { revision: "1" }, { binding: null }, { binding: { funding_tx_hash: binding.funding_tx_hash } },
      { binding: { channel_id: binding.channel_id } }, { binding: { ...binding, funding_tx_hash: "0x123" } },
      { binding: { ...binding, channel_id: binding.channel_id + "\n" } },
      { access_token: "synthetic" }, { binding: { ...binding, witness: "synthetic" } },
      { problem: null }, { problem: { status: "Recoverable" } }, { problem: { reason: "AuthExpired" } },
      { problem: { status: "Retry", reason: "UnknownOutcome" } },
      { problem: { status: "Recoverable", reason: "Unexpected" } },
      { problem: { status: "Recoverable", reason: "ChainConflict", detail: "synthetic" } },
    ]) {
      expect(validate({ ...record, ...change }), JSON.stringify(change)).toBe(false);
    }
  });
});
