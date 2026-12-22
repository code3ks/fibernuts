import { execFile, execFileSync } from "node:child_process";
import { createHash, randomBytes, X509Certificate } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { once } from "node:events";
import { chromium } from "@playwright/test";
import { Denied, enroll, setSuspended } from "../../../deploy/lsp/tenant-registry.mjs";
import { gateway } from "../../../deploy/lsp/tenant-gateway.mjs";

const path = fileURLToPath(new URL("../../../deploy/lsp", import.meta.url));
const localNode = "0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798";
const invoice = "02c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5";

function disposableRpc(node, method, params, token) {
  if (!/^signer-fibernuts-signer[a-z0-9]{8}$/.test(process.env.COMPOSE_PROJECT_NAME ?? "")) throw new Error("Expected isolated project");
  return new Promise((resolve, reject) => {
    const files = ["tenant-gateway.mjs", "tenant-registry.mjs", "tenant-scope.mjs", "tenant-channels.mjs",
      "tenant-payments.mjs", "signer-drill.mjs"];
    const child = execFile("docker", [
      "compose", "-f", "compose.yaml", "-f", "compose.drill.yaml", "run", "--rm", "--no-deps", "-T",
      ...files.flatMap(name => ["-v", path + "/" + name + ":/operator/" + name + ":ro"]),
      "--entrypoint", "node", "tenant-drill", "--disable-warning=ExperimentalWarning", "signer-drill.mjs",
    ], { cwd: path, timeout: 9000 }, (error, stdout) => {
      if (error) {
        console.error("Drill container failed", error.code);
        return reject(new Error("Container RPC failed"));
      }
      try {
        const result = JSON.parse(stdout.trim().split("\n").at(-1));
        if (result.status) {
          console.error("Drill request denied", result.step, result.status);
          return reject(new Denied(result.status));
        }
        resolve(result.result);
      } catch { reject(new Error("Unrecognized container response")); }
    });
    child.stdin.on("error", () => reject(new Error("Container input closed")));
    child.stdin.end(JSON.stringify({ node, method, params, token }));
  });
}

export async function withProvider(baseURL, run, realNode = null, fixture = {}) {
  if (realNode && fixture.policy) throw new Error("Real node drill is unfunded");
  const dir = mkdtempSync(join(tmpdir(), "fibernuts-browser-"));
  const ledger = join(dir, "guard.sqlite");
  let browser, server;
  try {
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
      "-keyout", "key.pem", "-out", "cert.pem", "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1"],
      { cwd: dir, stdio: "ignore" });
    const tls = { key: readFileSync(join(dir, "key.pem")), cert: readFileSync(join(dir, "cert.pem")) };
    const spki = new X509Certificate(tls.cert).publicKey.export({ type: "spki", format: "der" });
    const pin = createHash("sha256").update(spki).digest("base64");
    browser = await chromium.launch({ channel: "chrome", args: ["--ignore-certificate-errors-spki-list=" + pin] });
    const context = await browser.newContext(fixture.mobile ? { isMobile: true, hasTouch: true } : {});
    const page = await context.newPage();
    const node = realNode ?? fixture.node ?? localNode;
    const port = Number(process.env.SIGNER_TEST_PORT ?? 15180) + 1;
    const origin = "https://127.0.0.1:" + port;
    const open = async (profileId, reload = true) => {
      if (reload) await page.goto(baseURL + "/signer/tests/browser.html");
      if (!profileId && fixture.seed) return fixture.seed(page, origin);
      return page.evaluate(async ({ origin, node, profileId, policy, lock }) => {
        const { HostedSigner } = await import("/src/hosted/client.ts");
        const { RUSD, PUDGE } = await import("/src/hosted/profile.ts");
        const wallet = lock ?? { codeHash: "0x" + "aa".repeat(32), hashType: "type", args: "0x1234" };
        const profile = { chain: PUDGE, mint: "https://mint.fibernuts.xyz", unit: "rusd",
          node, origin, wallet, shutdown: wallet, asset: RUSD,
          ...(policy && { funding: { rpc: "https://chain.invalid", policy } }) };
        window.client = profileId ? await HostedSigner.restore(profile, profileId) : await HostedSigner.create(profile);
        window.intent = {
          operation: "ab".repeat(16), chain: PUDGE, amount: "1000000", counterparty: node, asset: RUSD,
          tenant: window.client.approval.tenant, expires: 2_000_000_000_000,
        };
        return window.client.approval;
      }, { origin, node, profileId, policy: fixture.policy, lock: fixture.lock });
    };
    const approval = await open();
    const control = { registered: 0, channels: [], beforeReply: undefined };
    let credential;
    async function rpc(method, params, token) {
      if (realNode) {
        const result = await disposableRpc(node, method, params, token);
        if (method === "lsp_register_tenant") {
          control.registered++;
          control.checkHold = () => disposableRpc(node, "check_hold", { payee: result.tenant.invoice_pubkey }, result.access_token);
        }
        return result;
      }
      if (method === "lsp_register_tenant") {
        control.registered++;
        credential = randomBytes(48).toString("base64url");
        const reply = {
          tenant: { tenant_id: approval.tenant, root_signer_pubkey: approval.root, invoice_pubkey: fixture.invoice ?? invoice,
            created_at: "0x1", runtime_status: "cold", channels: [] },
          access_token: credential, expires_at_ms: "0x" + (Date.now() + 3_600_000).toString(16),
        };
        await control.beforeReply?.(reply);
        return reply;
      }
      if (method === "lsp_list_tenants" && token === null && control.status) return control.status();
      if (!credential || token !== credential) throw new Denied(401);
      if (control.rpc) return control.rpc(method, params);
      if (method === "list_channels") return { channels: control.channels };
      throw new Denied(403);
    }
    enroll(ledger, approval);
    const start = async () => {
      server = gateway({ tls, ledger, approval, wallet: baseURL, rpc, channels: !!fixture.policy, mintNode: fixture.mintNode });
      server.listen(port, "127.0.0.1");
      await once(server, "listening");
    };
    const stop = async () => {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
      server = undefined;
    };
    await start();
    await run({ page, approval, control, origin, restore: reload => open(approval.profile, reload),
      restart: async () => { await stop(); await start(); },
      reapprove: () => setSuspended(ledger, approval, false),
      revoke: async () => {
        if (realNode) await disposableRpc(node, "revoke", { tenant_id: approval.tenant }, null);
        else credential = undefined;
      } });
  } finally {
    await browser?.close();
    if (server) { server.closeAllConnections(); server.close(); }
    rmSync(dir, { recursive: true, force: true });
  }
}
