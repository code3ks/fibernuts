//! Verify the on-chain lineage and review one RC2 withdrawal at a time.
use super::*;
use ckb_jsonrpc_types::{CellDep, CellInput, JsonBytes};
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
    #[serde(default)]
    descendants: Vec<observation::Mined>,
    wallet_input: Option<Input>,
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    wallet_input: Option<Input>,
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
        review: Box<Review>,
        witness: Option<JsonBytes>,
    },
}

struct Settlement<'a> {
    source: Hash256,
    delay: u64,
    expiry: u64,
    evidence: &'a Evidence,
}

fn mature(mined: u64, tip: u64, delay: u64) -> bool {
    let epochs = [mined, tip, delay].map(Epoch::from_full_value_unchecked);
    epochs.iter().all(|e| e.is_well_formed() && e.length() > 0)
        && epochs[0].to_rational() + epochs[2].to_rational() <= epochs[1].to_rational()
}

impl Evidence {
    fn verify(
        &self,
        source: Hash256,
        policy: &Policy,
        since: u64,
        expiry: u64,
    ) -> Result<Settlement<'_>> {
        // A single-part channel can have a TLC unlock and a peer balance
        // withdrawal before our final share. Both spend output zero.
        if self.descendants.len() > 1 || (self.child.is_none() && !self.descendants.is_empty()) {
            return Err(CONFLICT);
        }
        let mut parent = &self.spend;
        for child in self.child.iter().chain(&self.descendants) {
            child.check()?;
            let first = &child
                .transaction
                .inputs
                .first()
                .ok_or(INVALID)?
                .previous_output;
            if first.tx_hash.0 != parent.hash.0
                || first.index.value() != 0
                || child.confirmations > parent.confirmations
                || child.hash == parent.hash
                || child.transaction.outputs.first().is_none_or(|o| {
                    o.lock.code_hash != policy.commitment_lock.code_hash
                        || o.lock.hash_type != policy.commitment_lock.hash_type
                })
            {
                return Err(CONFLICT);
            }
            parent = child;
        }
        let tx = &parent.transaction;
        let point = &self.live.out_point;
        if self.genesis != PUDGE
            || self.median == 0
            || self.median > MAX_REVISION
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
        // The SDK independently checks the required fraction of the
        // commitment delay. Verify the actual input age at the anchored tip.
        if self.child.is_none() {
            if since >> 56 != 0xa0
                || !mature(
                    self.mined_epoch,
                    self.tip_epoch,
                    since & 0x00ff_ffff_ffff_ffff,
                )
            {
                return Err(PENDING);
            }
        } else if since != 0 {
            return Err(CONFLICT);
        }
        if expiry != 0
            && (expiry >> 56 != 0x40 || self.median / 1000 <= (expiry & 0x00ff_ffff_ffff_ffff))
        {
            return Err(PENDING);
        }
        Ok(Settlement {
            source,
            delay: since,
            expiry,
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
        let cell = std::iter::once(&self.evidence.live)
            .chain(&self.evidence.wallet_input)
            .find(|cell| point == &packed::OutPoint::from(cell.out_point.clone()))
            .ok_or(SignerError::ChannelNotBound)?;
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
        let wallet = &self.evidence.wallet_input;
        if inputs.len() != 1 + usize::from(wallet.is_some())
            || wallet.as_ref().is_some_and(|cell| {
                inputs[1].previous_output() != cell.out_point.clone().into()
                    || inputs[1].since() != self.expiry.pack()
            })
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
    chain: &Settlement<'_>,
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
    if let Some(cell) = &chain.evidence.wallet_input {
        if cell.output.lock != policy.wallet
            || policy.wallet != policy.shutdown
            || cell.output.type_.is_some()
            || !cell.data.is_empty()
            || cell.out_point == chain.evidence.live.out_point
            || cell.output.capacity.value() < 20_000_000_000
        {
            return Err(CONFLICT);
        }
        tx.inputs.push(CellInput {
            previous_output: cell.out_point.clone(),
            since: chain.expiry.into(),
        });
        tx.witnesses.push(JsonBytes::default());
        for dep in &policy.wallet_deps {
            if !tx.cell_deps.contains(dep) {
                tx.cell_deps.push(dep.clone());
            }
        }
    }
    let payout = &mut tx.outputs[last];
    if payout.type_.is_none() || funding::amount(payout, &tx.outputs_data[last])? != amount {
        return Err(CONFLICT);
    }
    payout.lock = policy.shutdown.clone();
    let mut capacity = payout.capacity.value();
    if let Some(cell) = &chain.evidence.wallet_input {
        // UDT TLC templates keep all original CKB in the residual cell.
        // Return the entire extra input to its own lock minus the fee.
        if chain.evidence.live.output.capacity != tx.outputs[0].capacity {
            return Err(CONFLICT);
        }
        capacity = cell.output.capacity.value();
    }
    let mut priced = tx.clone();
    if chain.evidence.wallet_input.is_some() {
        // Bound the serialized CCC witness cost before prompting the user.
        priced.witnesses[1] = JsonBytes::from_vec(vec![0; 1024]);
    }
    let packed: packed::Transaction = priced.into();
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
            required_expiry_since,
        } = &wire.status
        else {
            return Err(PENDING);
        };
        if *expires_at_ms <= now || *expires_at_ms > MAX_REVISION {
            return Err(CONFLICT);
        }
        let source = self.spend.ok_or(PENDING)?;
        if evidence.spend.hash != source {
            return Err(CONFLICT);
        }
        let record = self.published(session, &evidence.spend).await?;
        let since = content
            .transaction
            .inputs
            .first()
            .ok_or(CONFLICT)?
            .since
            .value();
        let chain = evidence.verify(
            record.reference.tx_hash.into(),
            &self.policy,
            since,
            required_expiry_since.unwrap_or(0),
        )?;
        let snapshot = &record.settlement.data;
        // The independently identified commitment may precede the latest
        // counters. The SDK validates the exact remaining witness and unlock.
        let expected = match content.key_purpose {
            OnchainKeyPurpose::Settlement
                if required_expiry_since.is_none() && evidence.wallet_input.is_none() =>
            {
                if snapshot.tlcs.is_empty() {
                    snapshot.local_amount
                } else {
                    // The final party can receive the entire remaining
                    // UDT cell. The SDK verifies the committed witness.
                    let out = content.transaction.outputs.last().ok_or(CONFLICT)?;
                    funding::amount(
                        out,
                        content.transaction.outputs_data.last().ok_or(CONFLICT)?,
                    )?
                }
            }
            OnchainKeyPurpose::Tlc { commitment_number } if evidence.wallet_input.is_some() => {
                let [tlc] = &snapshot.tlcs[..] else {
                    return Err(CONFLICT);
                };
                let inbound = tlc.tlc_id.is_received() == record.reference.for_remote;
                if tlc.local_key_commitment_number != Some(commitment_number)
                    || (if inbound {
                        required_expiry_since.is_some() || !self.released_invoice(tlc.payment_hash)
                    } else {
                        *required_expiry_since
                            != Some(fiber_types::watchtower::settlement_timestamp_since(
                                tlc.expiry,
                            ))
                    })
                    || content.transaction.outputs.len() != 2
                {
                    return Err(CONFLICT);
                }
                tlc.payment_amount
            }
            _ => return Err(CONFLICT),
        };
        let (fee_rate, deps) = match &intent {
            Intent::Review {
                fee_rate,
                cell_deps,
            } => (*fee_rate, cell_deps.as_slice()),
            Intent::Approve { review, .. } => (
                review.fee_rate,
                review
                    .transaction
                    .cell_deps
                    .get(..content.transaction.cell_deps.len())
                    .ok_or(CONFLICT)?,
            ),
        };
        let (transaction, fee) = fund(
            content.transaction.clone(),
            deps,
            &self.policy,
            fee_rate,
            expected,
            &chain,
        )?;
        let review = Review {
            request_id: *request_id,
            expires_at_ms: *expires_at_ms,
            fee_rate,
            fee,
            wallet_input: evidence.wallet_input.clone(),
            transaction,
        };
        let auth = OnchainSpendAuthorization {
            source: record.reference.clone(),
            destination: self.policy.shutdown.clone().into(),
            fee_sponsor_lock: None,
            fee,
            additional_inputs: evidence
                .wallet_input
                .iter()
                .map(|c| c.out_point.clone().into())
                .collect(),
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
        // Refuse changed terms under an existing ID before asking the wallet
        // to sign anything. A renewed request gets a complete fresh review.
        if self
            .payout_signature
            .as_ref()
            .is_some_and(|(prior, reply)| *prior != digest && reply.request_id == review.request_id)
            || self
                .earlier_payouts
                .iter()
                .any(|p| p.request_id == review.request_id)
        {
            return Err(CONFLICT);
        }
        let mut funded = review.transaction.clone();
        if let Intent::Approve { witness, .. } = &intent {
            match (witness, &review.wallet_input) {
                (Some(bytes), Some(_)) if (1..=1024).contains(&bytes.len()) => {
                    let args =
                        packed::WitnessArgs::from_slice(bytes.as_bytes()).map_err(|_| CONFLICT)?;
                    if args
                        .lock()
                        .to_opt()
                        .is_none_or(|lock| lock.raw_data().iter().all(|byte| *byte == 0))
                        || args.input_type().to_opt().is_some()
                        || args.output_type().to_opt().is_some()
                    {
                        return Err(CONFLICT);
                    }
                    funded.witnesses[1] = bytes.clone();
                }
                (None, None) => (),
                (None, Some(_))
                    if self
                        .payout_signature
                        .as_ref()
                        .is_some_and(|(id, _)| *id == digest) => {}
                _ => return Err(CONFLICT),
            }
        }
        let (_, ProcessOutcome::NeedConfirmation(pending)) =
            Box::pin(session.handle_watchtower_status_result(
                wire,
                now,
                Some((funded.clone(), auth)),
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
        let Intent::Approve {
            review: approved, ..
        } = intent
        else {
            let mut value = json!(review);
            if self
                .payout_signature
                .as_ref()
                .is_some_and(|(id, _)| *id == digest)
            {
                value["replay"] = json!(true);
            }
            return Ok(value);
        };
        if *approved != review {
            return Err(CONFLICT);
        }
        if let Some((prior, reply)) = &self.payout_signature {
            if *prior == digest {
                return Ok(json!(reply));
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
            || reply.signed_transaction != funded
            || reply.signature.len() != 65
        {
            return Err(CONFLICT);
        }
        let value = json!(reply);
        if let Some((_, previous)) = self.payout_signature.replace((digest, Box::new(reply))) {
            self.earlier_payouts.push(*previous);
        }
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
