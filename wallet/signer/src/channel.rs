//! The v1 checkpoint is an index. Its private evidence and SDK state share one vault commit.
mod closing;
mod funding;
mod observation;
mod payment;
mod payout;

use super::{
    canonical_hex, decode_rpc, signing::BoundOpening, Opening, Result, State, Transaction,
    CONFLICT, EXPIRED, INVALID, PUDGE, RUSD_ARGS, RUSD_CODE,
};
use ckb_jsonrpc_types::Transaction as FundingTx;
use fiber_json_types::{
    Hash256, OpenChannelWithExternalFundingResult as Proposal, SubmitSignedFundingTxResult,
};
use fiber_lsp_sdk::HostedSession;
use funding::{Input, Policy};
use observation::{Chain, Node};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

const MAX_REVISION: u64 = 9_007_199_254_740_991;
const PENDING: &str = "Channel evidence incomplete";

#[derive(Serialize, Deserialize, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub(super) enum Stage {
    Unregistered,
    CredentialIssued,
    SignerRestored,
    FundingReview,
    ProposalVerified,
    AwaitingWalletSignature,
    FundingDispatchRecorded,
    FundingSubmitted,
    ChannelPending,
    ChannelReady,
    Closing,
    Closed,
}
use Stage::*;

#[derive(Serialize, Deserialize, Clone, Copy, PartialEq, Eq)]
pub(super) enum Reason {
    AuthExpired,
    ScopeMismatch,
    UnknownData,
    SignerUnavailable,
    SignerConflict,
    StorageFailure,
    UnknownOutcome,
    ChainConflict,
    ProtectionUnavailable,
    PeerClosing,
}

#[derive(Serialize, Deserialize, Clone, Copy, PartialEq, Eq)]
enum Failure {
    UserDeclined,
    OpeningRejected,
    FundingAborted,
}

#[derive(Serialize, Deserialize, Clone, Copy, PartialEq, Eq)]
#[serde(tag = "status", content = "reason", deny_unknown_fields)]
enum Problem {
    Recoverable(Reason),
    Failed(Failure),
}

#[derive(Serialize, Deserialize, PartialEq, Eq, Clone, Copy)]
#[serde(deny_unknown_fields)]
struct Binding {
    channel_id: Hash256,
    funding_tx_hash: Hash256,
}

#[derive(Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub(super) struct Checkpoint {
    version: u8,
    revision: u64,
    operation: String,
    profile: String,
    tenant: String,
    stage: Stage,
    #[serde(skip_serializing_if = "Option::is_none")]
    binding: Option<Binding>,
    #[serde(skip_serializing_if = "Option::is_none")]
    problem: Option<Problem>,
}

impl Checkpoint {
    fn terminal(&self) -> bool {
        self.stage == Closed || matches!(self.problem, Some(Problem::Failed(_)))
    }

    fn advance(&mut self, stage: Stage, problem: Option<Problem>) -> Result<()> {
        if self.stage == stage && self.problem == problem {
            return Ok(());
        }
        if self.terminal() || stage < self.stage {
            return Err(CONFLICT);
        }
        self.bump()?;
        self.stage = stage;
        self.problem = problem;
        Ok(())
    }

    fn bump(&mut self) -> Result<()> {
        if self.revision >= MAX_REVISION {
            return Err(CONFLICT);
        }
        self.revision += 1;
        Ok(())
    }

