import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";

// Vercel builds the wallet without a Rust toolchain. Only these two pinned
// outputs of signer/build.sh may be bundled. Browsers load both same-origin.
const pins = {
  "fibernuts_signer.js": "0aea6451905b32b6609bd42831f5f3d14069565ad692d971293a0ea20babf3eb",
  "fibernuts_signer_bg.wasm": "b5e6209b24ecc3aa3bbcb1aab613f6d0c49f3e43f83c2404e02db68a11e01b17",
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
