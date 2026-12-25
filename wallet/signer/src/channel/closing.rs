use super::*;
use ckb_jsonrpc_types::{CellDep, JsonBytes};
use ckb_types::{packed, prelude::*};
use fiber_json_types::{ChannelSigningStatus, ChannelSigningTransition, Musig2SignableContent};
use fiber_lsp_sdk::{CloseAuthorization, ProcessOutcome, SubmitParams};

#[derive(Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub(crate) struct CloseReview {
    pub fee_rate: u64,
    pub local_fee: u64,
    pub remote_fee: u64,
    pub transaction: FundingTx,
}

impl Journal {
    // RC2's counterparty can publish its commitment after 30 seconds. Review
    // the exact transaction before shutdown, never while that timer runs.
    pub(super) fn close_review(
        &self,
        fee_rate: u64,
        cell_deps: Vec<CellDep>,
    ) -> Result<CloseReview> {
        if self.payment_pending()
            || fee_rate < self.policy.commitment_fee_rate
            || fee_rate > self.policy.max_close_fee_rate
            || cell_deps.is_empty()
            || cell_deps.len() > 64
            || cell_deps
                .iter()
                .collect::<std::collections::HashSet<_>>()
                .len()
                != cell_deps.len()
        {
            return Err(CONFLICT);
        }
        let request = self.request.as_ref().ok_or(CONFLICT)?;
        let ctx = self
            .proposal
            .as_ref()
            .and_then(|p| p.opening_context.as_ref())
            .ok_or(CONFLICT)?;
        let local: fiber_types::Pubkey = request
            .external_channel_signer
            .as_ref()
            .ok_or(CONFLICT)?
            .base_public_keys
            .funding_pubkey
            .try_into()
            .map_err(|_| INVALID)?;
        let remote: fiber_types::Pubkey = ctx.remote_funding_key.try_into().map_err(|_| INVALID)?;
        let asset = request.funding_udt_type_script.clone().ok_or(CONFLICT)?;
        let (ours, theirs) = self.balances()?;
        let output = |capacity: u64, lock| ckb_jsonrpc_types::CellOutput {
            capacity: capacity.into(),
            lock,
            type_: Some(asset.clone()),
        };
        let mut tx = FundingTx {
            cell_deps,
            inputs: vec![ckb_jsonrpc_types::CellInput {
                since: 0u64.into(),
                previous_output: ckb_jsonrpc_types::OutPoint {
                    tx_hash: self.binding()?.funding_tx_hash.0.into(),
                    index: 0u32.into(),
                },
            }],
            outputs: vec![
                output(ctx.local_reserved_ckb_amount, self.policy.shutdown.clone()),
                output(
                    ctx.remote_reserved_ckb_amount,
                    ctx.remote_shutdown_script.clone(),
                ),
            ],
            outputs_data: vec![
                JsonBytes::from_vec(ours.to_le_bytes().to_vec()),
                JsonBytes::from_vec(theirs.to_le_bytes().to_vec()),
            ],
            ..Default::default()
        };
        // The initiating party pays for the 112-byte funding witness. RC2
        // automatically accepts an adequate rate with a zero remote share.
        let raw: packed::Transaction = tx.clone().into();
        let size = raw
            .as_builder()
            .witnesses(vec![[0u8; 112].pack()].pack())
            .build()
            .serialized_size_in_block();
        let fee = u64::try_from(u128::from(fee_rate) * size as u128 / 1000).map_err(|_| INVALID)?;
        if fee == 0 || fee > self.policy.max_close_fee {
            return Err(CONFLICT);
        }
        tx.outputs[0].capacity = ctx
            .local_reserved_ckb_amount
            .checked_sub(fee)
            .ok_or(CONFLICT)?
            .into();
        if local > remote {
            tx.outputs.swap(0, 1);
            tx.outputs_data.swap(0, 1);
        }
        Ok(CloseReview {
            fee_rate,
            local_fee: fee,
            remote_fee: 0,
            transaction: tx,
        })
    }
    // RC2 charges each side the fee it advertised. A peer may reduce its
    // own CKB output, never the reviewed local payout or either UDT amount.
    fn with_peer_fee(&self, mut review: CloseReview, tx: &FundingTx) -> Result<CloseReview> {
        let peer = &self
            .proposal
            .as_ref()
            .and_then(|p| p.opening_context.as_ref())
            .ok_or(CONFLICT)?
            .remote_shutdown_script;
        let index = review
            .transaction
            .outputs
            .iter()
            .position(|o| o.lock == *peer)
            .ok_or(CONFLICT)?;
        if peer == &self.policy.shutdown || tx.outputs.len() != 2 {
            return Err(CONFLICT);
        }
        let capacity = tx.outputs[index].capacity;
        let remote = &mut review.transaction.outputs[index];
        review.remote_fee = remote
            .capacity
            .value()
            .checked_sub(capacity.value())
            .ok_or(CONFLICT)?;
        remote.capacity = capacity;
        let total = review
            .local_fee
            .checked_add(review.remote_fee)
            .ok_or(CONFLICT)?;
        if total == 0 || total > self.policy.max_close_fee || &review.transaction != tx {
            return Err(CONFLICT);
        }
        Ok(review)
    }

