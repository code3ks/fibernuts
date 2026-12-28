use super::{decode_rpc, Opening, Result, State, Transaction, CONFLICT, INVALID};
use fiber_json_types::{
    ChannelSigningStatus, ChannelSigningTransition, GetChannelSigningStatusResult,
    SubmitChannelSignatureParams,
};
use fiber_lsp_sdk::{HostedSession, ProcessOutcome, SubmitParams};
use fiber_types::blake2b_hash_with_salt;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

/// Installed only alongside a locally verified SDK funding binding. A network
/// message cannot create this authority or select an unbound pending signer.
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct BoundOpening {
    pub terms: Opening,
    pub outpoint: String,
    pub lanes: [Option<Review>; 2],
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Review {
    request: [u8; 32],
    envelope: [u8; 32],
    #[serde(default, skip_serializing_if = "Option::is_none")]
    commitment: Option<[u8; 32]>,
    approval: String,
    response: Option<SubmitChannelSignatureParams>,
}

const REMOTE: usize = 0;
const LOCAL: usize = 1;

impl BoundOpening {
    pub(super) fn local_signed(&self) -> bool {
        self.lanes[LOCAL]
            .as_ref()
            .is_some_and(|r| r.response.is_some())
    }

    pub(super) fn remote_started(&self) -> bool {
        self.lanes[REMOTE].is_some()
    }

    pub(super) fn both_signed(&self) -> bool {
        self.lanes.iter().all(|lane| {
            lane.as_ref()
                .is_some_and(|review| review.response.is_some())
        })
    }

    pub(super) fn unresolved(&self) -> bool {
        self.lanes.iter().any(Option::is_some)
    }
}

// Only the first private-channel commitment in each direction belongs to the
// opening. Later TLCs, revocations and closes need separate authorizations.
pub(super) async fn process(
    state: &mut State,
    session: &mut HostedSession<Transaction>,
    raw: &str,
    confirmation: Option<&str>,
    now: u64,
) -> Result<Value> {
    let wire: GetChannelSigningStatusResult = decode_rpc(raw)?;
    let channel = wire.channel_id;
    if let Some(record) = &state.channel {
        record.require_signing(channel)?;
    }
    let bound = state
        .bound
        .get_mut(&hex::encode(channel.0))
        .ok_or(CONFLICT)?;
    let terms = state
        .channel
        .as_ref()
        .map(|journal| journal.authorized_terms())
        .unwrap_or_else(|| bound.terms.clone());
    terms.check(session.tenant_id().as_str(), state.provider, now)?;
    let ChannelSigningStatus::SignatureRequired {
        request_id,
        transition,
        content,
        settlement: Some(settlement),
        ..
    } = &wire.status
    else {
        return Err(INVALID);
    };
    let lane = match transition {
        ChannelSigningTransition::SendCommitmentSigned => REMOTE,
        ChannelSigningTransition::CompleteReceivedCommitment => LOCAL,
        _ => return Err(INVALID),
    };
    // An externally funded opener receives the peer commitment first. Never go
    // backwards once the other lane has begun, including after a restart.
    if (lane == REMOTE && !bound.local_signed()) || (lane == LOCAL && bound.remote_started()) {
        return Err(CONFLICT);
    }
    if content.v2.as_ref().is_none_or(|v| v.channel_id != channel)
        || !settlement.tlcs.is_empty()
        || settlement.for_remote != (lane == REMOTE)
        || settlement.local_amount.to_string() != bound.terms.amount
    {
        return Err(INVALID);
    }
    let request = request_id.0;
    let canonical = serde_json::to_vec(&(&state.profile, &bound.terms, &bound.outpoint, &wire))
        .map_err(|_| INVALID)?;
    let envelope = blake2b_hash_with_salt(&canonical, b"fibernuts-opening-review/v1");
    if bound.lanes[1 - lane]
        .as_ref()
        .is_some_and(|other| other.request == request)
    {
        return Err(CONFLICT);
    }
    let summary = |approval: &str, signed: bool| {
        json!({
            "approval": approval, "terms": terms, "signed": signed,
            "channel": channel, "request": request_id, "transition": transition, "outpoint": bound.outpoint,
        })
    };
    // A reconnect may rotate the request and nonce before confirmation.
    // Bind every economic and identity field independently of that allocation.
    let intent = serde_json::to_vec(&(
        channel,
        transition,
        settlement,
        &content.slot,
        &content.commitment_counter,
        &content.key_agg_ctx,
        &content.content,
        &content.v2.as_ref().ok_or(INVALID)?.owner,
    ))
    .map_err(|_| INVALID)?;
    let intent = blake2b_hash_with_salt(&intent, b"fibernuts-opening-intent/v1");
    let entry = &mut bound.lanes[lane];
    if entry.as_ref().is_some_and(|saved| {
        saved.request != request
            && confirmation.is_none()
            && saved.response.is_none()
            && saved.commitment == Some(intent)
    }) {
        // The SDK must independently approve this fresh request below. The
        // previous approval cannot confirm it, even when amounts are identical.
        *entry = None;
    }
    if let Some(saved) = entry.as_ref() {
        if saved.request != request
            || saved.envelope != envelope
            || confirmation.is_some_and(|value| value != saved.approval)
        {
            return Err(CONFLICT);
        }
        if let Some(response) = &saved.response {
            // A lost acknowledgement only permits the original bytes for the
            // identical outstanding request. Never allocate a second nonce.
            return if confirmation.is_some() {
                serde_json::to_value(response).map_err(|_| CONFLICT)
            } else {
                Ok(summary(&saved.approval, true))
            };
        }
    } else if confirmation.is_some() {
        return Err(CONFLICT);
    }
    let ProcessOutcome::NeedConfirmation(pending) = session
        .handle_channel_status(channel.into(), wire.status.clone(), now)
        .await
        .map_err(|_| INVALID)?
    else {
        return Err(INVALID);
    };
    let commitment = pending.prepared.commitment_review().ok_or(INVALID)?;
    let review = pending.prepared.review();
    if commitment.version != 1
        || commitment.has_outbound_changes
        || !review.warnings.is_empty()
        || commitment.for_remote != (lane == REMOTE)
        || commitment.local_amount.to_string() != bound.terms.amount
        || commitment.previous_local_amount != commitment.local_amount
        || commitment.remote_amount != settlement.remote_amount
    {
        return Err(INVALID);
    }
    let mut input = [0u8; 64];
    input[..32].copy_from_slice(&envelope);
    input[32..].copy_from_slice(&review.content_hash);
    let approval = hex::encode(blake2b_hash_with_salt(&input, b"fibernuts-approval/v1"));
    let saved = entry.get_or_insert_with(|| Review {
        request,
        envelope,
        commitment: Some(intent),
        approval: approval.clone(),
        response: None,
    });
    if saved.approval != approval {
        return Err(CONFLICT);
    }
    if confirmation.is_none() {
        return Ok(summary(&approval, false));
    }
    let SubmitParams::Channel(response) =
        session.confirm(pending, now).await.map_err(|_| CONFLICT)?
    else {
        return Err(CONFLICT);
    };
    if response.channel_id != channel || response.request_id.0 != request {
        return Err(CONFLICT);
    }
    if !session
        .channel_signer(channel.into())
        .await
        .map_err(|_| CONFLICT)?
        .has_verified_opening_exit()
        .await
        .map_err(|_| CONFLICT)?
    {
        return Err(CONFLICT);
    }
    let reply = serde_json::to_value(&response).map_err(|_| CONFLICT)?;
    saved.response = Some(response);
    Ok(reply)
}
