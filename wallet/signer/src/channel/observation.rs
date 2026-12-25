use super::*;
use crate::inventory;
use ckb_jsonrpc_types::OutPoint;
use ckb_types::{packed, prelude::*};
use fiber_json_types::{
    Channel, ChannelState, CloseFlags, GetChannelSigningStatusResult,
    GetWatchtowerSigningStatusResult, SigningCommitmentFlags,
};
use std::collections::{HashMap, HashSet};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Node {
    all: String,
    pending: String,
    unsubmitted: Option<Unsubmitted>,
    stopped: Option<Stopped>,
    signing: Option<String>,
    tower: Option<String>,
    online: Option<bool>,
    protection: Option<Protection>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Unsubmitted {
    operation: String,
    channel_id: Hash256,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Stopped {
    operation: String,
    binding: Binding,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Protection {
    binding: Binding,
    operation: String,
    protected_until: u64,
}

enum AbortCheck {
    BeforeFunding,
    AfterDispatch(Hash256),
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

    fn bound_row(&self, journal: &Journal, state: &State) -> Result<Channel> {
        let id = hex::encode(journal.binding()?.channel_id.0);
        let (mut all, mut pending) = inventory::current(state, &self.all, &self.pending)?;
        let mut row = all.remove(&id).ok_or(PENDING)?;
        if self.stopped.is_some()
            || self.unsubmitted.is_some()
            || !inventory::matches_binding(state, journal.bound(state)?, &row)
            || row.state.is_pending() != pending.contains_key(&id)
            || pending
                .remove(&id)
                .is_some_and(|other| json!(other) != json!(row))
            || !pending.is_empty()
            || !all.is_empty()
        {
            return Err(CONFLICT);
        }
        journal.retire_refunds(&mut row);
        Ok(row)
    }

    fn row(&self, journal: &Journal, state: &State) -> Result<Channel> {
        let row = self.bound_row(journal, state)?;
        if !journal.matches_actor(state, &row)? {
            return Err(CONFLICT);
        }
        Ok(row)
    }

    pub(super) fn payment_status(
        &self,
        journal: &Journal,
        state: &State,
        now: u64,
    ) -> Result<(Channel, GetChannelSigningStatusResult)> {
        let row = self.bound_row(journal, state)?;
        let status: GetChannelSigningStatusResult =
            decode_rpc(self.signing.as_deref().ok_or(PENDING)?)?;
        let tower: GetWatchtowerSigningStatusResult =
            decode_rpc(self.tower.as_deref().ok_or(PENDING)?)?;
        if row.state != ChannelState::ChannelReady
            || !row.enabled
            || self.online != Some(true)
            || row.failure_detail.is_some()
            || row.shutdown_transaction_hash.is_some()
            || status.channel_id != row.channel_id
            || tower.channel_id != row.channel_id
        {
            return Err(PENDING);
        }
        if !matches!(
            tower.status,
            fiber_json_types::WatchtowerSigningStatus::NoSignatureRequired
        ) || !self.protected(journal, now)
        {
            return Err("Protection unavailable");
        }
        Ok((row, status))
    }

    fn aborted(&self, journal: &Journal, state: &State, check: AbortCheck) -> Result<bool> {
        let channel_id = journal.binding()?.channel_id;
        let id = hex::encode(channel_id.0);
        let (all, pending) = inventory::current(state, &self.all, &self.pending)?;
        if let Some(record) = &self.unsubmitted {
            if !matches!(check, AbortCheck::BeforeFunding)
                || record.operation != journal.point.operation
                || record.channel_id != channel_id
                || all.contains_key(&id)
            {
                return Err(CONFLICT);
            }
        }
        if let Some(stopped) = &self.stopped {
            if self.unsubmitted.is_some()
                || self.signing.is_some()
                || self.tower.is_some()
                || self.online.is_some()
                || self.protection.is_some()
                || stopped.operation != journal.point.operation
                || stopped.binding != journal.binding()?
                || !journal.bound(state)?.local_signed()
                || all.contains_key(&id)
            {
                return Err(CONFLICT);
            }
        } else if matches!(check, AbortCheck::BeforeFunding) {
            let bound = journal.bound(state)?;
            // The first local response can be durable before it reaches the
            // gateway. Require its watch-only ledger and a removed actor.
            if journal.point.stage != ProposalVerified
                || bound.remote_started()
                || (bound.unresolved() && self.unsubmitted.is_none())
            {
                return Ok(false);
            }
        }
        let Some(row) = pending.get(&id) else {
            return Ok(false);
        };
        if row.state != ChannelState::Closed(CloseFlags(CloseFlags::FUNDING_ABORTED))
            || row.shutdown_transaction_hash.is_some()
            || row
                .latest_commitment_transaction_hash
                .as_ref()
                .is_some_and(|h| !matches!(check, AbortCheck::AfterDispatch(exit) if exit.0 == h.0))
            || !clear(row)
        {
            return Ok(false);
        }
        if all.contains_key(&id) {
            let actor = self.row(journal, state)?;
            return Ok(matches!(check, AbortCheck::AfterDispatch(_)) || self.idle(actor.channel_id));
        }
        // RC2 deletes the failed actor, so there is no signing status to query.
        // Never mix evidence from a live actor with a pending-only record.
        if matches!(check, AbortCheck::BeforeFunding)
            && (self.signing.is_some()
                || self.tower.is_some()
                || self.online.is_some()
                || self.protection.is_some())
        {
            return Ok(false);
        }
        Ok(pending.len() == 1 && all.is_empty() && journal.tombstone(state, row))
    }
}

impl Journal {
    // Start from the opening and include only fully reconciled signed updates.
    pub(super) fn matches_actor(&self, state: &State, row: &Channel) -> Result<bool> {
        let (local, remote) = self.balances()?;
        Ok(inventory::matches_binding(state, self.bound(state)?, row)
            && row.local_balance == local
            && row.remote_balance == remote)
    }

    fn tombstone(&self, state: &State, row: &Channel) -> bool {
        row.pubkey.0 == state.provider.0
            && !row.is_public
            && !row.is_acceptor
            && !row.is_one_way
            && row.channel_features.0 == 1
            && row.channel_outpoint.is_none()
            && row.funding_udt_type_script.is_none()
            && !row.enabled
            && row.tlc_expiry_delta == 0
            && row.tlc_fee_proportional_millionths == 0
            && row.local_balance.to_string() == self.terms.amount
            && row.latest_commitment_transaction_hash.is_none()
            && row.remote_balance == 0
    }

    pub(crate) fn check_finished(
        &self,
        state: &State,
        mut all: Option<Channel>,
        pending: Option<Channel>,
    ) -> Result<()> {
        if let Some(row) = &mut all {
            self.retire_refunds(row);
        }
        if let Some(row) = all.as_ref() {
            if self.point.stage == Closed {
                let ChannelState::Closed(flags) = row.state else {
                    return Err(CONFLICT);
                };
                let confirmed = self
                    .evidence
                    .as_ref()
                    .is_some_and(|e| e.get("wallet_rusd").is_some());
                let valid = if flags.0 == CloseFlags::COOPERATIVE {
                    clear(row) && self.matches_actor(state, row)?
                } else {
                    force_flags(flags)
                        && (confirmed || flags.0 & CloseFlags::WAITING_ONCHAIN_SETTLEMENT == 0)
                        && inventory::matches_binding(state, self.bound(state)?, row)
                        && self.closed_balances(row)?
                };
                if !valid
                    || row.shutdown_transaction_hash != self.spend.map(|h| h.0.into())
                    || pending.is_some()
                    || row.failure_detail.is_some()
                {
                    return Err(CONFLICT);
                }
                return Ok(());
            }
            if !self.matches_actor(state, row)? || !clear(row) {
                return Err(CONFLICT);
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

fn force_flags(flags: CloseFlags) -> bool {
    matches!(
        flags.0 & !CloseFlags::WAITING_ONCHAIN_SETTLEMENT,
        CloseFlags::UNCOOPERATIVE_LOCAL | CloseFlags::UNCOOPERATIVE_REMOTE
    )
}

pub(super) fn clear(row: &Channel) -> bool {
    row.pending_tlcs.is_empty() && row.offered_tlc_balance == 0 && row.received_tlc_balance == 0
}

fn live_exit(row: &Channel, exit: Hash256) -> bool {
    clear(row)
        && row.shutdown_transaction_hash.is_none()
        && row.failure_detail.is_none()
        && row.latest_commitment_transaction_hash == Some(exit.0.into())
        && matches!(
            row.state,
            ChannelState::ChannelReady
                | ChannelState::AwaitingChannelReady(_)
                | ChannelState::AwaitingTxSignatures(_)
        )
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Chain {
    genesis: String,
    observation: Observation,
}

impl Chain {
    pub(super) fn payment_cell(&self, journal: &Journal) -> Result<&Input> {
        let Observation::Confirmed {
            funding,
            live: Some(live),
            spend: None,
            settlements,
            sponsors,
        } = &self.observation
        else {
            return Err("Funding inputs changed");
        };
        let hash = journal.binding()?.funding_tx_hash;
        funding.check()?;
        journal.original(&funding.transaction)?;
        if self.genesis != PUDGE
            || !settlements.is_empty()
            || !sponsors.is_empty()
            || funding.hash != hash
            || funding.confirmations < journal.policy.confirmations
            || live.out_point != point(hash, 0)?
            || funding.transaction.outputs.first() != Some(&live.output)
            || funding.transaction.outputs_data.first() != Some(&live.data)
        {
            return Err("Funding inputs changed");
        }
        Ok(live)
    }

    pub(super) fn inputs_live(&self, saved: &[Input]) -> bool {
        self.genesis == PUDGE
            && matches!(&self.observation, Observation::Absent { inputs } if inputs == saved)
    }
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
        #[serde(default)]
        sponsors: Vec<Mined>,
    },
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Mined {
    pub(super) hash: Hash256,
    pub(super) transaction: FundingTx,
    block_hash: Hash256,
    pub(super) confirmations: u64,
}

impl Mined {
    pub(super) fn check(&self) -> Result<()> {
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
    fn conflicting_input(&self, spender: &Mined) -> Result<&OutPoint> {
        spender.check()?;
        if spender.hash == self.binding()?.funding_tx_hash {
            return Err(CONFLICT);
        }
        self.inputs
            .iter()
            .map(|cell| &cell.out_point)
            .find(|point| spender.consumes(point))
            .ok_or(INVALID)
    }

    pub(super) async fn exit(&self, session: &HostedSession<Transaction>) -> Result<Hash256> {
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
            .rev()
            .find(|r| {
                r.reference.for_remote == remote && (remote || r.complete_signature.is_some())
            })
            .map(|r| Hash256(r.reference.tx_hash.into()))
            .ok_or(PENDING)
    }

    pub(super) async fn published(
        &self,
        session: &HostedSession<Transaction>,
        spend: &Mined,
    ) -> Result<fiber_lsp_sdk::RecoveryRecord> {
        let (record, penalty) = self.identify_spend(session, spend).await?;
        if penalty {
            return Err(CONFLICT);
        }
        Ok(record)
    }

    async fn identify_spend(
        &self,
        session: &HostedSession<Transaction>,
        spend: &Mined,
    ) -> Result<(fiber_lsp_sdk::RecoveryRecord, bool)> {
        spend.check()?;
        let signer = session
            .channel_signer(self.binding()?.channel_id.into())
            .await
            .map_err(|_| CONFLICT)?;
        // RC2 resolves cell dependencies again at broadcast. Check the actual
        // mined hash above, then compare the signed message as FundingLock does.
        let message = fiber_types::compute_tx_message(&spend.transaction.clone().into());
        let record = signer
            .recovery_records()
            .await
            .map_err(|_| CONFLICT)?
            .into_iter()
            .rev()
            .find(|r| fiber_types::compute_tx_message(&r.transaction) == message)
            .ok_or(CONFLICT)?;
        if !record.reference.for_remote && record.complete_signature.is_none() {
            return Err(CONFLICT);
        }
        // A newer signed state does not revoke its predecessor. The durable
        // revocation receipt determines whether a peer spend is a breach.
        let revoked = signer.revocation_records().await.map_err(|_| CONFLICT)?;
        let penalty = revoked
            .iter()
            .find(|r| r.context.revoked == record.reference);
        if penalty.is_some_and(|r| !record.reference.for_remote || r.signature.is_none()) {
            return Err(CONFLICT);
        }
        Ok((record, penalty.is_some()))
    }

    pub(super) async fn check_exit(
        &self,
        state: &State,
        session: &HostedSession<Transaction>,
        node: &Node,
    ) -> Result<()> {
        let row = node.row(self, state)?;
        if !self.bound(state)?.both_signed()
            || !node.idle(row.channel_id)
            || row.state
                != ChannelState::SigningCommitment(SigningCommitmentFlags(
                    SigningCommitmentFlags::COMMITMENT_SIGNED_SENT,
                ))
            || row.latest_commitment_transaction_hash != Some(self.exit(session).await?.0.into())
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
        // The peer can complete its lock group after submission. A CKB raw
        // transaction hash alone cannot authenticate any of the witnesses.
        let peer = self
            .inputs
            .iter()
            .position(|cell| cell.output.lock == self.policy.peer);
        if seen.raw().as_slice() != approved.raw().as_slice()
            || tx.witnesses.len() < signed.witnesses.len()
            || tx.witnesses.len() > self.inputs.len()
            || tx.witnesses.iter().enumerate().any(|(i, witness)| {
                Some(i) != peer
                    && signed
                        .witnesses
                        .get(i)
                        .map_or(!witness.is_empty(), |w| witness != w)
            })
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
        let live = chain.inputs_live(&self.inputs);
        if stage < FundingDispatchRecorded || (self.funding_held && live) {
            if let Some(node) = node {
                let conflict = match &chain.observation {
                    Observation::Conflict { spender } if spender.confirmations >= depth => {
                        Some((spender, self.conflicting_input(spender)?))
                    }
                    _ => None,
                };
                if (live || conflict.is_some())
                    && node.aborted(self, state, AbortCheck::BeforeFunding)?
                {
                    let mut evidence =
                        json!({"rejection":"FUNDING_ABORTED","channel":binding.channel_id});
                    if let Some((spender, input)) = conflict {
                        evidence["input"] = json!(input);
                        evidence["conflict"] = spender.anchor();
                    }
                    if let Some(record) = &node.unsubmitted {
                        evidence["watch_only"] = json!(record.operation);
                    }
                    if let Some(stopped) = &node.stopped {
                        evidence["stopped"] = json!(stopped);
                    }
                    // An unused wallet return must never revive a stopped proposal.
                    self.continuation = None;
                    self.evidence = Some(evidence);
                    let failure = if self.funding_held {
                        Failure::FundingAborted
                    } else {
                        Failure::OpeningRejected
                    };
                    self.point.advance(stage, Some(Problem::Failed(failure)))?;
                    return Ok(Value::Null);
                }
            }
        }
        if stage < FundingDispatchRecorded {
            if !live {
                self.point.problem(Reason::ChainConflict)?;
            } else if let Some(node) = node {
                let row = node.row(self, state)?;
                if matches!(
                    row.state,
                    ChannelState::Closed(_) | ChannelState::ShuttingDown(_)
                ) {
                    self.point.problem(Reason::UnknownOutcome)?;
                } else if self.point.problem == Some(Problem::Recoverable(Reason::ChainConflict))
                    && matches!(
                        row.state,
                        ChannelState::NegotiatingFunding(_) | ChannelState::SigningCommitment(_)
                    )
                    && clear(&row)
                    && row.failure_detail.is_none()
                    && row.shutdown_transaction_hash.is_none()
                {
                    self.point.advance(stage, None)?;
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
                    // The vault commits this transition before returning the bytes.
                    if self.funding_held {
                        self.funding_held = false;
                        self.point.bump()?;
                    }
                    return Ok(
                        json!({"channel_id":binding.channel_id,"signed_funding_tx":self.signed}),
                    );
                } else {
                    self.point.problem(Reason::UnknownOutcome)?;
                    // An absent transaction alone does not mean the peer is
                    // still waiting for these bytes. Never expose them on a poll.
                    if let Some(node) = node {
                        if self.check_exit(state, session, node).await.is_ok() {
                            if node.protected(self, now) {
                                return Ok(json!({"can_submit": true}));
                            }
                            self.point.problem(Reason::ProtectionUnavailable)?;
                        }
                    }
                }
            }
            Observation::Conflict { spender } => {
                let input = self.conflicting_input(&spender)?;
                let exit = self.exit(session).await?;
                if stage <= FundingSubmitted
                    && spender.confirmations >= depth
                    && node.is_some_and(|n| {
                        n.aborted(self, state, AbortCheck::AfterDispatch(exit)) == Ok(true)
                    })
                {
                    self.evidence = Some(json!({"conflict":spender.anchor(),"input":input}));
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
                sponsors,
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
                let row = node
                    .map(|n| {
                        if spend.is_some() {
                            n.bound_row(self, state)
                        } else {
                            n.row(self, state)
                        }
                    })
                    .transpose();
                if let Some(spend) = spend {
                    spend.check()?;
                    if live.is_some()
                        || !spend.consumes(&outpoint)
                        || self.spend.is_some_and(|saved| saved != spend.hash)
                    {
                        self.point.problem(Reason::ChainConflict)?;
                        return Ok(Value::Null);
                    }
                    // A shallow spend can disappear. Keep the last evidenced
                    // stage and freeze exposure without pinning its hash yet.
                    if spend.confirmations < depth || spend.confirmations > funding.confirmations {
                        if stage < FundingSubmitted {
                            self.evidence = Some(funding.anchor());
                        }
                        self.point.advance(stage.max(FundingSubmitted), conflict)?;
                        return Ok(Value::Null);
                    }
                    let settled = match row {
                        Ok(Some(ref row)) => {
                            self.settled(session, row, &spend, &settlements, &sponsors)
                                .await
                        }
                        Err(e) => Err(e),
                        _ => Ok(None),
                    };
                    let paid = matches!(settled, Ok(Some(_)));
                    if self.spend.is_none() || paid {
                        self.evidence =
                            Some(json!({"funding":funding.anchor(),"spend":spend.anchor(),
                            "settlements":settlements.iter().map(Mined::anchor).collect::<Vec<_>>(),
                            "sponsors":sponsors.iter().map(Mined::anchor).collect::<Vec<_>>() }));
                    }
                    if let Ok(Some(amount)) = settled {
                        self.evidence.as_mut().ok_or(CONFLICT)?["wallet_rusd"] =
                            json!(amount.to_string());
                    }
                    let first_spend = self.spend.replace(spend.hash).is_none();
                    let revision = self.point.revision;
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
                    if first_spend && revision == self.point.revision {
                        self.point.bump()?;
                    }
                } else {
                    let live = live.ok_or(PENDING)?;
                    if !settlements.is_empty()
                        || !sponsors.is_empty()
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
                        // A shallow spend may have disappeared. Unblock only
                        // the saved close, after rechecking the live exit.
                        if self.point.problem == conflict && !self.close_ack {
                            let exit = self.exit(session).await?;
                            if matches!(row, Ok(Some(ref r)) if live_exit(r, exit)) {
                                self.point.advance(Closing, unavailable)?;
                            }
                        }
                        return Ok(Value::Null);
                    }
                    let pending = stage.max(ChannelPending);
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
                            }) {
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
                            if stage == ChannelReady
                                && matches!(r.state,
                            ChannelState::ShuttingDown(flags) if flags.0 & fiber_json_types::ShuttingDownFlags::WAITING_COMMITMENT_CONFIRMATION == 0)
                                && clear(&r)
                                && r.shutdown_transaction_hash.is_none()
                                && r.failure_detail.is_none()
                                && !self.payment_pending()
                                && self.exit(session).await.is_ok_and(|h| {
                                    r.latest_commitment_transaction_hash == Some(h.0.into())
                                }) =>
                        {
                            (
                                ChannelReady,
                                Some(Problem::Recoverable(Reason::PeerClosing)),
                            )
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
        sponsors: &[Mined],
    ) -> Result<Option<u128>> {
        let ChannelState::Closed(flags) = row.state else {
            return Ok(None);
        };
        if row.shutdown_transaction_hash != Some(spend.hash.0.into())
            || row.failure_detail.is_some()
        {
            return Ok(None);
        }
        let ctx = self
            .proposal
            .as_ref()
            .and_then(|p| p.opening_context.as_ref())
            .ok_or(CONFLICT)?;
        if flags.0 == CloseFlags::COOPERATIVE {
            let tx = &spend.transaction;
            if (row.local_balance, row.remote_balance) != self.balances()?
                || !clear(row)
                || !settlements.is_empty()
                || !sponsors.is_empty()
                || tx.inputs.len() != 1
                || tx.inputs[0].since.value() != 0
                || tx.outputs.len() != 2
                || tx.version.value() != 0
                || !tx.header_deps.is_empty()
            {
                return Err(CONFLICT);
            }
            // RC2 orders the two UDT payouts by key. Locks alone need not be distinct.
            for (local, remote) in [(0, 1), (1, 0)] {
                let a = &tx.outputs[local];
                let b = &tx.outputs[remote];
                if a.lock != self.policy.shutdown
                    || b.lock != ctx.remote_shutdown_script
                    || a.type_.is_none()
                    || b.type_.is_none()
                    || funding::amount(a, &tx.outputs_data[local])? != row.local_balance
                    || funding::amount(b, &tx.outputs_data[remote])? != row.remote_balance
                {
                    continue;
                }
                let ours = ctx
                    .local_reserved_ckb_amount
                    .checked_sub(a.capacity.value());
                let theirs = ctx
                    .remote_reserved_ckb_amount
                    .checked_sub(b.capacity.value());
                if ours
                    .zip(theirs)
                    .and_then(|(x, y)| x.checked_add(y))
                    .is_some_and(|fee| fee <= self.policy.max_close_fee)
                {
                    return Ok(Some(row.local_balance));
                }
            }
            return Err(CONFLICT);
        }
        let remote = flags.0 & CloseFlags::UNCOOPERATIVE_REMOTE != 0;
        let (record, penalty) = self.identify_spend(session, spend).await?;
        if !force_flags(flags)
            || record.reference.for_remote != remote
            || !self.closed_balances(row)?
        {
            return Err(CONFLICT);
        }
        let mut parents = HashMap::new();
        for parent in sponsors {
            parent.check()?;
            if parents.insert(parent.hash.0, parent).is_some() {
                return Err(INVALID);
            }
        }
        let mut pending = HashMap::new();
        let mut seen = HashSet::new();
        let mut used = HashSet::new();
        let mut sponsored = 0u64;
        let mut paid = 0u128;
        let mut capacity = 0u64;
        for (index, tx) in std::iter::once(spend).chain(settlements).enumerate() {
            tx.check()?;
            if tx.confirmations < self.policy.confirmations {
                return Ok(None);
            }
            // Each residual commitment is a distinct obligation. A repeated
            // transaction or unrelated wallet output cannot satisfy it twice.
            if !seen.insert(tx.hash)
                || tx.confirmations > spend.confirmations
                || (index != 0
                    && tx
                        .transaction
                        .inputs
                        .first()
                        .and_then(|i| pending.remove(&i.previous_output))
                        .is_none_or(|depth| depth < tx.confirmations))
            {
                return Err(INVALID);
            }
            // A wallet can supply plain CKB to fund a settlement. Count only
            // its net recovery, including any change to its own funding lock.
            for input in tx.transaction.inputs.iter().skip(1) {
                let out = &input.previous_output;
                let parent = parents.get(&out.tx_hash.0).ok_or(PENDING)?;
                let i = out.index.value() as usize;
                let cell = parent.transaction.outputs.get(i).ok_or(INVALID)?;
                if !used.insert(out)
                    || parent.confirmations < tx.confirmations
                    || cell.type_.is_some()
                    || !parent.transaction.outputs_data[i].is_empty()
                {
                    return Err(CONFLICT);
                }
                if cell.lock == self.policy.wallet || cell.lock == self.policy.shutdown {
                    sponsored = sponsored
                        .checked_add(cell.capacity.value())
                        .ok_or(INVALID)?;
                }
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
                    capacity = capacity
                        .checked_add(output.capacity.value())
                        .ok_or(INVALID)?;
                } else if output.lock == self.policy.wallet
                    && output.type_.is_none()
                    && data.is_empty()
                {
                    sponsored = sponsored.saturating_sub(output.capacity.value());
                } else if output.lock.code_hash == self.policy.commitment_lock.code_hash
                    && output.lock.hash_type == self.policy.commitment_lock.hash_type
                {
                    pending.insert(point(tx.hash, i)?, tx.confirmations);
                }
            }
        }
        let mut required = ctx
            .local_reserved_ckb_amount
            .saturating_sub(self.policy.max_close_fee);
        let mut withdrew_balance = false;
        let mut remaining_tlc = false;
        let mut reviewed_fee = 0u64;
        for signed in self
            .earlier_payouts
            .iter()
            .chain(self.payout_signature.iter().map(|(_, p)| p.as_ref()))
        {
            let approved = &signed.signed_transaction;
            if !settlements
                .iter()
                .any(|tx| tx.hash == funding::hash(approved))
            {
                continue;
            }
            if let [_, sponsor] = &approved.inputs[..] {
                // A TLC claim only returns the extra wallet input, less its
                // reviewed fee. It cannot discharge the channel reserve.
                let point = &sponsor.previous_output;
                let cost = parents
                    .get(&point.tx_hash.0)
                    .and_then(|p| p.transaction.outputs.get(point.index.value() as usize))
                    .and_then(|out| {
                        out.capacity
                            .value()
                            .checked_sub(approved.outputs.last()?.capacity.value())
                    })
                    .filter(|fee| *fee <= self.policy.max_close_fee)
                    .ok_or(CONFLICT)?;
                reviewed_fee = reviewed_fee.checked_add(cost).ok_or(INVALID)?;
                continue;
            }
            withdrew_balance = true;
            remaining_tlc = approved
                .witnesses
                .first()
                .and_then(|w| w.as_bytes().get(17))
                .copied()
                != Some(0);
            // RC2 leaves exactly the occupied capacity for the last party,
            // which can be less than its opening reserve. Only the exact
            // authorized withdrawal of that mined residual can use this floor.
            if let ([input], [output]) = (&approved.inputs[..], &approved.outputs[..]) {
                if input.since.value() != 0 || output.lock != self.policy.shutdown {
                    return Err(CONFLICT);
                }
                required = output.capacity.value();
            }
        }
        if capacity
            .checked_sub(sponsored)
            .is_none_or(|net| net < required.saturating_sub(reviewed_fee))
        {
            return Ok(None);
        }
        if penalty {
            // A valid punishment pays the whole revoked channel to our lock.
            // Never sign a normal withdrawal for a revoked commitment.
            let total = ctx
                .local_amount
                .checked_add(ctx.remote_amount)
                .ok_or(INVALID)?;
            return Ok(
                (paid == total && pending.is_empty() && settlements.len() == 1).then_some(paid),
            );
        }
        let data = &record.settlement.data;
        if data.tlcs.len() > 1 {
            return Err(CONFLICT);
        }
        let exact = paid == data.local_amount;
        let with_tlc = data
            .tlcs
            .first()
            .is_some_and(|t| data.local_amount.checked_add(t.payment_amount) == Some(paid));
        if !(exact || with_tlc) || (self.payout_signature.is_some() && !withdrew_balance) {
            return Ok(None);
        }
        // The SDK permits a balance unlock with a remaining TLC only after
        // expiry. An unreleased incoming payment now belongs to the peer.
        // Keep watching every outbound refund or released payment still due.
        let peer_only = data.tlcs.first().is_some_and(|tlc| {
            tlc.tlc_id.is_received() == record.reference.for_remote
                && !self.released_invoice(tlc.payment_hash)
        });
        let claim_due = remaining_tlc && !with_tlc && !peer_only && !pending.is_empty();
        if (!pending.is_empty() || flags.0 & CloseFlags::WAITING_ONCHAIN_SETTLEMENT != 0)
            && (!withdrew_balance || pending.len() > 1 || claim_due)
        {
            return Ok(None);
        }
        Ok(Some(paid))
    }

    pub(super) async fn closing_status(
        &self,
        state: &State,
        session: &HostedSession<Transaction>,
        node: &Node,
        now: u64,
    ) -> Result<GetChannelSigningStatusResult> {
        let row = node.row(self, state)?;
        let wire: GetChannelSigningStatusResult =
            decode_rpc(node.signing.as_deref().ok_or(PENDING)?)?;
        let tower: GetWatchtowerSigningStatusResult =
            decode_rpc(node.tower.as_deref().ok_or(PENDING)?)?;
        if self.spend.is_some()
            || self.point.problem == Some(Problem::Recoverable(Reason::ChainConflict))
            || !matches!(row.state, ChannelState::ShuttingDown(_))
            || !clear(&row)
            || row.failure_detail.is_some()
            || row.shutdown_transaction_hash.is_some()
            || row.latest_commitment_transaction_hash != Some(self.exit(session).await?.0.into())
            || wire.channel_id != row.channel_id
            || tower.channel_id != row.channel_id
            || !matches!(
                tower.status,
                fiber_json_types::WatchtowerSigningStatus::NoSignatureRequired
            )
            || !node.protected(self, now)
        {
            return Err(CONFLICT);
        }
        Ok(wire)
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
        let escalating = force && self.escalating();
        let exit = self.exit(session).await?;
        let stalled = force
            && matches!(row.state, ChannelState::ShuttingDown(flags)
            if flags.0 & fiber_json_types::ShuttingDownFlags::WAITING_COMMITMENT_CONFIRMATION == 0)
            && clear(&row)
            && row.failure_detail.is_none()
            && row.shutdown_transaction_hash.is_none()
            && row.latest_commitment_transaction_hash == Some(exit.0.into());
        if !(self.point.stage == ChannelReady
            || (force && self.point.stage == ChannelPending)
            || retry
            || escalating)
            || self.spend.is_some()
            || self.point.problem == Some(Problem::Recoverable(Reason::ChainConflict))
            || !(live_exit(&row, exit) || stalled)
            || (!force
                && (fee_rate == 0
                    || fee_rate > self.policy.max_close_fee_rate
                    || row.state != ChannelState::ChannelReady
                    || !row.enabled
                    || node.online != Some(true)
                    || !node.idle(row.channel_id)
                    || !node.protected(self, now)))
            || (force && fee_rate != 0)
        {
            return Err(CONFLICT);
        }
        let mut params = json!({"channel_id":self.binding()?.channel_id, "force":force});
        if !force {
            params["close_script"] = json!(self.policy.shutdown);
            params["fee_rate"] = json!(format!("0x{fee_rate:x}"));
        }
        if !escalating && self.close.as_ref().is_some_and(|saved| *saved != params) {
            return Err(CONFLICT);
        }
        if escalating {
            self.close_ack = false;
            self.point.bump()?;
        }
        self.close = Some(params.clone());
        self.point.advance(Closing, None)?;
        Ok(params)
    }
}
