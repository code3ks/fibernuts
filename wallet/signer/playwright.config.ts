import { defineConfig } from "@playwright/test";
import { readFileSync } from "node:fs";
import { parseEnv } from "node:util";

const port = Number(process.env.SIGNER_TEST_PORT ?? 15180);
export default defineConfig({
  testDir: "./tests",
  outputDir: "../test-results/signer",
  reporter: "list",
  workers: 1,
  use: {
    baseURL: "http://127.0.0.1:" + port,
    channel: "chrome",
    trace: "off",
    screenshot: "off",
    video: "off",
  },
  webServer: {
    env: {
      ...parseEnv(readFileSync(new URL("../.env.example", import.meta.url), "utf8")),
      // Exercise the public deployment's label with the pinned RUSD script.
      VITE_NETWORK_LABEL: "CKB Testnet",
      VITE_SUSD_MINT_URL: "https://susd.fibernuts.xyz",
    },
    command: "npm --prefix .. run dev -- --host 127.0.0.1 --strictPort --port " + port,
    url: "http://127.0.0.1:" + port,
    reuseExistingServer: false,
  },
});
