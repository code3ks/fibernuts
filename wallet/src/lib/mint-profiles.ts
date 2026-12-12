import type { FiberAssetIdentity, OperatorSettlementDeclaration } from "../domain/settlement-context";
import { normalizeMintUrl } from "./payment-request";

export const PUBLIC_RUSD_MINT = "https://mint.fibernuts.xyz";
const PUBLIC_SUSD_MINT = "https://susd.fibernuts.xyz";

export const SUSD_TESTNET_SCRIPT: FiberAssetIdentity = {
  codeHash: "0x25c29dc317811a6f6f3985a7a9ebc4838bd388d19d0feeecf0bcd60f6c0975bb",
  hashType: "type",
  args: "0x6ff0537e5c2510e58ecf8c82766d42e8ff281c993a90189b85178ba6ee19cdc000000000",
};

export interface MintChoice extends OperatorSettlementDeclaration {
  unit: "rusd" | "susd";
  testHubUrl?: string;
}

export function mintChoices(
  primary: OperatorSettlementDeclaration,
  susdOverride?: string,
  walletOrigin?: string,
): { choices: MintChoice[]; error?: string } {
  // Only the hosted wallet opts in by default. An explicit empty setting disables the selector.
  const hosted = walletOrigin === "https://fibernuts.xyz" && primary.mintUrl === PUBLIC_RUSD_MINT;
  const susdUrl = susdOverride ?? (hosted ? PUBLIC_SUSD_MINT : undefined);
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
        {
          mintUrl,
          unit: "susd",
          network: "Pudge Testnet / Fiber",
          assetTypeScript: SUSD_TESTNET_SCRIPT,
          testHubUrl: mintUrl === PUBLIC_SUSD_MINT ? `${PUBLIC_SUSD_MINT}/hub` : undefined,
        },
      ],
    };
  } catch {
    return { choices: [], error: "SUSD needs a separate HTTPS or local mint URL. Check the wallet configuration." };
  }
}
