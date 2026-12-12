import { describe, expect, it } from "vitest";

import { createSettlementContext, serializeAssetIdentity } from "../domain/settlement-context";
import { mintChoices, SUSD_TESTNET_SCRIPT } from "./mint-profiles";

const primary = { mintUrl: "https://mint.example", network: "CKB Testnet / Fiber" };

describe("Sapa USD mint selection", () => {
  const hosted = { ...primary, mintUrl: "https://mint.fibernuts.xyz" };
  const origin = "https://fibernuts.xyz";

  it("pairs the hosted wallet with its two issuers and a fixed test hub link", () => {
    const { choices } = mintChoices(hosted, undefined, origin);
    expect(choices.map(({ unit, mintUrl, testHubUrl }) => [unit, mintUrl, testHubUrl])).toEqual([
      ["rusd", hosted.mintUrl, undefined],
      ["susd", "https://susd.fibernuts.xyz", "https://susd.fibernuts.xyz/hub"],
    ]);
    expect(choices[1].assetTypeScript).toEqual(SUSD_TESTNET_SCRIPT);
  });

  it.each(["http://fibernuts.xyz", "https://fibernuts.xyz.example", "https://fibernuts.xyz:8080", "http://localhost:5174"])(
    "keeps SUSD opt-in on other origins (%s)", (other) => {
      expect(mintChoices(hosted, undefined, other)).toEqual({ choices: [] });
    },
  );

  it("honors a different primary, an explicit opt-out or an operator-supplied SUSD URL", () => {
    expect(mintChoices(primary, undefined, origin)).toEqual({ choices: [] });
    expect(mintChoices(hosted, "", origin)).toEqual({ choices: [] });
    const other = "https://susd.fibernuts.xyz/another-mint";
    const { choices } = mintChoices(hosted, other, origin);
    expect(choices[1].mintUrl).toBe(other);
    expect(choices[1].testHubUrl).toBeUndefined();
    expect(mintChoices(hosted, "http://insecure.example", origin).choices).toEqual([]);
  });

  it("keeps the original wallet when no SUSD mint is configured", () => {
    expect(mintChoices(primary)).toEqual({ choices: [] });
    expect(mintChoices(primary, "  ")).toEqual({ choices: [] });
  });

  it.each([
    "https://MINT.example:443///",
    "https://mint.example/?",
    "https://mint.example/#",
    "http://insecure.example",
    "https://user:pass@mint.example",
    "https://issuer.example/?private=value",
    "https://issuer.example/#wallet",
    "https://issuer.example/%2f",
    "not-a-mint",
  ])("rejects an ambiguous or unsafe SUSD endpoint (%s)", (endpoint) => {
    const result = mintChoices(primary, endpoint);
    expect(result.choices).toEqual([]);
    expect(result.error).toBeTruthy();
    expect(result.error).not.toContain(endpoint);
  });

  it("declares the full Pudge xUDT only for the configured SUSD URL and unit", () => {
    const mintUrl = "http://127.0.0.1:8086";
    const { choices } = mintChoices(primary, `${mintUrl}/`);
    expect(choices[0]).toMatchObject({ ...primary, unit: "rusd" });
    const context = (url: string, unit: string) => createSettlementContext({
      mintUrl: url, unit, operatorDeclaration: choices[1],
    });
    const susd = context(mintUrl, "SUSD");
    expect(susd.network).toEqual({ value: "Pudge Testnet / Fiber", source: "operator_configuration" });
    expect(susd.assetTypeScript).toEqual({ value: SUSD_TESTNET_SCRIPT, source: "operator_configuration" });
    expect(JSON.parse(serializeAssetIdentity(SUSD_TESTNET_SCRIPT))).toEqual({
      code_hash: "0x25c29dc317811a6f6f3985a7a9ebc4838bd388d19d0feeecf0bcd60f6c0975bb",
      hash_type: "type",
      args: "0x6ff0537e5c2510e58ecf8c82766d42e8ff281c993a90189b85178ba6ee19cdc000000000",
    });
    for (const other of [context(mintUrl, "rusd"), context(primary.mintUrl, "susd"), context(`${mintUrl}/other`, "susd")]) {
      expect(other.assetTypeScript).toBeUndefined();
      expect(other.network).toBeUndefined();
    }
  });
});
