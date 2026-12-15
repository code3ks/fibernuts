import { createHash } from "node:crypto";
import { isDeepStrictEqual as equal } from "node:util";

export const genesis = "0x10639e0895502b5688a6be8cf69460d76541bfa4821629d86d62ba0aae3f9606";
export const asset = {
  codeHash: "0x1142755a044bf2ee358cba9f2da187ce928c91cd4dc8692ded0337efa677d21a",
  hashType: "type",
  args: "0x878fcc6f1f08d48e87bb1c3b3d5083f23f8a39c5d5c764f253b55b998526439b",
};
export const digest = bytes => createHash("sha256").update(bytes).digest("hex");
export const hash = value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
export const channel = value => typeof value === "string" && /^0x[a-f0-9]{64}$/.test(value);
export class Denied extends Error {
  constructor(status) {
    super("Request rejected");
    this.status = status;
  }
}

export function requireThat(ok, status = 403) {
  if (!ok) throw new Denied(status);
}

export function fields(object, names) {
  requireThat(object && typeof object === "object" && !Array.isArray(object) &&
    equal(Object.keys(object).sort(), names.split(" ").sort()));
}
