import { expect, test } from "@playwright/test";

test("seals the SDK identity and enforces one device writer across tabs", async ({ page, context }) => {
  const other = await context.newPage();
  await Promise.all([page.goto("/signer/tests/browser.html"), other.goto("/signer/tests/browser.html")]);
  const setup = async () => {
    const path = "/src/hosted/";
    const { Vault }: typeof import("../../src/hosted/vault") = await import(path + "vault.ts");
    const { PUDGE, RUSD, bindProfile }: typeof import("../../src/hosted/profile") = await import(path + "profile.ts");
    const lock = { codeHash: "0x" + "ab".repeat(32), hashType: "type" as const, args: "0x0123" };
    const profile = bindProfile({
      origin: "https://private.example", chain: PUDGE, mint: "https://mint.fibernuts.xyz", unit: "rusd",
      node: "0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798",
      asset: RUSD, wallet: lock, shutdown: lock,
    });
    Object.assign(window, { Vault, profile });
  };
  await page.evaluate(setup);
  await other.evaluate(setup);
  const handle = await page.evaluate(async () => {
    const { Vault, profile } = window as unknown as Fixture;
    const vault = await Vault.open(profile);
    Object.assign(window, { current: vault });
    const info = await vault.step<{root:string}>({ type: "inspect" });
    return { id: vault.device.id, root: info.root,
      extractable: vault.device.seal.extractable || vault.device.signer.extractable };
  });
  expect(handle.extractable).toBe(false);
  const restore = async (id: string) => {
    const { Vault, profile } = window as unknown as Fixture;
    try {
      const vault = await Vault.open(profile, id);
      const info = await vault.step<{root:string}>({ type: "inspect" });
      vault.close();
      return info.root;
    } catch (e) {
      return (e as Error).message;
    }
  };
  expect(await other.evaluate(restore, handle.id)).toBe("Busy");
  await page.reload();
  expect(await other.evaluate(restore, handle.id)).toBe(handle.root);
  expect(await other.evaluate(restore, "00".repeat(32))).toBe("SignerConflict");
});

interface Fixture {
  Vault: typeof import("../../src/hosted/vault").Vault;
  profile: import("../../src/hosted/profile").HostedProfile;
}
