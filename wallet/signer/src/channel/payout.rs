//! Final RUSD balance only. Never authorize a TLC, fee sponsor or extra wallet input.
use super::*;
use ckb_jsonrpc_types::CellDep;
use ckb_types::{core::EpochNumberWithFraction as Epoch, packed, prelude::*};
use fiber_json_types::{
    GetWatchtowerSigningStatusResult, OnchainKeyPurpose, WatchtowerSigningStatus,
};
use fiber_lsp_sdk::{
    ChainVerifier, NoopWatchtowerEventHandler, OnchainSpendAuthorization, ProcessOutcome,
    SignerError, SubmitParams, VerifiedCell,
};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Evidence {
    genesis: String,
    spend: observation::Mined,
    child: Option<observation::Mined>,
    live: Input,
    mined_epoch: u64,
    tip_epoch: u64,
    median: u64,
}

#[derive(Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub(crate) struct Review {
    request_id: Hash256,
    expires_at_ms: u64,
    fee_rate: u64,
    fee: u64,
    transaction: FundingTx,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub(crate) enum Intent {
    Review {
        fee_rate: u64,
        cell_deps: Vec<CellDep>,
    },
    Approve {
        review: Review,
    },
}

struct Settlement<'a> {
    source: Hash256,
    delay: u64,
    evidence: &'a Evidence,
}

fn mature(mined: u64, tip: u64, delay: u64) -> bool {
    let epochs = [mined, tip, delay].map(Epoch::from_full_value_unchecked);
    epochs.iter().all(|e| e.is_well_formed() && e.length() > 0)
        && epochs[0].to_rational() + epochs[2].to_rational() <= epochs[1].to_rational()
}

impl Evidence {
    fn verify<'a>(&'a self, source: Hash256, policy: &Policy) -> Result<Settlement<'a>> {
        let parent = self.child.as_ref().unwrap_or(&self.spend);
        parent.check()?;
        let tx = &parent.transaction;
        let point = &self.live.out_point;
        if self.genesis != PUDGE
            || self.median == 0
            || parent.confirmations < policy.confirmations
            || parent.confirmations > self.spend.confirmations
            || parent.hash.0 != point.tx_hash.0
            || point.index.value() != 0
            || tx.outputs.first() != Some(&self.live.output)
            || tx.outputs_data.first() != Some(&self.live.data)
            || self.live.output.type_.is_none()
        {
            return Err(CONFLICT);
        }
        // With no pending TLCs there can be at most one residual commitment.
        // Only an already mined first-party withdrawal can remove the delay.
        let delay = if self.child.is_none() {
            if !mature(
                self.mined_epoch,
                self.tip_epoch,
                policy.commitment_delay_epoch,
            ) {
                return Err(PENDING);
            }
            0xa000_0000_0000_0000 | policy.commitment_delay_epoch
        } else {
            let first = &tx.inputs.first().ok_or(INVALID)?.previous_output;
            if first.tx_hash.0 != self.spend.hash.0 || first.index.value() != 0 {
                return Err(CONFLICT);
            }
            0
        };
        Ok(Settlement {
            source,
            delay,
            evidence: self,
        })
    }
}

#[cfg_attr(target_arch = "wasm32", async_trait::async_trait(?Send))]
#[cfg_attr(not(target_arch = "wasm32"), async_trait::async_trait)]
impl ChainVerifier for Settlement<'_> {
    async fn live_cell(
        &self,
        point: &packed::OutPoint,
    ) -> std::result::Result<VerifiedCell, SignerError> {
        let cell = &self.evidence.live;
        if point != &packed::OutPoint::from(cell.out_point.clone()) {
            return Err(SignerError::ChannelNotBound);
        }
        Ok(VerifiedCell {
            output: cell.output.clone().into(),
            data: cell.data.as_bytes().to_vec(),
        })
    }

    async fn verify_commitment_lineage(
        &self,
        source: fiber_types::Hash256,
        point: &packed::OutPoint,
    ) -> std::result::Result<(), SignerError> {
        if source != self.source.into()
            || point != &packed::OutPoint::from(self.evidence.live.out_point.clone())
        {
            return Err(SignerError::ChannelNotBound);
        }
        Ok(())
    }

    async fn verify_maturity(
        &self,
        inputs: &[packed::CellInput],
    ) -> std::result::Result<(), SignerError> {
        if inputs.len() != 1
            || inputs[0].since() != self.delay.pack()
            || inputs[0].previous_output() != self.evidence.live.out_point.clone().into()
        {
            return Err(SignerError::ChannelNotBound);
        }
        Ok(())
    }

    async fn median_time_ms(&self) -> std::result::Result<u64, SignerError> {
        Ok(self.evidence.median)
    }
}

fn fund(
    mut tx: FundingTx,
    expected: &[CellDep],
    policy: &Policy,
    fee_rate: u64,
    amount: u128,
) -> Result<(FundingTx, u64)> {
    if fee_rate < policy.commitment_fee_rate
        || fee_rate > policy.max_close_fee_rate
        || expected.is_empty()
        || expected.len() > 64
        || expected
            .iter()
            .map(|d| &d.out_point)
            .collect::<std::collections::HashSet<_>>()
            .len()
            != expected.len()
        || tx.cell_deps.len() != expected.len()
        || !expected.iter().all(|d| tx.cell_deps.contains(d))
        || tx.inputs.len() != 1
        || tx.witnesses.len() != 1
        || !(1..=2).contains(&tx.outputs.len())
        || tx.outputs_data.len() != tx.outputs.len()
    {
        return Err(CONFLICT);
    }
    let last = tx.outputs.len() - 1;
    let payout = &mut tx.outputs[last];
    if payout.type_.is_none() || funding::amount(payout, &tx.outputs_data[last])? != amount {
        return Err(CONFLICT);
    }
    payout.lock = policy.shutdown.clone();
    let capacity = payout.capacity.value();
    let packed: packed::Transaction = tx.clone().into();
    let fee = u64::try_from(
        (u128::from(fee_rate) * packed.serialized_size_in_block() as u128).div_ceil(1000),
    )
    .map_err(|_| INVALID)?;
    if fee == 0 || fee > policy.max_close_fee {
        return Err(CONFLICT);
    }
    tx.outputs[last].capacity = capacity.checked_sub(fee).ok_or(INVALID)?.into();
    Ok((tx, fee))
}

