import type { FiberAssetIdentity, OperatorSettlementDeclaration } from "../domain/settlement-context";
import { normalizeMintUrl } from "./payment-request";

export const SUSD_TESTNET_SCRIPT: FiberAssetIdentity = {
  codeHash: "0x25c29dc317811a6f6f3985a7a9ebc4838bd388d19d0feeecf0bcd60f6c0975bb",
  hashType: "type",
  args: "0x6ff0537e5c2510e58ecf8c82766d42e8ff281c993a90189b85178ba6ee19cdc000000000",
};

export interface MintChoice extends OperatorSettlementDeclaration {
  unit: "rusd" | "susd";
}

export function mintChoices(
  primary: OperatorSettlementDeclaration,
  susdUrl?: string,
): { choices: MintChoice[]; error?: string } {
  if (!susdUrl?.trim()) return { choices: [] };
  try {
    const mintUrl = normalizeMintUrl(susdUrl.trim());
    const url = new URL(mintUrl);
    const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    if (url.protocol !== "https:" && !loopback) throw new Error();
    const primaryUrl = normalizeMintUrl(primary.mintUrl);
    if (mintUrl === primaryUrl) throw new Error();
    return {
      choices: [
        { ...primary, mintUrl: primaryUrl, unit: "rusd" },
        { mintUrl, unit: "susd", network: "Pudge Testnet / Fiber", assetTypeScript: SUSD_TESTNET_SCRIPT },
      ],
    };
  } catch {
    return { choices: [], error: "SUSD needs a separate HTTPS or local mint URL. Check the wallet configuration." };
  }
}
