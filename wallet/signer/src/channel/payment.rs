//! One unresolved payment per channel. The vault commits the authorization,
//! SDK transitions and exact signing replies together, before returning them.
mod invoice;
mod signing;

use super::*;
use fiber_json_types::{
    Channel, ChannelSigningStatus, Htlc, InboundTlcStatus, OutboundTlcStatus,
    SubmitChannelSignatureParams, TlcStatus,
};
use fiber_lsp_sdk::{ChannelSigner, PaymentAuthorization};
use fiber_types::Pubkey;
use invoice::Quote;
use zeroize::Zeroize;

type Session = HostedSession<Transaction>;
type Signer = ChannelSigner<Transaction>;

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct AbsentDispatch {
    payment_hash: fiber_json_types::Hash256,
    status: AbsentReason,
}

#[derive(Deserialize, Serialize)]
enum AbsentReason {
    Unsent,
    SessionAbsent,
}

#[derive(Serialize, Deserialize, PartialEq, Eq, Copy, Clone)]
enum Status {
    Preparing,
    Review,
    Dispatched,
    Created,
    Inflight,
    Success,
    Open,
    Received,
    Paid,
    Failed,
}

// Keep proof exposure in the authenticated channel journal. A restored
// Cashu snapshot alone cannot prove that the mint never received a melt.
#[derive(Serialize, Deserialize)]
#[serde(tag = "state", rename_all = "snake_case", deny_unknown_fields)]
enum MeltHandoff {
    Reserved,
    Submitted { at: u64 },
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Transfer {
    id: String,
    mint_key: Pubkey,
    amount: u64,
    terms: PaymentAuthorization,
    secret: Option<[u8; 32]>,
    invoice: Option<String>,
    quote: Option<Quote>,
    prepared: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    melt: Option<MeltHandoff>,
    accepted: Option<(u64, u64)>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    refunds: Vec<(u64, u64)>,
    status: Status,
    released: bool,
    balanced: bool,
    finished: bool,
    signatures: Vec<([u8; 32], SubmitChannelSignatureParams)>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    envelope: Option<String>,
}

impl Drop for Transfer {
    fn drop(&mut self) {
        self.secret.zeroize();
        self.envelope.zeroize();
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Evidence {
    node: Node,
    chain: Box<Chain>,
    median: u64,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub(crate) enum Command {
    Start {
        amount: u64,
        mint_key: Pubkey,
        quote: Option<Quote>,
        evidence: Evidence,
    },
    Prepared {
        id: String,
        result: String,
        lookup: bool,
    },
    Review {
        id: String,
    },
    Discard {
        id: String,
    },
    Dispatch {
        id: String,
        quote: Quote,
        fee: String,
        prepared: String,
        evidence: Evidence,
    },
    HandoffMelt {
        id: String,
        prepared: String,
    },
    Poll {
        id: String,
        prepared: String,
        result: String,
        evidence: Option<Evidence>,
    },
    Finish {
        id: String,
        prepared: String,
    },
}

impl Transfer {
    fn review(&self) -> Value {
        json!({"invoice":self.invoice, "quote":self.quote})
    }

    fn view(&self) -> Value {
        json!({
            "id":self.id, "mintKey":self.mint_key, "amount":self.amount,
            "inbound":self.terms.inbound, "hash":self.terms.payment_hash,
            "expires":self.terms.expires_at_ms, "fee":self.fee().to_string(),
            "prepared":self.prepared, "status":self.status, "released":self.released,
            "signedUpdates":self.signatures.len(), "melt":self.melt,
            "balanced":self.balanced, "finished":self.finished,
        })
    }

    fn after(&self, (local, remote): (u128, u128)) -> Result<(u128, u128)> {
        let amount = self.terms.amount;
        if self.terms.inbound {
            local.checked_add(amount).zip(remote.checked_sub(amount))
        } else {
            local.checked_sub(amount).zip(remote.checked_add(amount))
        }
        .ok_or(CONFLICT)
    }

    fn retry(&self, next: (u64, u64)) -> bool {
        !self.terms.inbound
            && !self.released
            && matches!(self.status, Status::Created | Status::Inflight)
            && self
                .accepted
                .is_some_and(|prior| next.0 > prior.0 && self.refunds.contains(&prior))
    }

    fn matches_tlc(&self, t: &Htlc) -> bool {
        t.payment_hash == self.terms.payment_hash.into()
            && t.amount == self.terms.amount
            && self.terms.inbound == matches!(t.status, TlcStatus::Inbound(_))
            && t.expiry <= self.terms.max_tlc_expiry_ms
            && t.forwarding_channel_id.is_none()
            && t.forwarding_tlc_id.is_none()
    }

    fn check_row(&self, row: &Channel) -> Result<()> {
        let mut active = false;
        let mut ids = std::collections::BTreeSet::new();
        for t in &row.pending_tlcs {
            if !self.matches_tlc(t) || !ids.insert(t.id) {
                return Err(CONFLICT);
            }
            // During a retry RC2 can still expose the removal from the
            // preceding lane. Only the SDK-checked cancellation can overlap.
            if self.refunded(t) || (self.refunds.contains(&(t.id, t.expiry)) && Self::removing(t)) {
                continue;
            }
            let id = (t.id, t.expiry);
            if active || (self.accepted.is_some_and(|a| a != id) && !self.retry(id)) {
                return Err(CONFLICT);
            }
            active = true;
        }
        Ok(())
    }

    fn removing(t: &Htlc) -> bool {
        use OutboundTlcStatus::{RemoteRemoved, RemoveWaitAck, RemoveWaitPrevAck};
        matches!(
            t.status,
            TlcStatus::Outbound(RemoteRemoved | RemoveWaitPrevAck | RemoveWaitAck)
        )
    }

    fn refunded(&self, t: &Htlc) -> bool {
        let id = (t.id, t.expiry);
        self.matches_tlc(t)
            && !self.released
            && (self.refunds.contains(&id)
                || (self.status == Status::Failed && self.accepted == Some(id)))
            && matches!(
                t.status,
                TlcStatus::Outbound(OutboundTlcStatus::RemoveAckConfirmed)
                    | TlcStatus::Inbound(InboundTlcStatus::RemoveAckConfirmed)
            )
    }

    async fn update(&mut self, state: &State, signer: &Signer, raw: &str, now: u64) -> Result<()> {
        use fiber_json_types::PaymentStatus;
        let hash = self.terms.payment_hash;
        let next = if self.terms.inbound {
            self.receive(state, raw, false, now)?
        } else {
            let r = self.result(raw)?;
            // RC2 excludes failed attempts from the active fee while their
            // removal signatures are still pending. The TLC debit stays exact.
            if r.fee != self.fee() && !(r.fee == 0 && r.status != PaymentStatus::Success) {
                return Err(CONFLICT);
            }
            match r.status {
                PaymentStatus::Created => Status::Created,
                PaymentStatus::Inflight => Status::Inflight,
                PaymentStatus::Failed => Status::Failed,
                PaymentStatus::Success => {
                    let proof = r.payment_preimage.ok_or(CONFLICT)?;
                    if self.status != Status::Success {
                        signer
                            .authorize_fulfillment(hash, proof.into())
                            .await
                            .map_err(|_| CONFLICT)?;
                    } else if self.terms.hash_algorithm.hash(proof.0) != *hash.as_ref() {
                        return Err(CONFLICT);
                    }
                    Status::Success
                }
            }
        };
        if matches!(self.status, Status::Paid | Status::Success | Status::Failed)
            && self.status != next
            || matches!((self.status, next), (Status::Received, Status::Open))
        {
            return Err(CONFLICT);
        }
        if next == Status::Failed && self.status != next {
            if self.released {
                return Err(CONFLICT);
            }
            signer
                .authorize_cancellation(hash)
                .await
                .map_err(|_| CONFLICT)?;
        }
        self.status = next;
        Ok(())
    }
}

impl Journal {
    // RC2 lists failed removals until the next commitment. Ignore only a
    // previous refund already verified against both signed balances.
    pub(super) fn retire_refunds(&self, row: &mut Channel) {
        row.pending_tlcs
            .retain(|tlc| !self.transfers.iter().any(|t| t.balanced && t.refunded(tlc)));
    }

    // Save the signed device envelope with the pending transport cursor. Its
    // nonce is single use. Recovery only replays the SDK's exact partial signature.
    pub(crate) fn record_request(&mut self, id: &str, envelope: String) -> Result<()> {
        if envelope.is_empty() || envelope.len() > 262_144 {
            return Err(INVALID);
        }
        let t = self.current(id)?;
        t.envelope.zeroize();
        t.envelope = Some(envelope);
        Ok(())
    }

    pub(crate) fn balance_view(&self) -> Option<Value> {
        if self.point.stage != ChannelReady {
            return None;
        }
        let (local, remote) = self.balances().ok()?;
        Some(json!({"local":local.to_string(),"remote":remote.to_string()}))
    }

    pub(crate) fn payment_view(&self) -> Option<Value> {
        let transfer = self.transfers.last()?;
        let mut view = transfer.view();
        if self.point.stage == Closed && transfer.prepared.is_some() && !transfer.balanced {
            // A confirmed withdrawal is independent of the last Fiber status.
            // Do not invent a preimage, a payment success or a signed balance.
            let paid = self.evidence.as_ref()?.get("wallet_rusd")?.as_str()?;
            let (local, remote) = self.balances().ok()?;
            view["onchain"] = json!(if paid == local.to_string() {
                "Returned"
            } else if transfer
                .after((local, remote))
                .is_ok_and(|v| paid == v.0.to_string())
            {
                "Transferred"
            } else {
                "Recovered"
            });
        }
        Some(view)
    }

    pub(super) fn released_invoice(&self, hash: fiber_types::Hash256) -> bool {
        self.transfers
            .iter()
            .any(|t| t.terms.inbound && t.terms.payment_hash == hash && t.released)
    }

    pub(super) fn payment_pending(&self) -> bool {
        self.transfers.last().is_some_and(|t| !t.finished)
    }

    // A forced close can freeze the actor before or after the last transfer.
    // An old actor is never used to calculate the actual on-chain payout.
    pub(super) fn closed_balances(&self, row: &Channel) -> Result<bool> {
        let balances = self.balances()?;
        let observed = (row.local_balance, row.remote_balance);
        let Some(t) = self
            .transfers
            .last()
            .filter(|t| t.prepared.is_some() && !t.balanced)
        else {
            return Ok(observation::clear(row) && observed == balances);
        };
        t.check_row(row)?;
        if !observation::clear(row) {
            let mut locked = 0u128;
            for tlc in &row.pending_tlcs {
                if t.refunded(tlc) {
                    continue;
                }
                // A peer can publish the prior exit before either side commits
                // the announcement. Only the original balance is recoverable.
                let announced = matches!(
                    tlc.status,
                    TlcStatus::Outbound(OutboundTlcStatus::LocalAnnounced)
                        | TlcStatus::Inbound(
                            InboundTlcStatus::RemoteAnnounced
                                | InboundTlcStatus::AnnounceWaitPrevAck
                        )
                ) && t.accepted.is_none()
                    && t.signatures.is_empty()
                    && !t.released
                    && observed == balances;
                if !announced && t.accepted != Some((tlc.id, tlc.expiry)) {
                    return Ok(false);
                }
                // RC2 excludes a failed RemoveWaitAck from the locked total
                // even while retaining the actor row. Never infer a live refund.
                if matches!(
                    tlc.status,
                    TlcStatus::Outbound(OutboundTlcStatus::RemoveWaitAck)
                ) && row.offered_tlc_balance == 0
                    && !t.released
                    && observed == balances
                {
                    continue;
                }
                locked = locked.checked_add(tlc.amount).ok_or(INVALID)?;
            }
            let pair = if t.terms.inbound {
                (0, locked)
            } else {
                (locked, 0)
            };
            if pair != (row.offered_tlc_balance, row.received_tlc_balance) {
                return Ok(false);
            }
        }
        Ok(observed == balances || (!t.signatures.is_empty() && observed == t.after(balances)?))
    }

    // Only an independently reconciled pair of signed exit states changes the
    // baseline used for the next payment or for verifying an on-chain payout.
    pub(super) fn balances(&self) -> Result<(u128, u128)> {
        let ctx = self
            .proposal
            .as_ref()
            .and_then(|p| p.opening_context.as_ref())
            .ok_or(CONFLICT)?;
        self.transfers
            .iter()
            .filter(|t| t.balanced && matches!(t.status, Status::Success | Status::Paid))
            .try_fold((ctx.local_amount, ctx.remote_amount), |balances, t| {
                t.after(balances)
            })
    }

    async fn ready(
        &self,
        state: &State,
        session: &Session,
        evidence: &Evidence,
        now: u64,
    ) -> Result<()> {
        let (row, status) = evidence.node.payment_status(self, state, now)?;
        evidence.chain.payment_cell(self)?;
        if !self.bound(state)?.both_signed()
            || !self.matches_actor(state, &row)?
            || !matches!(status.status, ChannelSigningStatus::NoSignatureRequired)
            || !observation::clear(&row)
            || row.latest_commitment_transaction_hash != Some(self.exit(session).await?.0.into())
        {
            return Err(PENDING);
        }
        Ok(())
    }

    fn current(&mut self, id: &str) -> Result<&mut Transfer> {
        self.transfers
            .last_mut()
            .filter(|t| t.id == id && !t.finished)
            .ok_or(CONFLICT)
    }

    pub(super) async fn payment(
        &mut self,
        state: &State,
        session: &mut Session,
        command: Command,
        now: u64,
    ) -> Result<Value> {
        let channel = self.binding()?.channel_id;
        let signer = session
            .channel_signer(channel.into())
            .await
            .map_err(|_| CONFLICT)?;
        let balances = self.balances()?;
        match command {
            Command::Start {
                amount,
                mint_key,
                quote,
                evidence,
            } => {
                if self.payment_pending() || self.point.problem.is_some() || now > MAX_REVISION {
                    return Err(CONFLICT);
                }
                self.ready(state, session, &evidence, now).await?;
                let t = Transfer::draft(state, amount, mint_key, quote, now)?;
                if self.transfers.iter().any(|p| {
                    p.mint_key != t.mint_key
                        || p.id == t.id
                        || p.terms.payment_hash == t.terms.payment_hash
                        || p.quote
                            .as_ref()
                            .zip(t.quote.as_ref())
                            .is_some_and(|(a, b)| a.id == b.id)
                }) {
                    return Err(CONFLICT);
                }
                t.after(balances).map_err(|_| "Insufficient RUSD")?;
                let request = if let Some(secret) = t.secret {
                    signer
                        .authorize_invoice(t.terms.clone(), secret.into())
                        .await
                        .map_err(|_| CONFLICT)?;
                    t.invoice_request()
                } else {
                    t.send_request(state.provider, true)?
                };
                self.transfers.push(t);
                Ok(request)
            }
            Command::Prepared { id, result, lookup } => {
                let t = self.current(&id)?;
                if t.status != Status::Preparing || now >= t.terms.expires_at_ms {
                    return Err(CONFLICT);
                }
                if t.terms.inbound {
                    t.receive(state, &result, !lookup, now)?;
                } else {
                    if lookup {
                        return Err(INVALID);
                    }
                    t.probe(&result)?;
                }
                t.after(balances).map_err(|_| "Insufficient RUSD")?;
                t.status = Status::Review;
                Ok(t.review())
            }
            Command::Review { id } => {
                let t = self.current(&id)?;
                if t.status != Status::Review {
                    return Err(CONFLICT);
                }
                Ok(t.review())
            }
            Command::Discard { id } => {
                let t = self.current(&id)?;
                if t.prepared.is_some() {
                    return Err(CONFLICT);
                }
                if t.terms.inbound {
                    signer
                        .authorize_cancellation(t.terms.payment_hash)
                        .await
                        .map_err(|_| CONFLICT)?;
                }
                t.secret.zeroize();
                t.envelope.zeroize();
                t.finished = true;
                Ok(Value::Null)
            }
            Command::Dispatch {
                id,
                quote,
                fee,
                prepared,
                evidence,
            } => {
                self.ready(state, session, &evidence, now).await?;
                let t = self.current(&id)?;
                quote.check(t.amount, now)?;
                if t.status != Status::Review
                    || t.prepared.is_some()
                    || !canonical_hex(&prepared, 64)
                    || now >= t.terms.expires_at_ms
                    || t.fee().to_string() != fee
                {
                    return Err(CONFLICT);
                }
                let request = if t.terms.inbound {
                    if t.invoice.as_ref() != Some(&quote.invoice) {
                        return Err(CONFLICT);
                    }
                    t.quote = Some(quote);
                    t.melt = Some(MeltHandoff::Reserved);
                    Value::Null
                } else {
                    if t.quote.as_ref() != Some(&quote) {
                        return Err(CONFLICT);
                    }
                    signer
                        .authorize_payment(t.terms.clone())
                        .await
                        .map_err(|_| CONFLICT)?;
                    t.send_request(state.provider, false)?
                };
                t.prepared = Some(prepared);
                t.status = Status::Dispatched;
                Ok(request)
            }
            Command::HandoffMelt { id, prepared } => {
                let t = self.current(&id)?;
                if !t.terms.inbound
                    || !matches!(t.melt, Some(MeltHandoff::Reserved))
                    || t.prepared.as_ref() != Some(&prepared)
                    || t.status != Status::Dispatched
                    || now >= t.terms.expires_at_ms
                    || t.quote.as_ref().is_none_or(|q| now >= q.expires)
                {
                    return Err(CONFLICT);
                }
                t.melt = Some(MeltHandoff::Submitted { at: now });
                Ok(Value::Null)
            }
            Command::Poll {
                id,
                prepared,
                result,
                evidence,
            } => {
                let t = self.current(&id)?;
                if t.prepared.as_ref() != Some(&prepared) || t.balanced {
                    return Err(CONFLICT);
                }
                // An unsent or absent session is not a failed Fiber receipt.
                // A new dispatch can be retired only before any authorized
                // channel update, with the original live, signed balances.
                if let Ok(missing) = decode_rpc::<AbsentDispatch>(&result) {
                    if t.terms.inbound
                        || t.status != Status::Dispatched
                        || t.accepted.is_some()
                        || !t.signatures.is_empty()
                        || t.released
                        || missing.payment_hash != t.terms.payment_hash.into()
                    {
                        return Err(CONFLICT);
                    }
                    let evidence = evidence.ok_or(PENDING)?;
                    self.ready(state, session, &evidence, now).await?;
                    let (row, _) = evidence.node.payment_status(self, state, now)?;
                    if !signing::settled(&signer, &row).await? {
                        return Err(PENDING);
                    }
                    let t = self.current(&id)?;
                    signer
                        .authorize_cancellation(t.terms.payment_hash)
                        .await
                        .map_err(|_| CONFLICT)?;
                    t.status = Status::Failed;
                    t.balanced = true;
                    self.point.advance(ChannelReady, None)?;
                    return Ok(Value::Null);
                }
                t.update(state, &signer, &result, now).await?;
                // An unavailable chain or monitor must not hide a held invoice.
                // Status alone can never sign, release a preimage or move value.
                let Some(evidence) = evidence else {
                    return Ok(Value::Null);
                };
                let (mut row, status) = evidence.node.payment_status(self, state, now)?;
                let live = evidence.chain.payment_cell(self)?;
                if matches!(
                    self.point.problem,
                    Some(Problem::Recoverable(
                        Reason::UnknownOutcome | Reason::SignerUnavailable
                    ))
                ) {
                    self.point.advance(ChannelReady, None)?;
                }
                let t = self.current(&id)?;
                if matches!(t.melt, Some(MeltHandoff::Reserved))
                    && (t.status != Status::Failed
                        || !matches!(status.status, ChannelSigningStatus::NoSignatureRequired))
                {
                    return Err(PENDING);
                }
                if !matches!(status.status, ChannelSigningStatus::NoSignatureRequired) {
                    t.authorize_refund(&signer, &row, &status.status, balances)
                        .await?;
                    t.check_row(&row)?;
                    let signature = t.sign(session, status, now).await?;
                    return Ok(json!({"signature":signature}));
                }
                t.check_row(&row)?;
                if t.status == Status::Received {
                    return t.release(&signer, &row, live, evidence.median, now).await;
                }
                row.pending_tlcs.retain(|tlc| !t.refunded(tlc));
                if matches!(t.status, Status::Success | Status::Paid | Status::Failed)
                    && observation::clear(&row)
                {
                    let expected = if t.status == Status::Failed {
                        balances
                    } else {
                        t.after(balances)?
                    };
                    if (row.local_balance, row.remote_balance) == expected
                        && signing::settled(&signer, &row).await?
                    {
                        t.balanced = true;
                        self.point.advance(ChannelReady, None)?;
                    }
                }
                Ok(Value::Null)
            }
            Command::Finish { id, prepared } => {
                let withdrawn = self.point.stage == Closed
                    && self
                        .evidence
                        .as_ref()
                        .is_some_and(|e| e.get("wallet_rusd").is_some());
                let t = self.current(&id)?;
                if !(t.balanced || withdrawn) || t.prepared.as_ref() != Some(&prepared) {
                    return Err(CONFLICT);
                }
                t.finished = true;
                t.secret.zeroize();
                t.envelope.zeroize();
                Ok(Value::Null)
            }
        }
    }
}
