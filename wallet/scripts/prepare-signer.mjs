import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";

// Vercel builds the wallet without a Rust toolchain. Only these two pinned
// outputs of signer/build.sh may be bundled. Browsers load both same-origin.
const pins = {
  "fibernuts_signer.js": "0dab8d3dc484293abdc28d0a987aebe856ba41086d2f1168ac7c50ad2a158865",
  "fibernuts_signer_bg.wasm": "2ef56a06f99cd7af75e9bab4935d2063cdbad7b9d7d07a3e0fe7ec7bf237e680",
};
const dir = new URL("../signer/target/browser/", import.meta.url);
await mkdir(dir, { recursive: true });
for (const [name, digest] of Object.entries(pins)) {
  const file = new URL(name, dir);
  let data;
  try { data = await readFile(file); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
  const local = !!data;
  if (!local) {
    const response = await fetch("https://lsp.fibernuts.xyz/signer/" + digest + "/" + name, {
      redirect: "error", signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok || Number(response.headers.get("content-length")) > 5_000_000) throw new Error("Missing signer build");
    data = new Uint8Array(await response.arrayBuffer());
  }
  if (createHash("sha256").update(data).digest("hex") !== digest) throw new Error("Unexpected signer build for " + name);
  if (!local) await writeFile(file, data, { flag: "wx" });
}