    pub(super) async fn peer_close(
        &self,
        state: &State,
        session: &HostedSession<Transaction>,
        node: &Node,
        deps: Vec<CellDep>,
        now: u64,
    ) -> Result<CloseReview> {
        let wire = self.closing_status(state, session, node, now).await?;
        let ChannelSigningStatus::SignatureRequired {
            transition: ChannelSigningTransition::SendClosingSigned,
            content,
            settlement: None,
            ..
        } = wire.status
        else {
            return Err(PENDING);
        };
        let Musig2SignableContent::CooperativeCloseTransaction { transaction } = content.content
        else {
            return Err(CONFLICT);
        };
        let mut review = self.close_review(self.policy.commitment_fee_rate, deps)?;
        let wallet = review
            .transaction
            .outputs
            .iter_mut()
            .find(|o| o.lock == self.policy.shutdown)
            .ok_or(CONFLICT)?;
        wallet.capacity = wallet
            .capacity
            .value()
            .checked_add(review.local_fee)
            .ok_or(CONFLICT)?
            .into();
        review.local_fee = 0;
        review.fee_rate = 0;
        self.with_peer_fee(review, &transaction)
    }

    pub(super) async fn sign_close(
        &mut self,
        state: &State,
        session: &mut HostedSession<Transaction>,
        node: Node,
        now: u64,
    ) -> Result<Value> {
        let approval = self.approved_close.as_ref().ok_or(CONFLICT)?;
        let wire = self.closing_status(state, session, &node, now).await?;
        let ChannelSigningStatus::SignatureRequired {
            request_id,
            transition: ChannelSigningTransition::SendClosingSigned,
            content,
            settlement: None,
            ..
        } = &wire.status
        else {
            return Err(PENDING);
        };
        let request = *request_id;
        let Musig2SignableContent::CooperativeCloseTransaction { transaction } = &content.content
        else {
            return Err(CONFLICT);
        };
        if content
            .v2
            .as_ref()
            .is_none_or(|v| v.channel_id != wire.channel_id)
        {
            return Err(CONFLICT);
        }
        let remote_fee = if transaction == &approval.transaction {
            approval.remote_fee
        } else {
            if approval.remote_fee != 0 || approval.local_fee == 0 {
                return Err(CONFLICT);
            }
            self.with_peer_fee(
                self.close_review(approval.fee_rate, approval.transaction.cell_deps.clone())?,
                transaction,
            )?
            .remote_fee
        };
        let digest = fiber_types::blake2b_hash_with_salt(
            &serde_json::to_vec(&(&approval, &wire)).map_err(|_| INVALID)?,
            b"fibernuts-close/v1",
        );
        if let Some((prior, reply)) = &self.closing_signature {
            return if *prior == digest {
                Ok(json!(reply))
            } else {
                Err(CONFLICT)
            };
        }
        // The SDK checks both commitment lanes, both payouts and the V2 nonce
        // against the bound funding transaction before signing.
        let id = wire.channel_id.into();
        session
            .channel_signer(id)
            .await
            .map_err(|_| CONFLICT)?
            .authorize_close(CloseAuthorization {
                fee: approval.local_fee.checked_add(remote_fee).ok_or(CONFLICT)?,
                local_fee_share: approval.local_fee,
                remote_fee_share: remote_fee,
            })
            .await
            .map_err(|_| CONFLICT)?;
        let ProcessOutcome::NeedConfirmation(pending) = session
            .handle_channel_status(id, wire.status, now)
            .await
            .map_err(|_| INVALID)?
        else {
            return Err(CONFLICT);
        };
        if pending.request_id != request.into() || !pending.prepared.review().warnings.is_empty() {
            return Err(CONFLICT);
        }
        let SubmitParams::Channel(reply) =
            session.confirm(pending, now).await.map_err(|_| CONFLICT)?
        else {
            return Err(CONFLICT);
        };
        if reply.request_id != request || reply.channel_id != wire.channel_id {
            return Err(CONFLICT);
        }
        let value = json!(reply);
        self.closing_signature = Some((digest, reply));
        Ok(value)
    }
}
