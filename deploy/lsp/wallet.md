# Use a hosted RUSD channel on Pudge

Open the [FiberNuts testnet wallet](https://fibernuts.xyz) in a persistent browser
profile. You need a supported CKB testnet account, test RUSD and test CKB. The
project operates the Fiber node. You can sign up directly in the wallet.

**Keep this browser and its site data.** The channel signer and your ecash live
here. Reconnecting a funding account in another browser cannot restore either.
The mint controls issuance and redemption. Use test assets only.

## Connect and fund

1. Select RUSD at `mint.fibernuts.xyz`. Choose **Connect wallet** and select
   [a supported account](../../wallet/signer/README.md#connect-and-fund).
   Approve the sign-in message to link the browser and account. This moves no funds.
2. Enter the RUSD you want in the channel and choose **Check funds**. Budget for
   the 181 CKB reserve, change cells and network fee. Leave at least 200 CKB in a
   separate plain cell for recovery while the channel is open. The provider
   supplies its own CKB reserve. All the opening RUSD comes from your account.
3. Choose **Request proposal**. Compare the funding and return address, Pudge
   network, [RUSD type script and peer](README.md), inputs, reserves, change and
   fees. Expand **Funding transaction and inputs** to see the transaction details.
   Your opening fee is already included in the network fee for both sides.
4. **Continue to wallet** lets this browser sign the two channel commitments
   for that proposal. **Sign and fund** requests the separate funding signature
   from your wallet. Fiber broadcasts the verified transaction. If you used
   JoyID in the same tab, choose **Submit saved funding to Fiber** on return.
5. Keep this tab available. Wait for confirmation, the peer, the signer and
   protection checks. Funding a channel alone creates no ecash.

## Move RUSD between the channel and browser

- **Add cash from channel** treats your entry as a spending limit. Choose
  **Review transfer** to see the ecash, routing fee, total debit and remainder.
  For example, with a 1.00 RUSD limit and a 0.00495 fee, the channel pays
  0.99495, the mint issues 0.99 in whole cents and 0.00505 stays in the channel.
  Confirm once. The balance increases only after payment settles and the browser
  saves fresh proofs from the mint.
- **Cash out to channel** sends the requested amount back into the channel.
  You need capacity on the peer's side and enough ecash for the amount and fees.
  Check the mint fee, LSP fee, routing reserve and maximum debit before confirming.
  Check the channel credit and any returned ecash separately. To return the
  channel balance to the on-chain account, use **Close channel** and review the
  payout and closing fee.

## If something stops

- After a lost reply or reload, open **Fiber channel setup** with the same
  account. Use **Check status** for funding or **Check transfer** for payments.
  Keep the original operation. A timeout can leave a signature, payment or
  issuance pending. **Cancel review** is available only before dispatch.
- **Switch wallet** changes the funding account. Each address keeps its own
  signer and channel. Ecash stays with the browser and issuer. SUSD uses a
  [separate mint](https://susd.fibernuts.xyz/v1/info) and external invoices.
- Keep the signer available until the payout is confirmed. If the peer closes
  first, settlement can take longer and need a second on-chain spend. See the
  [recovery procedure](../../wallet/signer/README.md#private-channel-recovery)
  and [tested outcomes](verification.md). Do not share invoices, proofs,
  sign-in material, raw logs or browser storage when asking for help.