    fn problem(&mut self, reason: Reason) -> Result<()> {
        // Only a verified observation can lift a chain conflict.
        if self.problem == Some(Problem::Recoverable(Reason::ChainConflict)) {
            return Ok(());
        }
        self.advance(self.stage, Some(Problem::Recoverable(reason)))
    }
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Journal {
    pub(super) point: Checkpoint,
    terms: Opening,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    renewed_until: Option<u64>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub(super) renewal_pending: bool,
    policy: Policy,
    attempted: bool,
    request: Option<Box<fiber_json_types::OpenChannelWithExternalFundingParams>>,
    proposal: Option<Proposal>,
    inputs: Vec<Input>,
    continuation: Option<String>,
    signed: Option<FundingTx>,
    // Older signed journals cannot prove whether funding bytes left the vault.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    funding_held: bool,
    close: Option<Value>,
    close_ack: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    approved_close: Option<closing::CloseReview>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    closing_signature: Option<([u8; 32], fiber_json_types::SubmitChannelSignatureParams)>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    payout_signature: Option<(
        [u8; 32],
        Box<fiber_json_types::SubmitWatchtowerSignatureParams>,
    )>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    earlier_payouts: Vec<fiber_json_types::SubmitWatchtowerSignatureParams>,
    spend: Option<Hash256>,
    evidence: Option<Value>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    transfers: Vec<payment::Transfer>,
}

fn id<const N: usize>() -> Result<String> {
    let mut bytes = [0; N];
    getrandom::fill(&mut bytes).map_err(|_| CONFLICT)?;
    Ok(hex::encode(bytes))
}

impl Journal {
    fn wallet_request(&self) -> Value {
        json!({"continuation":self.continuation, "proposal":self.proposal, "inputs":self.inputs})
    }

    // Keep the original intent in the request and signature digests. A fresh
    // approval changes the deadline alone, never the operation or its keys.
    pub(super) fn authorized_terms(&self) -> Opening {
        let mut terms = self.terms.clone();
        terms.expires = self.renewed_until.unwrap_or(terms.expires);
        terms
    }

    pub(super) fn registered(&mut self) -> Result<()> {
        if self.point.stage == Unregistered {
            self.point.advance(CredentialIssued, None)?;
        }
        Ok(())
    }

    pub(super) fn checked(&mut self) -> Result<()> {
        if self.point.stage == Unregistered {
            return Err(CONFLICT);
        }
        if self.point.stage == CredentialIssued {
            self.point.advance(SignerRestored, None)?;
        }
        Ok(())
    }

    pub(super) fn close_status(&self) -> Option<Value> {
        if self.point.stage != Closing {
            return None;
        }
        Some(
            json!({"spent":self.spend.is_some(),"signed":self.closing_signature.is_some(),
            "force":self.close.as_ref().is_some_and(|c|c["force"]==true),"accepted":self.close_ack}),
        )
    }

    fn escalating(&self) -> bool {
        self.point.stage == Closing
            && self.spend.is_none()
            && self.closing_signature.is_none()
            && self.close.as_ref().is_some_and(|c| c["force"] == false)
    }

    fn stop_receipt(&self) -> Value {
        let request = json!(self.request);
        json!({"operation":self.point.operation, "tenant":self.point.tenant,
            "signer":request["external_channel_signer"]["base_public_keys"]["tlc_base_key"]})
    }

    pub(super) fn recovering_proposal(&self) -> bool {
        self.point.stage == FundingReview && self.attempted && !self.point.terminal()
    }

    pub(super) fn require_signing(&self, channel: Hash256) -> Result<()> {
        if self.point.stage != ProposalVerified
            || self.point.terminal()
            || self.point.problem == Some(Problem::Recoverable(Reason::ChainConflict))
            || self.binding()?.channel_id != channel
        {
            return Err(CONFLICT);
        }
        Ok(())
    }

    pub(super) fn acknowledged(&self, channel: Hash256) -> bool {
        (self.point.stage >= AwaitingWalletSignature
            || self.point.problem == Some(Problem::Failed(Failure::OpeningRejected)))
            && self.point.binding.is_some_and(|b| b.channel_id == channel)
    }

    pub(super) fn finished_id(&self) -> Option<String> {
        self.point
            .binding
            .filter(|_| self.point.terminal())
            .map(|b| hex::encode(b.channel_id.0))
    }

    fn binding(&self) -> Result<Binding> {
        self.point.binding.ok_or(CONFLICT)
    }