impl Journal {
    pub(super) async fn payout(
        &mut self,
        session: &HostedSession<Transaction>,
        tower: &str,
        evidence: Evidence,
        intent: Intent,
        now: u64,
    ) -> Result<Value> {
        let wire: GetWatchtowerSigningStatusResult = decode_rpc(tower)?;
        let channel = self.binding()?.channel_id;
        if wire.channel_id != channel
            || self.point.problem == Some(Problem::Recoverable(Reason::ChainConflict))
        {
            return Err(CONFLICT);
        }
        let WatchtowerSigningStatus::ExternalFundingRequired {
            request_id,
            expires_at_ms,
            content,
            required_expiry_since: None,
        } = &wire.status
        else {
            return Err(PENDING);
        };
        if content.key_purpose != OnchainKeyPurpose::Settlement
            || *expires_at_ms <= now
            || *expires_at_ms > MAX_REVISION
        {
            return Err(CONFLICT);
        }
        let source = self.spend.ok_or(PENDING)?;
        if evidence.spend.hash != source {
            return Err(CONFLICT);
        }
        let record = self.published(session, &evidence.spend).await?;
        let chain = evidence.verify(record.reference.tx_hash.into(), &self.policy)?;
        let snapshot = &record.settlement.data;
        let balances = self.balances()?;
        if !snapshot.tlcs.is_empty() || (snapshot.local_amount, snapshot.remote_amount) != balances
        {
            return Err(CONFLICT);
        }
        let (fee_rate, deps) = match &intent {
            Intent::Review {
                fee_rate,
                cell_deps,
            } => (*fee_rate, cell_deps),
            Intent::Approve { review } => (review.fee_rate, &review.transaction.cell_deps),
        };
        let (transaction, fee) = fund(
            content.transaction.clone(),
            deps,
            &self.policy,
            fee_rate,
            balances.0,
        )?;
        let review = Review {
            request_id: *request_id,
            expires_at_ms: *expires_at_ms,
            fee_rate,
            fee,
            transaction,
        };
        let auth = OnchainSpendAuthorization {
            source: record.reference.clone(),
            destination: self.policy.shutdown.clone().into(),
            fee_sponsor_lock: None,
            fee,
            additional_inputs: vec![],
            cell_deps: review
                .transaction
                .cell_deps
                .iter()
                .cloned()
                .map(Into::into)
                .collect(),
        };
        let digest = fiber_types::blake2b_hash_with_salt(
            &serde_json::to_vec(&(&review, &wire)).map_err(|_| INVALID)?,
            b"fibernuts-payout/v1",
        );
        let (_, ProcessOutcome::NeedConfirmation(pending)) =
            Box::pin(session.handle_watchtower_status_result(
                wire,
                now,
                Some((review.transaction.clone(), auth)),
                &chain,
                &mut NoopWatchtowerEventHandler,
            ))
            .await
            .map_err(|_| INVALID)?
        else {
            return Err(CONFLICT);
        };
        if pending.channel_id != channel.into()
            || pending.request_id != review.request_id.into()
            || !pending.is_external_funding()
        {
            return Err(CONFLICT);
        }
        let Intent::Approve { review: approved } = intent else {
            return Ok(json!(review));
        };
        if approved != review {
            return Err(CONFLICT);
        }
        if let Some((prior, reply)) = &self.payout_signature {
            if *prior == digest {
                return Ok(json!(reply));
            }
            // A peer may win the race for the original commitment. Only
            // its mined residual can supersede an earlier signed withdrawal.
            if reply.request_id == review.request_id
                || chain.delay != 0
                || reply
                    .signed_transaction
                    .inputs
                    .first()
                    .is_none_or(|i| i.previous_output.tx_hash.0 != source.0)
            {
                return Err(CONFLICT);
            }
        }
        let SubmitParams::Watchtower(reply) =
            Box::pin(session.confirm_external_funding_onchain(pending, &chain, now))
                .await
                .map_err(|_| CONFLICT)?
        else {
            return Err(CONFLICT);
        };
        if reply.request_id != review.request_id
            || reply.channel_id != channel
            || reply.signed_transaction != review.transaction
            || reply.signature.len() != 65
        {
            return Err(CONFLICT);
        }
        let value = json!(reply);
        self.payout_signature = Some((digest, Box::new(reply)));
        self.point.bump()?;
        Ok(value)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn delay_uses_the_exact_fraction_across_different_epoch_lengths() {
        let mined = Epoch::new(200, 1776, 1800).full_value();
        let delay = Epoch::new(1, 0, 1).full_value();
        assert!(!mature(
            mined,
            Epoch::new(201, 1479, 1500).full_value(),
            delay
        ));
        assert!(mature(
            mined,
            Epoch::new(201, 1480, 1500).full_value(),
            delay
        ));
        assert!(!mature(mined, 201, delay));
    }
}
