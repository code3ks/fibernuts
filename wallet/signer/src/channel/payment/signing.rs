use super::*;
use ckb_types::packed::{CellInput, OutPoint};
use fiber_json_types::{ChannelSigningTransition::*, GetChannelSigningStatusResult};
use fiber_lsp_sdk::{ChainVerifier, ProcessOutcome, SignerError, SubmitParams, VerifiedCell};
use fiber_types::{blake2b_hash_with_salt, Hash256 as Hash};

/// Only the verified funding cell and independent tip time are in scope.
/// This verifier cannot authorize any on-chain wallet spend.
struct Funding<'a> {
    live: &'a Input,
    median: u64,
}

#[cfg_attr(target_arch = "wasm32", async_trait::async_trait(?Send))]
#[cfg_attr(not(target_arch = "wasm32"), async_trait::async_trait)]
impl ChainVerifier for Funding<'_> {
    async fn live_cell(&self, point: &OutPoint) -> std::result::Result<VerifiedCell, SignerError> {
        if point != &OutPoint::from(self.live.out_point.clone()) {
            return Err(SignerError::ChannelNotBound);
        }
        Ok(VerifiedCell {
            output: self.live.output.clone().into(),
            data: self.live.data.as_bytes().to_vec(),
        })
    }
    async fn median_time_ms(&self) -> std::result::Result<u64, SignerError> {
        Ok(self.median)
    }
    async fn verify_commitment_lineage(
        &self,
        _: Hash,
        _: &OutPoint,
    ) -> std::result::Result<(), SignerError> {
        Err(SignerError::ChannelNotBound)
    }
    async fn verify_maturity(&self, _: &[CellInput]) -> std::result::Result<(), SignerError> {
        Err(SignerError::ChannelNotBound)
    }
}

impl Transfer {
    pub(super) async fn authorize_refund(
        &mut self,
        signer: &Signer,
        row: &Channel,
        status: &ChannelSigningStatus,
        balances: (u128, u128),
    ) -> Result<()> {
        let ChannelSigningStatus::SignatureRequired {
            transition: SendCommitmentSigned | CompleteReceivedCommitment,
            settlement: Some(next),
            ..
        } = status
        else {
            return Ok(());
        };
        // A replacement can cancel and retry in one commitment. In that
        // case the snapshot must debit exactly one new, observed attempt.
        // The SDK checks the other lane and the original terms before commit.
        let refund = match next.tlcs.as_slice() {
            [] => (next.local_amount, next.remote_amount) == balances,
            [attempt] => {
                self.accepted.is_some_and(|old| attempt.tlc_id > old.0)
                    && next.local_amount.checked_add(self.terms.amount) == Some(balances.0)
                    && next.remote_amount == balances.1
                    && row.pending_tlcs.iter().any(|t| {
                        t.id == attempt.tlc_id && t.expiry == attempt.expiry && self.matches_tlc(t)
                    })
            }
            _ => false,
        };
        if matches!(self.status, Status::Created | Status::Inflight)
            && !self.terms.inbound
            && !self.released
            && row.pending_tlcs.iter().any(|t| {
                self.accepted == Some((t.id, t.expiry)) && self.matches_tlc(t) && Self::removing(t)
            })
            && (row.local_balance, row.remote_balance) == balances
            && refund
        {
            signer
                .authorize_cancellation(self.terms.payment_hash)
                .await
                .map_err(|_| CONFLICT)?;
            let id = self.accepted.ok_or(CONFLICT)?;
            if !self.refunds.contains(&id) {
                self.refunds.push(id);
            }
        }
        Ok(())
    }

    pub(super) async fn release(
        &mut self,
        signer: &Signer,
        row: &Channel,
        live: &Input,
        median: u64,
        now: u64,
    ) -> Result<Value> {
        if median == 0 || median > MAX_REVISION || row.pending_tlcs.len() != 1 {
            return Err(PENDING);
        }
        let hash = self.terms.payment_hash;
        let secret = self.secret.ok_or(CONFLICT)?;
        // Leave time for the vault commit and bounded transport. Re-run the SDK
        // even after a lost settlement response. The secret may already be public.
        let deadline = now.checked_add(30_000).ok_or(INVALID)?;
        let reference = signer
            .authorize_preimage_release(
                hash,
                secret.into(),
                deadline,
                &Funding {
                    live,
                    median: median + 30_000,
                },
            )
            .await
            .map_err(|_| PENDING)?;
        if row.latest_commitment_transaction_hash != Some(reference.tx_hash.into()) {
            return Err(CONFLICT);
        }
        self.released = true;
        Ok(
            json!({"settle":{"payment_hash":hash, "payment_preimage":Hash::from(secret)}, "until":deadline}),
        )
    }