    fn bound<'a>(&self, state: &'a State) -> Result<&'a BoundOpening> {
        state
            .bound
            .get(&hex::encode(self.binding()?.channel_id.0))
            .ok_or(CONFLICT)
    }

    pub(super) fn validate(
        &self,
        state: &State,
        session: &HostedSession<Transaction>,
        current: bool,
    ) -> Result<()> {
        let p = &self.point;
        if p.version != 1
            || (self.renewal_pending && (self.renewed_until.is_none() || p.binding.is_none()))
            || self
                .renewed_until
                .is_some_and(|end| end <= self.terms.expires || end > MAX_REVISION)
            || p.revision > MAX_REVISION
            || p.operation != self.terms.operation
            || !canonical_hex(&p.operation, 32)
            || !p
                .profile
                .strip_prefix("0x")
                .is_some_and(|v| canonical_hex(v, 64))
            || p.tenant != session.tenant_id().as_str()
            || self.terms.tenant != p.tenant
            || (p.stage >= ProposalVerified) != p.binding.is_some()
            || p.binding.is_some() != self.proposal.is_some()
            || (p.stage >= FundingDispatchRecorded) != self.signed.is_some()
            || (p.stage == AwaitingWalletSignature && !p.terminal()) != self.continuation.is_some()
            || (self.funding_held && p.stage != FundingDispatchRecorded)
            || (p.stage >= FundingReview) != self.request.is_some()
            || (p.stage < FundingReview && self.attempted)
            || (p.stage >= ProposalVerified && !self.attempted)
            || self
                .continuation
                .as_ref()
                .is_some_and(|v| !canonical_hex(v, 64))
            || (p.stage != Unregistered && p.revision == 0)
            || (p.stage < Closing && (self.spend.is_some() || self.close.is_some()))
            || (self.close_ack && self.close.is_none())
            || self.approved_close.is_some()
                && self.close.as_ref().is_none_or(|c| c["force"] != false)
            || (self.closing_signature.is_some() && self.approved_close.is_none())
            || (self.payout_signature.is_some() && self.spend.is_none())
            || (!self.earlier_payouts.is_empty() && self.payout_signature.is_none())
            || (p.stage >= Closing && self.close.is_none() && self.spend.is_none())
            || (p.stage >= FundingSubmitted && self.evidence.is_none())
            || (!current && !p.terminal())
            || (p.stage < ProposalVerified && !self.inputs.is_empty())
            || p.stage == Closed && (p.problem.is_some() || self.spend.is_none())
        {
            return Err(CONFLICT);
        }
        match p.problem {
            Some(Problem::Failed(Failure::UserDeclined))
                if p.stage == FundingReview
                    && ((!self.attempted && self.evidence.is_none())
                        || (self.attempted
                            && self.evidence.as_ref() == Some(&self.stop_receipt()))) => {}
            Some(Problem::Failed(Failure::FundingAborted))
                if matches!(p.stage, FundingDispatchRecorded | FundingSubmitted)
                    && self.evidence.as_ref().is_some_and(|e| {
                        e.get("conflict").is_some() && e.get("input").is_some()
                    }) => {}
            Some(Problem::Failed(reason))
                if (reason == Failure::OpeningRejected
                    && matches!(p.stage, ProposalVerified | AwaitingWalletSignature))
                    || (reason == Failure::FundingAborted && self.funding_held) =>
            {
                let bound = self.bound(state)?;
                let evidence = self.evidence.as_ref().ok_or(CONFLICT)?;
                let binding = self.binding()?;
                let sealed =
                    evidence["stopped"] == json!({"operation": p.operation, "binding": binding});
                if evidence["rejection"] != "FUNDING_ABORTED"
                    || evidence["channel"] != json!(binding.channel_id)
                    || (sealed && !bound.local_signed())
                    || (!sealed
                        && (p.stage != ProposalVerified
                            || bound.remote_started()
                            || (bound.unresolved() && evidence["watch_only"] != p.operation)))
                {
                    return Err(CONFLICT);
                }
            }
            Some(Problem::Failed(_)) => return Err(CONFLICT),
            _ => {}
        }
        if current {
            let pending = (p.stage == FundingReview && !p.terminal()).then_some(&self.terms);
            if state.opening.as_ref() != pending
                || (self.request.is_some()
                    && (pending.is_some() || p.binding.is_some())
                    && json!(funding::request(session)?) != json!(self.request))
            {
                return Err(CONFLICT);
            }
        }
        self.policy.check()?;
        self.terms.check(&p.tenant, state.provider, 0)?;
        if let Some(proposal) = &self.proposal {
            let bound = self.bound(state)?;
            if self.binding()? != funding::binding(proposal)
                || bound.terms != self.terms
                || bound.outpoint != funding::outpoint(self.binding()?)
                || (p.stage >= AwaitingWalletSignature && !bound.both_signed())
                || self.inputs.is_empty()
            {
                return Err(CONFLICT);
            }
            funding::verify_inputs(&self.policy, proposal, &self.inputs)?;
            if let Some(signed) = &self.signed {
                self.check_signed(signed)?;
            }
        }
        Ok(())
    }
}

