use super::*;
use crate::inventory;
use ckb_jsonrpc_types::OutPoint;
use ckb_types::{packed, prelude::*};
use fiber_json_types::{
    Channel, ChannelState, CloseFlags, GetChannelSigningStatusResult,
    GetWatchtowerSigningStatusResult, SigningCommitmentFlags,
};
use std::collections::HashSet;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Node {
    all: String,
    pending: String,
    signing: Option<String>,
    tower: Option<String>,
    online: Option<bool>,
    protection: Option<Protection>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Protection {
    binding: Binding,
    operation: String,
    protected_until: u64,
}

impl Node {
    fn idle(&self, id: Hash256) -> bool {
        let expected = json!({"channel_id":id,"status":{"type":"NoSignatureRequired"}});
        self.signing
            .as_deref()
            .and_then(|s| decode_rpc::<GetChannelSigningStatusResult>(s).ok())
            .is_some_and(|r| json!(r) == expected)
            && self
                .tower
                .as_deref()
                .and_then(|s| decode_rpc::<GetWatchtowerSigningStatusResult>(s).ok())
                .is_some_and(|r| json!(r) == expected)
    }

    fn protected(&self, journal: &Journal, now: u64) -> bool {
        self.protection.as_ref().is_some_and(|p| {
            Some(p.binding) == journal.point.binding
                && p.operation == journal.point.operation
                && p.protected_until > now
                && p.protected_until <= MAX_REVISION
        })
    }

    fn row(&self, journal: &Journal, state: &State) -> Result<Channel> {
        let id = hex::encode(journal.binding()?.channel_id.0);
        let (mut all, mut pending) = inventory::current(state, &self.all, &self.pending)?;
        let row = all.remove(&id).ok_or(PENDING)?;
        if !inventory::matches_binding(state, journal.bound(state)?, &row)
            || row.state.is_pending() != pending.contains_key(&id)
            || pending
                .remove(&id)
                .is_some_and(|other| json!(other) != json!(row))
            || !pending.is_empty()
            || !all.is_empty()
        {
            return Err(CONFLICT);
        }
        Ok(row)
    }

    fn aborted(&self, journal: &Journal, state: &State) -> Result<bool> {
        let id = hex::encode(journal.binding()?.channel_id.0);
        let (all, pending) = inventory::current(state, &self.all, &self.pending)?;
        let Some(row) = pending.get(&id) else {
            return Ok(false);
        };
        if row.state != ChannelState::Closed(CloseFlags(CloseFlags::FUNDING_ABORTED))
            || row.shutdown_transaction_hash.is_some()
            || !clear(row)
        {
            return Ok(false);
        }
        if all.contains_key(&id) {
            return self.row(journal, state).map(|_| true);
        }
        // After actor cleanup RC2 emits a pending-only tombstone without an
        // outpoint or asset. It can corroborate an independent spend, never prove one.
        Ok(pending.len() == 1 && all.is_empty() && journal.tombstone(state, row))
    }
}

impl Journal {
    fn tombstone(&self, state: &State, row: &Channel) -> bool {
        row.pubkey.0 == state.provider.0
            && !row.is_public
            && !row.is_acceptor
            && !row.is_one_way
            && row.channel_features.0 == 1
            && row.channel_outpoint.is_none()
            && row.funding_udt_type_script.is_none()
            && !row.enabled
            && row.local_balance.to_string() == self.terms.amount
            && row.latest_commitment_transaction_hash.is_none()
            && row.remote_balance == 0
    }

    pub(crate) fn check_finished(
        &self,
        state: &State,
        all: Option<Channel>,
        pending: Option<Channel>,
    ) -> Result<()> {
        if let Some(row) = all.as_ref() {
            if !inventory::matches_binding(state, self.bound(state)?, row) || !clear(row) {
                return Err(CONFLICT);
            }
            if self.point.stage == Closed {
                let ChannelState::Closed(flags) = row.state else {
                    return Err(CONFLICT);
                };
                if !matches!(
                    flags.0,
                    CloseFlags::COOPERATIVE
                        | CloseFlags::UNCOOPERATIVE_LOCAL
                        | CloseFlags::UNCOOPERATIVE_REMOTE
                ) || row.shutdown_transaction_hash != self.spend.map(|h| h.0.into())
                    || pending.is_some()
                {
                    return Err(CONFLICT);
                }
                return Ok(());
            }
        }
        if let Some(row) = pending {
            if self.point.stage == Closed
                || !clear(&row)
                || row.shutdown_transaction_hash.is_some()
                || row.state != ChannelState::Closed(CloseFlags(CloseFlags::FUNDING_ABORTED))
                || match all {
                    Some(other) => json!(row) != json!(other),
                    None => !self.tombstone(state, &row),
                }
            {
                return Err(CONFLICT);
            }
        } else if all.is_some() {
            return Err(CONFLICT);
        }
        Ok(())
    }
}

fn clear(row: &Channel) -> bool {
    row.pending_tlcs.is_empty() && row.offered_tlc_balance == 0 && row.received_tlc_balance == 0
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Chain {
    genesis: String,
    observation: Observation,
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
enum Observation {
    Absent {
        inputs: Vec<Input>,
    },
    Conflict {
        spender: Mined,
    },
    Pending {
        transaction: FundingTx,
    },
    Confirmed {
        funding: Mined,
        live: Option<Box<Input>>,
        spend: Option<Box<Mined>>,
        settlements: Vec<Mined>,
    },
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Mined {
    hash: Hash256,
    transaction: FundingTx,
    block_hash: Hash256,
    confirmations: u64,
}

impl Mined {
    fn check(&self) -> Result<()> {
        if self.hash != funding::hash(&self.transaction)
            || self.block_hash.0 == [0; 32]
            || self.confirmations == 0
            || self.transaction.outputs.len() != self.transaction.outputs_data.len()
        {
            return Err(INVALID);
        }
        Ok(())
    }

    fn anchor(&self) -> Value {
        json!({"hash":self.hash,"block_hash":self.block_hash,"confirmations":self.confirmations})
    }

    fn consumes(&self, point: &OutPoint) -> bool {
        self.transaction
            .inputs
            .iter()
            .any(|i| i.previous_output == *point)
    }
}

fn point(hash: Hash256, index: usize) -> Result<OutPoint> {
    Ok(OutPoint {
        tx_hash: hash.0.into(),
        index: u32::try_from(index).map_err(|_| INVALID)?.into(),
    })
}

impl Journal {
    async fn exit(&self, session: &HostedSession<Transaction>) -> Result<Hash256> {
        self.commitment(session, false).await
    }

    async fn commitment(
        &self,
        session: &HostedSession<Transaction>,
        remote: bool,
    ) -> Result<Hash256> {
        let signer = session
            .channel_signer(self.binding()?.channel_id.into())
            .await
            .map_err(|_| CONFLICT)?;
        if !signer
            .has_verified_opening_exit()
            .await
            .map_err(|_| CONFLICT)?
        {
            return Err(PENDING);
        }
        signer
            .recovery_records()
            .await
            .map_err(|_| CONFLICT)?
            .into_iter()
            .find(|r| {
                r.reference.for_remote == remote
                    && r.reference.version == 1
                    && (remote || r.complete_signature.is_some())
            })
            .map(|r| Hash256(r.reference.tx_hash.into()))
            .ok_or(PENDING)
    }

    pub(super) async fn check_exit(
        &self,
        state: &State,
        session: &HostedSession<Transaction>,
        node: &Node,
    ) -> Result<()> {
        let row = node.row(self, state)?;
        let ctx = self
            .proposal
            .as_ref()
            .and_then(|p| p.opening_context.as_ref())
            .ok_or(CONFLICT)?;
        if !self.bound(state)?.both_signed()
            || !node.idle(row.channel_id)
            || row.state
                != ChannelState::SigningCommitment(SigningCommitmentFlags(
                    SigningCommitmentFlags::COMMITMENT_SIGNED_SENT,
                ))
            || row.latest_commitment_transaction_hash != Some(self.exit(session).await?.0.into())
            || row.local_balance != ctx.local_amount
            || row.remote_balance != ctx.remote_amount
            || !clear(&row)
            || row.shutdown_transaction_hash.is_some()
            || row.failure_detail.is_some()
        {
            return Err(PENDING);
        }
        Ok(())
    }

    fn original(&self, tx: &FundingTx) -> Result<()> {
        let signed = self.signed.as_ref().ok_or(CONFLICT)?;
        let seen: packed::Transaction = tx.clone().into();
        let approved: packed::Transaction = signed.clone().into();
        // The peer can complete its own witness after submission.
        if seen.raw().as_slice() != approved.raw().as_slice()
            || tx.witnesses.first() != signed.witnesses.first()
        {
            return Err(CONFLICT);
        }
        Ok(())
    }

    pub(super) async fn reconcile(
        &mut self,
        state: &State,
        session: &HostedSession<Transaction>,
        chain: Chain,
        node: Option<&Node>,
        dispatch: bool,
        now: u64,
    ) -> Result<Value> {
        if chain.genesis != PUDGE {
            return Err(INVALID);
        }
        let stage = self.point.stage;
        let binding = self.binding()?;
        let depth = self.policy.confirmations;
        if stage < FundingDispatchRecorded {
            // A pre-dispatch refusal must be definitive. Do not retire a signer
            // with a review, signature or wallet continuation already outstanding.
            if !matches!(chain.observation, Observation::Absent { ref inputs } if *inputs == self.inputs)
            {
                self.point.problem(Reason::ChainConflict)?;
            } else if let Some(node) = node {
                let row = node.row(self, state)?;
                if stage == ProposalVerified
                    && !self.bound(state)?.unresolved()
                    && node.idle(binding.channel_id)
                    && node.aborted(self, state)?
                {
                    self.evidence =
                        Some(json!({"rejection":"FUNDING_ABORTED","channel":row.channel_id}));
                    self.point
                        .advance(stage, Some(Problem::Failed(Failure::OpeningRejected)))?;
                } else if matches!(
                    row.state,
                    ChannelState::Closed(_) | ChannelState::ShuttingDown(_)
                ) {
                    self.point.problem(Reason::UnknownOutcome)?;
                }
            } else {
                self.point.problem(Reason::UnknownOutcome)?;
            }
            return Ok(Value::Null);
        }
        let conflict = Some(Problem::Recoverable(Reason::ChainConflict));
        let unavailable = Some(Problem::Recoverable(Reason::UnknownOutcome));
        match chain.observation {
            Observation::Absent { inputs } => {
                if stage != FundingDispatchRecorded || inputs != self.inputs {
                    self.point.problem(Reason::ChainConflict)?;
                } else if dispatch {
                    let node = node.ok_or(PENDING)?;
                    self.check_exit(state, session, node).await?;
                    if !node.protected(self, now) {
                        return Err("Protection unavailable");
                    }
                    return Ok(
                        json!({"channel_id":binding.channel_id,"signed_funding_tx":self.signed}),
                    );
                } else {
                    self.point.problem(Reason::UnknownOutcome)?;
                }
            }
            Observation::Conflict { spender } => {
                spender.check()?;
                let input = self
                    .inputs
                    .iter()
                    .find(|cell| spender.consumes(&cell.out_point))
                    .ok_or(INVALID)?;
                if spender.hash == binding.funding_tx_hash {
                    return Err(CONFLICT);
                }
                if stage <= FundingSubmitted
                    && spender.confirmations >= depth
                    && node.is_some_and(|n| n.aborted(self, state) == Ok(true))
                {
                    self.evidence =
                        Some(json!({"conflict":spender.anchor(),"input":input.out_point}));
                    self.point
                        .advance(stage, Some(Problem::Failed(Failure::FundingAborted)))?;
                } else {
                    self.point.problem(Reason::ChainConflict)?;
                }
            }
            Observation::Pending { transaction } => {
                self.original(&transaction)?;
                if stage > FundingSubmitted {
                    self.point.problem(Reason::ChainConflict)?;
                } else {
                    if stage < FundingSubmitted {
                        self.evidence = Some(json!({"observed":binding.funding_tx_hash}));
                    }
                    self.point.advance(FundingSubmitted, None)?;
                }
            }
            Observation::Confirmed {
                funding,
                live,
                spend,
                settlements,
            } => {
                funding.check()?;
                self.original(&funding.transaction)?;
                if funding.confirmations < depth {
                    if stage > FundingSubmitted {
                        self.point.problem(Reason::ChainConflict)?;
                    } else {
                        if stage < FundingSubmitted {
                            self.evidence = Some(funding.anchor());
                        }
                        self.point.advance(FundingSubmitted, None)?;
                    }
                    return Ok(Value::Null);
                }
                let outpoint = point(binding.funding_tx_hash, 0)?;
                let row = node.map(|n| n.row(self, state)).transpose();
                if let Some(spend) = spend {
                    spend.check()?;
                    if live.is_some()
                        || !spend.consumes(&outpoint)
                        || self.spend.is_some_and(|saved| saved != spend.hash)
                    {
                        return Err(CONFLICT);
                    }
                    let settled = match row {
                        Ok(Some(ref row)) if spend.confirmations <= funding.confirmations => {
                            self.settled(session, row, &spend, &settlements).await
                        }
                        Err(e) => Err(e),
                        _ => Ok(false),
                    };
                    let paid = settled == Ok(true);
                    if self.spend.is_none() || paid {
                        self.evidence = Some(
                            json!({"funding":funding.anchor(),"spend":spend.anchor(),
                            "settlements":settlements.iter().map(Mined::anchor).collect::<Vec<_>>() }),
                        );
                    }
                    self.spend = Some(spend.hash);
                    self.point.advance(
                        if paid { Closed } else { Closing },
                        if paid {
                            None
                        } else if matches!(settled, Err(CONFLICT | INVALID)) {
                            conflict
                        } else {
                            unavailable
                        },
                    )?;
                } else {
                    let live = live.ok_or(PENDING)?;
                    if !settlements.is_empty()
                        || live.out_point != outpoint
                        || self.spend.is_some()
                        || funding.transaction.outputs.first() != Some(&live.output)
                        || funding.transaction.outputs_data.first() != Some(&live.data)
                    {
                        return Err(CONFLICT);
                    }
                    if stage < ChannelPending {
                        self.evidence = Some(funding.anchor());
                    }
                    if stage == Closing {
                        return Ok(Value::Null);
                    }
                    let pending = stage.max(ChannelPending);
                    let ctx = self
                        .proposal
                        .as_ref()
                        .and_then(|p| p.opening_context.as_ref())
                        .ok_or(CONFLICT)?;
                    let (next, problem) = match (node, row) {
                        (_, Err(CONFLICT | INVALID)) => (pending, conflict),
                        (Some(n), Ok(Some(r)))
                            if r.state == ChannelState::ChannelReady
                                && r.enabled
                                && n.online == Some(true)
                                && r.failure_detail.is_none()
                                && r.shutdown_transaction_hash.is_none()
                                && n.idle(binding.channel_id)
                                && clear(&r)
                                && self.bound(state)?.both_signed() =>
                        {
                            let exit = self.exit(session).await;
                            if exit.is_ok_and(|hash| {
                                r.latest_commitment_transaction_hash != Some(hash.0.into())
                            }) || r.local_balance != ctx.local_amount
                                || r.remote_balance != ctx.remote_amount
                            {
                                (pending, conflict)
                            } else if !n.protected(self, now) || exit.is_err() {
                                (
                                    pending,
                                    Some(Problem::Recoverable(Reason::ProtectionUnavailable)),
                                )
                            } else {
                                (ChannelReady, None)
                            }
                        }
                        (Some(_), Ok(Some(r)))
                            if matches!(
                                r.state,
                                ChannelState::ShuttingDown(_) | ChannelState::Closed(_)
                            ) =>
                        {
                            (pending, conflict)
                        }
                        _ => (pending, unavailable),
                    };
                    self.point.advance(next, problem)?;
                }
            }
        }
        Ok(Value::Null)
    }

    async fn settled(
        &self,
        session: &HostedSession<Transaction>,
        row: &Channel,
        spend: &Mined,
        settlements: &[Mined],
    ) -> Result<bool> {
        let ChannelState::Closed(flags) = row.state else {
            return Ok(false);
        };
        if !matches!(
            flags.0,
            CloseFlags::COOPERATIVE
                | CloseFlags::UNCOOPERATIVE_LOCAL
                | CloseFlags::UNCOOPERATIVE_REMOTE
        ) || row.shutdown_transaction_hash != Some(spend.hash.0.into())
            || !clear(row)
            || row.failure_detail.is_some()
        {
            return Ok(false);
        }
        let ctx = self
            .proposal
            .as_ref()
            .and_then(|p| p.opening_context.as_ref())
            .ok_or(CONFLICT)?;
        if row.local_balance != ctx.local_amount || row.remote_balance != ctx.remote_amount {
            return Err(CONFLICT);
        }
        if flags.0 == CloseFlags::COOPERATIVE {
            if !settlements.is_empty() || spend.transaction.inputs.len() != 1 {
                return Err(CONFLICT);
            }
        } else {
            let remote = flags.0 == CloseFlags::UNCOOPERATIVE_REMOTE;
            if spend.hash != self.commitment(session, remote).await? {
                return Err(CONFLICT);
            }
        }
        let mut pending = HashSet::new();
        let mut seen = HashSet::new();
        let mut paid = 0u128;
        let mut capacity = 0u64;
        for (index, tx) in std::iter::once(spend).chain(settlements).enumerate() {
            tx.check()?;
            if tx.confirmations < self.policy.confirmations {
                return Ok(false);
            }
            // Each residual commitment is a distinct obligation. A repeated
            // transaction or unrelated wallet output cannot satisfy it twice.
            if !seen.insert(tx.hash)
                || tx.confirmations > spend.confirmations
                || (index != 0
                    && !tx
                        .transaction
                        .inputs
                        .first()
                        .is_some_and(|i| pending.remove(&i.previous_output)))
            {
                return Err(INVALID);
            }
            for (i, (output, data)) in tx
                .transaction
                .outputs
                .iter()
                .zip(&tx.transaction.outputs_data)
                .enumerate()
            {
                if output.lock == self.policy.shutdown {
                    paid = paid
                        .checked_add(funding::amount(output, data)?)
                        .ok_or(INVALID)?;
                    if output.type_.is_some() || tx.transaction.inputs.len() == 1 {
                        capacity = capacity
                            .checked_add(output.capacity.value())
                            .ok_or(INVALID)?;
                    }
                } else if output.lock.code_hash == self.policy.commitment_lock.code_hash
                    && output.lock.hash_type == self.policy.commitment_lock.hash_type
                {
                    pending.insert(point(tx.hash, i)?);
                }
            }
        }
        Ok(pending.is_empty()
            && paid == ctx.local_amount
            && capacity
                >= ctx
                    .local_reserved_ckb_amount
                    .saturating_sub(self.policy.max_close_fee))
    }

    pub(super) async fn close(
        &mut self,
        state: &State,
        session: &HostedSession<Transaction>,
        force: bool,
        fee_rate: u64,
        node: Node,
        now: u64,
    ) -> Result<Value> {
        let row = node.row(self, state)?;
        let retry = self.point.stage == Closing && self.close.is_some() && !self.close_ack;
        let ctx = self
            .proposal
            .as_ref()
            .and_then(|p| p.opening_context.as_ref())
            .ok_or(CONFLICT)?;
        if !(self.point.stage == ChannelReady
            || (force && self.point.stage == ChannelPending)
            || retry)
            || self.spend.is_some()
            || row.shutdown_transaction_hash.is_some()
            || row.failure_detail.is_some()
            || !clear(&row)
            || self.point.problem == Some(Problem::Recoverable(Reason::ChainConflict))
            || row.latest_commitment_transaction_hash != Some(self.exit(session).await?.0.into())
            || row.local_balance != ctx.local_amount
            || row.remote_balance != ctx.remote_amount
            || (!force
                && (fee_rate == 0
                    || fee_rate > self.policy.max_close_fee_rate
                    || row.state != ChannelState::ChannelReady
                    || !row.enabled
                    || node.online != Some(true)
                    || !node.idle(row.channel_id)
                    || !node.protected(self, now)))
            || (force
                && (fee_rate != 0
                    || !matches!(
                        row.state,
                        ChannelState::ChannelReady
                            | ChannelState::AwaitingChannelReady(_)
                            | ChannelState::AwaitingTxSignatures(_)
                    )))
        {
            return Err(CONFLICT);
        }
        let mut params = json!({"channel_id":self.binding()?.channel_id, "force":force});
        if !force {
            params["close_script"] = json!(self.policy.shutdown);
            params["fee_rate"] = json!(format!("0x{fee_rate:x}"));
        }
        if self.close.as_ref().is_some_and(|saved| *saved != params) {
            return Err(CONFLICT);
        }
        self.close = Some(params.clone());
        self.point.advance(Closing, None)?;
        Ok(params)
    }
}
