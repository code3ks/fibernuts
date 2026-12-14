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
    approval: String,
    response: Option<SubmitChannelSignatureParams>,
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
    let bound = state
        .bound
        .get_mut(&hex::encode(channel.0))
        .ok_or(CONFLICT)?;
    bound
        .terms
        .check(session.tenant_id().as_str(), state.provider, now)?;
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
        ChannelSigningTransition::SendCommitmentSigned => 0,
        ChannelSigningTransition::CompleteReceivedCommitment => 1,
        _ => return Err(INVALID),
    };
    if content.v2.as_ref().is_none_or(|v| v.channel_id != channel)
        || !settlement.tlcs.is_empty()
        || settlement.for_remote != (lane == 0)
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
            "approval": approval, "terms": bound.terms, "signed": signed,
            "channel": channel, "request": request_id, "transition": transition, "outpoint": bound.outpoint,
        })
    };
    let entry = &mut bound.lanes[lane];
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
        || commitment.for_remote != (lane == 0)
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
    let reply = serde_json::to_value(&response).map_err(|_| CONFLICT)?;
    saved.response = Some(response);
    Ok(reply)
}