pub(super) fn validate_history(state: &State, session: &HostedSession<Transaction>) -> Result<()> {
    let Some(active) = &state.channel else {
        return if state.retired.is_empty() {
            Ok(())
        } else {
            Err(CONFLICT)
        };
    };
    let mut operations = std::collections::BTreeSet::new();
    let mut bindings = std::collections::BTreeSet::new();
    for (journal, current) in state
        .retired
        .iter()
        .map(|j| (j, false))
        .chain([(active, true)])
    {
        let p = &journal.point;
        if p.profile != active.point.profile
            || !operations.insert(&p.operation)
            || p.binding.is_some_and(|b| !bindings.insert(b.channel_id.0))
        {
            return Err(CONFLICT);
        }
        journal.validate(state, session, current)?;
    }
    Ok(())
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub(super) enum Action {
    Start {
        profile: String,
        amount: String,
        expires: u64,
        policy: Box<Policy>,
    },
    Reuse,
    Prepare,
    Renew {
        expires: u64,
    },
    RenewalAccepted {
        expires: u64,
    },
    Decline,
    RetireUnbound {
        stopped: Value,
        all: String,
        pending: String,
    },
    Open,
    Bind {
        proposal: String,
        genesis: String,
        inputs: Vec<Input>,
    },
    Watch,
    ReviewFunding,
    Wallet {
        node: Node,
        chain: Box<Chain>,
        #[serde(default)]
        fresh: bool,
    },
    PendingWallet,
    Record {
        continuation: String,
        signed: String,
    },
    Observe,
    Reconcile {
        chain: Box<Chain>,
        node: Option<Node>,
        dispatch: bool,
    },
    Submitted {
        receipt: String,
    },
    ReviewPeerClose {
        cell_deps: Vec<ckb_jsonrpc_types::CellDep>,
        node: Node,
    },
    ReviewClose {
        fee_rate: u64,
        cell_deps: Vec<ckb_jsonrpc_types::CellDep>,
    },
    Close {
        approval: Option<Box<closing::CloseReview>>,
        force: bool,
        fee_rate: u64,
        node: Node,
    },
    CloseAccepted,
    SignClose {
        chain: Box<Chain>,
        node: Node,
    },
    Payout {
        tower: String,
        chain: Box<payout::Evidence>,
        intent: Box<payout::Intent>,
    },
    Payment {
        command: Box<payment::Command>,
    },
    Problem {
        reason: Reason,
    },
}

pub(super) async fn apply(
    state: &mut State,
    session: &mut HostedSession<Transaction>,
    expected: Option<Checkpoint>,
    action: Action,
    now: u64,
) -> Result<Value> {
    if expected.as_ref() != state.channel.as_ref().map(|j| &j.point) {
        return Err(CONFLICT);
    }
    if let Action::Start {
        profile,
        amount,
        expires,
        policy,
    } = action
    {
        if !profile
            .strip_prefix("0x")
            .is_some_and(|v| canonical_hex(v, 64))
            || state.opening.is_some()
            || session.pending_channel_key_id().is_some()
            || state.channel.as_ref().is_some_and(|old| {
                !old.point.terminal() || old.payment_pending() || old.point.profile != profile
            })
        {
            return Err(CONFLICT);
        }
        policy.check()?;
        let tenant = session.tenant_id().as_str().to_owned();
        let operation = id::<16>()?;
        if let Some(old) = state.channel.take() {
            state.retired.push(old);
        }
        if state.retired.iter().any(|v| v.point.operation == operation) {
            return Err(CONFLICT);
        }
        let terms = Opening {
            operation: operation.clone(),
            tenant: tenant.clone(),
            amount,
            expires,
            chain: PUDGE.into(),
            counterparty: hex::encode(state.provider.0),
            asset: json!({"codeHash":RUSD_CODE,"hashType":"type","args":RUSD_ARGS}),
        };
        terms.check(&tenant, state.provider, now)?;
        let point = Checkpoint {
            version: 1,
            revision: 0,
            operation,
            tenant,
            profile,
            stage: Unregistered,
            binding: None,
            problem: None,
        };
        let reply = json!({"point":point});
        state.channel = Some(Journal {
            point,
            terms,
            renewed_until: None,
            renewal_pending: false,
            policy: *policy,
            attempted: false,
            request: None,
            proposal: None,
            inputs: Vec::new(),
            continuation: None,
            signed: None,
            funding_held: false,
            close: None,
            close_ack: false,
            approved_close: None,
            closing_signature: None,
            payout_signature: None,
            earlier_payouts: Vec::new(),
            spend: None,
            evidence: None,
            transfers: Vec::new(),
        });
        return Ok(reply);
    }
    let mut record = state.channel.take().ok_or(CONFLICT)?;
    // A peer can close between the signed balance update and the Cashu
    // wallet commit. Only the existing transfer may finish or be discarded.
    let completing = matches!(record.point.stage, Closing | Closed)
        && matches!(&action, Action::Payment { command } if matches!(command.as_ref(),
            payment::Command::Discard { .. } | payment::Command::Finish { .. }
            | payment::Command::Poll { evidence: None, .. }));
    if record.point.terminal() && !completing {
        return Err(CONFLICT);
    }
    if !matches!(
        action,
        Action::Problem { .. }
            | Action::Decline
            | Action::ReviewFunding
            | Action::PendingWallet
            | Action::Observe
            | Action::Reconcile {
                dispatch: false,
                ..
            }
            | Action::Record { .. }
    ) && (state.attempt.is_some() || session.is_token_near_expiry(now, 0))
    {
        return Err(EXPIRED);
    }
    let stage = record.point.stage;
    let deadline = record.authorized_terms().expires;
    if matches!(
        action,
        Action::Prepare
            | Action::Watch
            | Action::Wallet { .. }
            | Action::Reconcile { dispatch: true, .. }
    ) && deadline <= now
    {
        return Err(PENDING);
    }
    let value = match action {
        Action::Reuse if stage == Unregistered => {
            record.registered()?;
            Value::Null
        }
        Action::Prepare if stage == SignerRestored => {
            record.prepare(state, session).await?;
            record.request = Some(Box::new(funding::request(session)?));
            record.point.advance(FundingReview, None)?;
            Value::Null
        }
        Action::Renew { expires } if stage <= FundingDispatchRecorded => {
            if expires <= now || expires > MAX_REVISION {
                return Err(INVALID);
            }
            if record.renewed_until != Some(expires) {
                if deadline > now {
                    return Err(CONFLICT);
                }
                record.renewed_until = Some(expires);
                record.renewal_pending = record.point.binding.is_some();
                record.point.bump()?;
            }
            match record.point.binding {
                Some(b) => {
                    json!({"operation":record.point.operation, "channel_id":b.channel_id, "expires":expires})
                }
                None => Value::Null,
            }
        }
        Action::RenewalAccepted { expires } if record.renewed_until == Some(expires) => {
            if record.renewal_pending {
                record.point.bump()?;
                record.renewal_pending = false;
            }
            Value::Null
        }
        Action::RetireUnbound {
            stopped,
            all,
            pending,
        } if record.recovering_proposal() => {
            let (actors, openings) = super::inventory::current(state, &all, &pending)?;
            if stopped != record.stop_receipt()
                || !actors.is_empty()
                || !openings.is_empty()
                || super::inventory::active(state).next().is_some()
                || record.point.binding.is_some()
            {
                return Err(CONFLICT);
            }
            session
                .abandon_pending_channel_opening()
                .await
                .map_err(|_| CONFLICT)?;
            state.opening = None;
            record.evidence = Some(stopped);
            record
                .point
                .advance(stage, Some(Problem::Failed(Failure::UserDeclined)))?;
            Value::Null
        }
        Action::Decline if stage == FundingReview && !record.attempted => {
            session
                .abandon_pending_channel_opening()
                .await
                .map_err(|_| CONFLICT)?;
            state.opening = None;
            record
                .point
                .advance(stage, Some(Problem::Failed(Failure::UserDeclined)))?;
            Value::Null
        }
        Action::Open if stage == FundingReview => {
            if !record.attempted {
                if deadline <= now {
                    return Err(PENDING);
                }
                record.attempted = true;
                record.point.bump()?;
            }
            let prior = state.retired.iter().rev().find_map(|j| j.point.binding);
            let mut params = json!({"intent":record.terms,"request":funding::request(session)?,
                "supersedes":prior.map(|b| b.channel_id)});
            if deadline <= now {
                params["recover_only"] = json!(true);
            } else if record.renewed_until.is_some() {
                params["renewed_until"] = json!(deadline);
            }
            params
        }
        Action::Bind {
            proposal,
            genesis,
            inputs,
        } if record.recovering_proposal() => {
            if genesis != PUDGE {
                return Err(INVALID);
            }
            record
                .bind(state, session, decode_rpc(&proposal)?, inputs)
                .await?;
            record.point.advance(ProposalVerified, None)?;
            Value::Null
        }
        Action::Watch if stage == ProposalVerified => record.watch(session).await?,
        Action::ReviewFunding if stage >= ProposalVerified => {
            let proposal = record.proposal.as_ref().ok_or(CONFLICT)?;
            let costs = funding::verify_inputs(&record.policy, proposal, &record.inputs)?;
            let bound = record.bound(state)?;
            json!({"intent": record.authorized_terms(), "costs": costs, "binding": record.point.binding,
                "review_started":bound.unresolved(), "commitments_signed":bound.both_signed(),
                "inputs":record.inputs, "transaction":proposal.unsigned_funding_tx})
        }
        Action::Wallet { node, chain, fresh }
            if matches!(stage, ProposalVerified | AwaitingWalletSignature) =>
        {
            if !chain.inputs_live(&record.inputs) {
                return Err("Funding inputs changed");
            }
            record.check_exit(state, session, &node).await?;
            if fresh && stage == AwaitingWalletSignature && record.point.problem.is_none() {
                record.point.bump()?;
            }
            if fresh || record.continuation.is_none() {
                record.continuation = Some(id::<32>()?);
            }
            record.point.advance(AwaitingWalletSignature, None)?;
            record.wallet_request()
        }
        // Read the existing challenge after a provider redirect. This cannot
        // allocate a continuation or authorize a second wallet prompt.
        Action::PendingWallet if stage == AwaitingWalletSignature => record.wallet_request(),
        Action::Record {
            continuation,
            signed,
        } if stage == AwaitingWalletSignature => {
            if record.continuation.as_ref() != Some(&continuation) {
                return Err(CONFLICT);
            }
            let tx = decode_rpc(&signed)?;
            record.check_signed(&tx)?;
            record.signed = Some(tx);
            record.funding_held = true;
            record.continuation = None;
            record.point.advance(FundingDispatchRecorded, None)?;
            Value::Null
        }
        Action::Observe if stage >= ProposalVerified => json!({"inputs":record.inputs}),
        Action::Reconcile {
            chain,
            node,
            dispatch,
        } if stage >= FundingDispatchRecorded || (!dispatch && stage >= ProposalVerified) => {
            record
                .reconcile(state, session, *chain, node.as_ref(), dispatch, now)
                .await?
        }
        Action::Submitted { receipt } if stage == FundingDispatchRecorded => {
            let result: SubmitSignedFundingTxResult = decode_rpc(&receipt)?;
            let binding = record.binding()?;
            if result.channel_id != binding.channel_id
                || result.funding_tx_hash != binding.funding_tx_hash
            {
                return Err(CONFLICT);
            }
            record.evidence = Some(json!({"receipt":result}));
            record.point.advance(FundingSubmitted, None)?;
            Value::Null
        }
        Action::Payment { command } if stage == ChannelReady || completing => {
            let value = Box::pin(record.payment(state, session, *command, now)).await?;
            if stage != Closed {
                record.point.bump()?;
            }
            value
        }
        Action::ReviewPeerClose { cell_deps, node } if stage == ChannelReady => {
            json!(
                record
                    .peer_close(state, session, &node, cell_deps, now)
                    .await?
            )
        }
        Action::ReviewClose {
            fee_rate,
            cell_deps,
        } if (stage == ChannelReady && record.point.problem.is_none())
            || (stage == Closing && record.escalating() && !record.close_ack) =>
        {
            json!(record.close_review(fee_rate, cell_deps)?)
        }
        Action::Close {
            approval,
            force,
            fee_rate,
            node,
        } if !record.payment_pending() => {
            let approved = approval.map(|value| *value);
            let escalating = force && record.escalating();
            if force != approved.is_none()
                || (!escalating && record.close.is_some() && record.approved_close != approved)
            {
                return Err(CONFLICT);
            }
            if let Some(review) = &approved {
                let deps = review.transaction.cell_deps.clone();
                let expected = if fee_rate == 0 {
                    if stage != ChannelReady {
                        return Err(CONFLICT);
                    }
                    record.peer_close(state, session, &node, deps, now).await?
                } else {
                    record.close_review(fee_rate, deps)?
                };
                if *review != expected {
                    return Err(CONFLICT);
                }
            }
            record.approved_close = approved;
            if !force && fee_rate == 0 {
                // RC2 has already sent our zero-fee shutdown response.
                record.close = Some(
                    json!({"channel_id":record.binding()?.channel_id, "force":false, "peer":true}),
                );
                record.close_ack = true;
                record.point.advance(Closing, None)?;
                Value::Null
            } else {
                record
                    .close(state, session, force, fee_rate, node, now)
                    .await?
            }
        }
        Action::CloseAccepted
            if stage == Closing && record.close.is_some() && !record.close_ack =>
        {
            record.close_ack = true;
            record.point.bump()?;
            Value::Null
        }
        Action::SignClose { chain, node } if stage == Closing && !record.payment_pending() => {
            chain.payment_cell(&record)?;
            let value = Box::pin(record.sign_close(state, session, node, now)).await?;
            record.point.bump()?;
            value
        }
        Action::Payout {
            tower,
            chain,
            intent,
        } if stage == Closing && record.spend.is_some() => {
            Box::pin(record.payout(session, &tower, *chain, *intent, now)).await?
        }
        Action::Problem { reason } => {
            record.point.problem(reason)?;
            Value::Null
        }
        _ => return Err(CONFLICT),
    };
    if record.point.stage > FundingDispatchRecorded {
        record.funding_held = false;
    }
    record.validate(state, session, true)?;
    let reply = json!({"point":record.point,"value":value});
    state.channel = Some(record);
    Ok(reply)
}
