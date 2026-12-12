const port = Number(process.env.WALLET_TEST_PORT ?? 5174);
export const walletUrl = `http://127.0.0.1:${port}`;
export const walletWithSusdUrl = `http://127.0.0.1:${port + 2}`;
export const susdMintUrl = "https://susd-mint.test";
