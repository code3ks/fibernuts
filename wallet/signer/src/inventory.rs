use super::{asset_script, signing::BoundOpening, Result, State, Transaction, CONFLICT, INVALID};
use fiber_json_types::{
    Channel, ChannelSigningTransition, ChannelState, ListChannelsResult, NegotiatingFundingFlags,
    SigningCommitmentFlags,
};
use fiber_lsp_sdk::HostedSession;
use serde_json::{json, Value};
use std::collections::BTreeMap;

const PEER_SIGNED: ChannelState = ChannelState::SigningCommitment(SigningCommitmentFlags(
    SigningCommitmentFlags::THEIR_COMMITMENT_SIGNED_SENT,
));
const EXTERNAL: ChannelState = ChannelState::NegotiatingFunding(NegotiatingFundingFlags(
    NegotiatingFundingFlags::AWAITING_EXTERNAL_FUNDING,
));

fn decode(raw: &str) -> Result<BTreeMap<String, Channel>> {
    let mut list: ListChannelsResult = serde_json::from_str(raw).map_err(|_| INVALID)?;
    let wire: Value = serde_json::from_str(raw).map_err(|_| INVALID)?;
    let rows = wire["channels"].as_array().ok_or(INVALID)?;
    for (channel, row) in list.channels.iter_mut().zip(rows) {
        // RC2 emits the composite COMMITMENT_SIGNED_SENT label when either bit
        // is set, but parsing that label sets both bits. Accept only the exact
        // SDK encoding of the peer-only state before the strict round trip.
        if row["state"] == json!(PEER_SIGNED) {
            channel.state = PEER_SIGNED;
        }
    }
    if serde_json::to_value(&list).map_err(|_| INVALID)? != wire {
        return Err(INVALID);
    }
    let mut by_id = BTreeMap::new();
    for row in list.channels {
        if by_id.insert(hex::encode(row.channel_id.0), row).is_some() {
            return Err(CONFLICT);
        }
    }
    Ok(by_id)
}

async fn opening_transition(
    session: &HostedSession<Transaction>,
    bound: &BoundOpening,
    row: &Channel,
) -> Result<Option<ChannelSigningTransition>> {
    if row.local_balance.to_string() != bound.terms.amount
        || row.received_tlc_balance != 0
        || row.offered_tlc_balance != 0
        || !row.pending_tlcs.is_empty()
        || row.failure_detail.is_some()
        || row.shutdown_transaction_hash.is_some()
    {
        return Ok(None);
    }
    if row.state == EXTERNAL
        && row.latest_commitment_transaction_hash.is_none()
        && !bound.remote_started()
    {
        return Ok(Some(ChannelSigningTransition::CompleteReceivedCommitment));
    }
    if row.state == PEER_SIGNED && bound.local_signed() {
        let signer = session
            .channel_signer(row.channel_id.into())
            .await
            .map_err(|_| CONFLICT)?;
        let records = signer.recovery_records().await.map_err(|_| CONFLICT)?;
        if records.iter().any(|record| {
            let reference = &record.reference;
            !reference.for_remote
                && reference.version == 1
                && record.complete_signature.is_some()
                && row.latest_commitment_transaction_hash == Some(reference.tx_hash.into())
        }) {
            return Ok(Some(ChannelSigningTransition::SendCommitmentSigned));
        }
    }
    Ok(None)
}

pub(super) async fn check(
    state: &State,
    session: &HostedSession<Transaction>,
    all: &str,
    pending: &str,
    requested: Option<&str>,
) -> Result<Value> {
    let rows = decode(all)?;
    let mut openings = decode(pending)?;
    if rows.len() != state.bound.len() {
        return Err(CONFLICT);
    }
    let mut ready = true;
    let mut opening = None;
    for (id, row) in rows {
        let bound = state.bound.get(&id).ok_or(CONFLICT)?;
        if row.pubkey.0 != state.provider.0
            || row.is_public
            || row.is_acceptor
            || row.is_one_way
            || row.channel_features.0 != 1
            || json!(row.funding_udt_type_script) != asset_script()
            || json!(row)["channel_outpoint"] != bound.outpoint
        {
            return Err(CONFLICT);
        }
        // Never combine incomplete or contradictory snapshots to infer readiness.
        if row.state.is_pending() {
            let other = openings.remove(&id).ok_or(CONFLICT)?;
            if json!(other) != json!(row) {
                return Err(CONFLICT);
            }
        }
        if requested.and_then(|id| id.strip_prefix("0x")) == Some(id.as_str()) {
            if let Some(transition) = opening_transition(session, bound, &row).await? {
                opening = Some(json!({
                    "transition": transition, "remoteAmount":format!("0x{:x}", row.remote_balance),
                }));
            }
        } else if row.state != ChannelState::ChannelReady
            || row.failure_detail.is_some()
            || row.shutdown_transaction_hash.is_some()
            || bound.unresolved()
        {
            ready = false;
        }
    }
    if !openings.is_empty() {
        return Err(CONFLICT);
    }
    Ok(json!({"ready":ready,"opening":opening}))
}
