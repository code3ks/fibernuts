//! One unresolved payment per channel. The vault commits the authorization,
//! SDK transitions and exact signing replies together, before returning them.
mod invoice;
mod signing;

use super::*;
use fiber_json_types::{
    Channel, ChannelSigningStatus, Htlc, OutboundTlcStatus, SubmitChannelSignatureParams, TlcStatus,
};
use fiber_lsp_sdk::{ChannelSigner, PaymentAuthorization};
use fiber_types::Pubkey;
use invoice::Quote;
use zeroize::Zeroize;

type Session = HostedSession<Transaction>;
type Signer = ChannelSigner<Transaction>;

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
    accepted: Option<(u64, u64)>,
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
            "signedUpdates":self.signatures.len(),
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

    fn matches_tlc(&self, t: &Htlc) -> bool {
        t.payment_hash == self.terms.payment_hash.into()
            && t.amount == self.terms.amount
            && self.accepted.is_none_or(|id| id == (t.id, t.expiry))
            && self.terms.inbound == matches!(t.status, TlcStatus::Inbound(_))
            && t.expiry <= self.terms.max_tlc_expiry_ms
            && t.forwarding_channel_id.is_none()
            && t.forwarding_tlc_id.is_none()
    }

    fn check_row(&self, row: &Channel) -> Result<()> {
        if row.pending_tlcs.len() > 1 || row.pending_tlcs.iter().any(|t| !self.matches_tlc(t)) {
            return Err(CONFLICT);
        }
        Ok(())
    }

    fn refunded(&self, t: &Htlc) -> bool {
        self.status == Status::Failed
            && self.accepted.is_some()
            && !self.released
            && matches!(
                t.status,
                TlcStatus::Outbound(OutboundTlcStatus::RemoveAckConfirmed)
            )
            && self.matches_tlc(t)
    }

    async fn update(&mut self, state: &State, signer: &Signer, raw: &str, now: u64) -> Result<()> {
        use fiber_json_types::PaymentStatus;
        let hash = self.terms.payment_hash;
        let next = if self.terms.inbound {
            self.receive(state, raw, false, now)?
        } else {
            let r = self.result(raw)?;
            if r.status != PaymentStatus::Failed && r.fee != self.fee() {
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
            || matches!(
                (self.status, next),
                (Status::Inflight, Status::Created) | (Status::Received, Status::Open)
            )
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
        self.transfers.last().map(Transfer::view)
    }

    pub(super) fn payment_pending(&self) -> bool {
        self.transfers.last().is_some_and(|t| !t.finished)
    }

    pub(super) fn unsettled_payment(&self) -> bool {
        self.transfers
            .last()
            .is_some_and(|t| t.prepared.is_some() && !t.balanced)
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
                t.update(state, &signer, &result, now).await?;
                // An unavailable chain or monitor must not hide a held invoice.
                // Status alone can never sign, release a preimage or move value.
                let Some(evidence) = evidence else {
                    return Ok(Value::Null);
                };
                let (mut row, status) = evidence.node.payment_status(self, state, now)?;
                let live = evidence.chain.payment_cell(self)?;
                let t = self.current(&id)?;
                t.check_row(&row)?;
                if !matches!(status.status, ChannelSigningStatus::NoSignatureRequired) {
                    t.authorize_refund(&signer, &row, &status.status, balances)
                        .await?;
                    let signature = t.sign(session, status, now).await?;
                    return Ok(json!({"signature":signature}));
                }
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
                let t = self.current(&id)?;
                if !t.balanced || t.prepared.as_ref() != Some(&prepared) {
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