    pub(super) async fn sign(
        &mut self,
        session: &mut Session,
        wire: GetChannelSigningStatusResult,
        now: u64,
    ) -> Result<SubmitChannelSignatureParams> {
        let channel = wire.channel_id;
        let ChannelSigningStatus::SignatureRequired {
            request_id,
            transition,
            content,
            settlement,
            ..
        } = &wire.status
        else {
            return Err(INVALID);
        };
        let request = *request_id;
        let commitment = matches!(
            transition,
            SendCommitmentSigned | CompleteReceivedCommitment
        );
        if content.v2.as_ref().is_none_or(|v| v.channel_id != channel)
            || !matches!(
                transition,
                SendCommitmentSigned
                    | CompleteReceivedCommitment
                    | SendRevokeAndAck
                    | CompleteReceivedRevokeAndAck
            )
            || commitment != settlement.is_some()
        {
            return Err(INVALID);
        }
        let digest = blake2b_hash_with_salt(
            &serde_json::to_vec(&wire).map_err(|_| INVALID)?,
            b"fibernuts-payment/v1",
        );
        if let Some((prior, reply)) = self
            .signatures
            .iter()
            .find(|(_, r)| r.request_id == request)
        {
            if prior != &digest || self.signatures.last().is_none_or(|(d, _)| d != prior) {
                return Err(CONFLICT);
            }
            return Ok(reply.clone());
        }
        let tlc = settlement
            .as_ref()
            .and_then(|s| s.tlcs.first())
            .map(|t| (t.tlc_id, t.expiry));
        // The melt quote can expire earlier than the hash-only invoice.
        // Expiry fences first acceptance, never resolution of an existing TLC.
        match (self.accepted, tlc) {
            (None, None) => return Err(CONFLICT),
            (None, Some(_))
                if !self.terms.inbound && now >= self.quote.as_ref().ok_or(CONFLICT)?.expires =>
            {
                return Err(CONFLICT)
            }
            (Some(prior), Some(next)) if prior != next && !self.retry(next) => {
                return Err(CONFLICT)
            }
            _ => {}
        }
        if let Some(snapshot) = settlement {
            if snapshot.tlcs.len() > 1
                || snapshot.tlcs.iter().any(|t| {
                    t.payment_hash != self.terms.payment_hash.into()
                        || t.inbound != self.terms.inbound
                        || t.payment_amount != self.terms.amount
                        || self.status == Status::Failed
                })
            {
                return Err(CONFLICT);
            }
        }
        // The reviewed single-payment terms are the only manual approval.
        // The SDK verifies the transaction, TLC, nonce, peer and replacement
        // commitment again on confirm. An unknown transition never gets here.
        let ProcessOutcome::NeedConfirmation(pending) = session
            .handle_channel_status(channel.into(), wire.status, now)
            .await
            .map_err(|_| INVALID)?
        else {
            return Err(INVALID);
        };
        if pending.request_id != request.into()
            || !pending.prepared.review().warnings.is_empty()
            || pending
                .prepared
                .commitment_review()
                .is_some_and(|c| c.version <= 1)
        {
            return Err(CONFLICT);
        }
        let SubmitParams::Channel(response) =
            session.confirm(pending, now).await.map_err(|_| CONFLICT)?
        else {
            return Err(CONFLICT);
        };
        if response.channel_id != channel || response.request_id != request {
            return Err(CONFLICT);
        }
        self.accepted = tlc.or(self.accepted);
        self.signatures.push((digest, response.clone()));
        Ok(response)
    }
}

pub(super) async fn settled(signer: &Signer, row: &Channel) -> Result<bool> {
    let records = signer.recovery_records().await.map_err(|_| CONFLICT)?;
    let retired = signer.revocation_records().await.map_err(|_| CONFLICT)?;
    let mut lanes = [false; 2];
    for r in records {
        if retired.iter().any(|rev| rev.context.revoked == r.reference) {
            continue;
        }
        let remote = r.reference.for_remote;
        let data = r.settlement.data;
        if !data.tlcs.is_empty()
            || data.local_amount != row.local_balance
            || data.remote_amount != row.remote_balance
            || (!remote
                && (r.complete_signature.is_none()
                    || row.latest_commitment_transaction_hash != Some(r.reference.tx_hash.into())))
        {
            return Ok(false);
        }
        lanes[usize::from(remote)] = true;
    }
    Ok(lanes == [true, true])
}
