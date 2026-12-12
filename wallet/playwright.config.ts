import { defineConfig } from "@playwright/test";
import { susdMintUrl, walletUrl, walletWithSusdUrl } from "./tests/servers";

export default defineConfig({
  testDir: "./tests",
  outputDir: "./test-results",
  preserveOutput: "always",
  reporter: "list",
  use: {
    baseURL: walletUrl,
    channel: "chrome",
    headless: true,
    screenshot: "only-on-failure",
    trace: "retain-on-failure",
  },
  webServer: [walletUrl, walletWithSusdUrl].map((url) => ({
    command: `npm run dev -- --host 127.0.0.1 --strictPort --port ${new URL(url).port}`,
    url,
    reuseExistingServer: false,
    timeout: 30_000,
    env: {
      VITE_MINT_URL: url,
      VITE_SUSD_MINT_URL: url === walletWithSusdUrl ? susdMintUrl : "",
      VITE_NETWORK_LABEL: "CKB Testnet / Fiber",
      VITE_ASSET_CODE_HASH: `0x${"11".repeat(32)}`,
      VITE_ASSET_HASH_TYPE: "type",
      VITE_ASSET_ARGS: `0x${"22".repeat(32)}`,
    },
  })),
});
