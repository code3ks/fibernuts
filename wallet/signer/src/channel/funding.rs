use super::*;
use crate::asset_script;
use ckb_jsonrpc_types::{CellDep, CellOutput, JsonBytes, OutPoint, Script};
use ckb_types::{packed, prelude::*};
use fiber_json_types::{OpenChannelWithExternalFundingParams as Request, SettlementData};
use fiber_lsp_sdk::{
    FundingVerifier, HostedSessionState, OpeningNetwork, OpeningPersistence, SessionError,
    TenantOpeningRpc,
};
use std::collections::HashSet;

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Policy {
    pub wallet: Script,
    pub shutdown: Script,
    pub peer: Script,
    pub funding_lock: Script,
    pub commitment_lock: Script,
    pub wallet_deps: Vec<CellDep>,
    pub funding_deps: Vec<CellDep>,
    pub commitment_cell_deps: usize,
    pub epoch_duration_ms: u64,
    pub minimum_shutdown_fee: u64,
    pub commitment_delay_epoch: u64,
    pub commitment_fee_rate: u64,
    pub funding_fee_rate: u64,
    pub max_fee: u64,
    pub max_reserve: u64,
    pub max_close_fee: u64,
    pub max_close_fee_rate: u64,
    pub confirmations: u64,
}

impl Policy {
    pub(super) fn check(&self) -> Result<()> {
        if !self.funding_lock.args.is_empty()
            || !self.commitment_lock.args.is_empty()
            || self.wallet == self.peer
            || self.shutdown == self.peer
            || self.funding_lock == self.commitment_lock
            || self.wallet.args.is_empty()
            || self.shutdown.args.is_empty()
            || self.peer.args.is_empty()
            || !(1..=64).contains(&self.commitment_cell_deps)
            || self.funding_deps.is_empty()
            || self.funding_deps.len() > 64
            || self
                .wallet_deps
                .iter()
                .any(|dep| !self.funding_deps.contains(dep))
            || self.wallet_deps.iter().collect::<HashSet<_>>().len() != self.wallet_deps.len()
            || self
                .funding_deps
                .iter()
                .map(|d| &d.out_point)
                .collect::<HashSet<_>>()
                .len()
                != self.funding_deps.len()
            || [
                self.confirmations,
                self.epoch_duration_ms,
                self.minimum_shutdown_fee,
                self.funding_fee_rate,
                self.commitment_delay_epoch,
                self.commitment_fee_rate,
                self.max_fee,
                self.max_reserve,
                self.max_close_fee,
                self.max_close_fee_rate,
            ]
            .iter()
            .any(|v| *v == 0 || *v > MAX_REVISION)
            || self.max_close_fee >= self.max_reserve
        {
            return Err(INVALID);
        }
        let epoch = ckb_types::core::EpochNumberWithFraction::from_full_value_unchecked(
            self.commitment_delay_epoch,
        );
        if !epoch.is_well_formed() || epoch.number() == 0 {
            return Err(INVALID);
        }
        Ok(())
    }

    fn network(&self) -> OpeningNetwork {
        OpeningNetwork {
            funding_lock: self.funding_lock.clone().into(),
            commitment_lock: self.commitment_lock.clone().into(),
            commitment_cell_deps: self.commitment_cell_deps,
            epoch_duration_ms: self.epoch_duration_ms,
            minimum_shutdown_fee: self.minimum_shutdown_fee,
        }
    }
}

#[derive(Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub(crate) struct Input {
    pub out_point: OutPoint,
    pub output: CellOutput,
    pub data: JsonBytes,
}

pub(super) fn hash(tx: &FundingTx) -> Hash256 {
    let packed: packed::Transaction = tx.clone().into();
    Hash256(packed.calc_tx_hash().unpack())
}

pub(super) fn binding(proposal: &Proposal) -> Binding {
    Binding {
        channel_id: proposal.channel_id,
        funding_tx_hash: hash(&proposal.unsigned_funding_tx),
    }
}

pub(super) fn outpoint(binding: Binding) -> String {
    format!("0x{}00000000", hex::encode(binding.funding_tx_hash.0))
}

pub(super) fn request(session: &HostedSession<Transaction>) -> Result<Request> {
    serde_json::from_slice(session.state().opening_request.as_deref().ok_or(CONFLICT)?)
        .map_err(|_| CONFLICT)
}

pub(super) fn amount(output: &CellOutput, data: &JsonBytes) -> Result<u128> {
    match &output.type_ {
        None if data.is_empty() => Ok(0),
        Some(asset) if json!(asset) == asset_script() => Ok(u128::from_le_bytes(
            data.as_bytes().try_into().map_err(|_| INVALID)?,
        )),
        _ => Err(INVALID),
    }
}

// RC2 uses a serialized WitnessArgs with a zeroed 65-byte lock. Its length
// prefix and field offsets are nonzero even though no one has signed it.
fn placeholder(witness: &JsonBytes) -> bool {
    witness.is_empty()
        || witness.as_bytes()
            == packed::WitnessArgs::new_builder()
                .lock(Some(ckb_types::bytes::Bytes::from_static(&[0; 65])).pack())
                .build()
                .as_slice()
}

// Verify the net contribution of each owner. V1 has no separate LSP fee or third-party outputs.
pub(super) fn verify_inputs(
    policy: &Policy,
    proposal: &Proposal,
    cells: &[Input],
) -> Result<Value> {
    let tx = &proposal.unsigned_funding_tx;
    let ctx = proposal.opening_context.as_ref().ok_or(INVALID)?;
    if cells.is_empty()
        || cells.len() != tx.inputs.len()
        || tx.outputs.len() != tx.outputs_data.len()
        || tx.outputs.is_empty()
        || !tx.header_deps.is_empty()
        || tx.version.value() != 0
        // RC2 assembles dependencies from a HashSet. Require each pin exactly
        // once here. check_signed freezes the returned order as raw bytes.
        || tx.cell_deps.len() != policy.funding_deps.len()
        || !policy.funding_deps.iter().all(|dep| tx.cell_deps.contains(dep))
        || cells[0].output.lock != policy.wallet
        || ctx.local_reserved_ckb_amount > policy.max_reserve
        || ctx.local_reserved_ckb_amount <= policy.max_close_fee
        || tx.witnesses.len() > tx.inputs.len()
        || tx.witnesses.first().is_some_and(|w| !placeholder(w))
    {
        return Err(INVALID);
    }
    let owner = |lock: &Script| {
        if lock == &policy.wallet {
            Ok(0usize)
        } else if lock == &policy.peer {
            Ok(1)
        } else {
            Err(INVALID)
        }
    };
    let mut capacity = [0u64; 2];
    let mut tokens = [0u128; 2];
    let mut seen = HashSet::new();
    for (index, (cell, input)) in cells.iter().zip(&tx.inputs).enumerate() {
        if cell.out_point != input.previous_output
            || input.since.value() != 0
            || !seen.insert(&cell.out_point)
        {
            return Err(INVALID);
        }
        let i = owner(&cell.output.lock)?;
        // One native wallet lock group signs at index zero. Do not ask it
        // to authorize extra witness data supplied by the counterparty.
        if i == 0 && index > 0 && tx.witnesses.get(index).is_some_and(|w| !w.is_empty()) {
            return Err(INVALID);
        }
        capacity[i] = capacity[i]
            .checked_add(cell.output.capacity.value())
            .ok_or(INVALID)?;
        tokens[i] = tokens[i]
            .checked_add(amount(&cell.output, &cell.data)?)
            .ok_or(INVALID)?;
    }
    let wallet_input = (capacity[0], tokens[0]);
    for (index, (output, data)) in tx.outputs.iter().zip(&tx.outputs_data).enumerate() {
        let packed: packed::CellOutput = output.clone().into();
        let bytes = ckb_types::core::Capacity::bytes(data.len()).map_err(|_| INVALID)?;
        if packed
            .occupied_capacity(bytes)
            .map_err(|_| INVALID)?
            .as_u64()
            > output.capacity.value()
        {
            return Err("Insufficient capacity");
        }
        if index == 0 {
            continue;
        }
        let i = owner(&output.lock)?;
        capacity[i] = capacity[i]
            .checked_sub(output.capacity.value())
            .ok_or(INVALID)?;
        tokens[i] = tokens[i]
            .checked_sub(amount(output, data)?)
            .ok_or(INVALID)?;
    }
    if tokens != [ctx.local_amount, ctx.remote_amount] {
        return Err("Insufficient RUSD");
    }
    let our_fee = capacity[0]
        .checked_sub(ctx.local_reserved_ckb_amount)
        .ok_or("Insufficient capacity")?;
    let peer_fee = capacity[1]
        .checked_sub(ctx.remote_reserved_ckb_amount)
        .ok_or("Insufficient capacity")?;
    let total_fee = our_fee.checked_add(peer_fee).ok_or(INVALID)?;
    if total_fee > policy.max_fee {
        return Err(INVALID);
    }
    Ok(json!({
        "rusd": tokens[0].to_string(), "change_rusd": (wallet_input.1 - tokens[0]).to_string(),
        "debit": capacity[0].to_string(), "change": (wallet_input.0 - capacity[0]).to_string(),
        "reserve": ctx.local_reserved_ckb_amount.to_string(), "wallet_fee": our_fee.to_string(),
        "funding_fee": total_fee.to_string(), "service_fee": "0",
    }))
}

// The SDK's save and RPC callbacks run inside one in-memory signer transaction.
// Stop at the first save, commit via IndexedDB, then replay only the frozen intent
// with its authenticated reply. No network callback can run before that commit.
const STAGED: &str = "Awaiting durable opening request";
struct Adapter<'a> {
    request: &'a Request,
    response: Option<&'a Proposal>,
    policy: &'a Policy,
    cells: &'a [Input],
}

fn invalid() -> SessionError {
    SessionError::Invalid(INVALID.into())
}

#[cfg_attr(target_arch = "wasm32", async_trait::async_trait(?Send))]
#[cfg_attr(not(target_arch = "wasm32"), async_trait::async_trait)]
impl OpeningPersistence for Adapter<'_> {
    async fn save_session(
        &self,
        state: &HostedSessionState,
    ) -> std::result::Result<(), SessionError> {
        if state.opening_request.as_ref()
            != Some(&serde_json::to_vec(self.request).map_err(|_| invalid())?)
        {
            return Err(invalid());
        }
        if self.response.is_none() {
            return Err(SessionError::Invalid(STAGED.into()));
        }
        Ok(())
    }
}

#[cfg_attr(target_arch = "wasm32", async_trait::async_trait(?Send))]
#[cfg_attr(not(target_arch = "wasm32"), async_trait::async_trait)]
impl TenantOpeningRpc for Adapter<'_> {
    async fn open_channel_with_external_funding(
        &self,
        _token: &str,
        params: Request,
    ) -> std::result::Result<Proposal, SessionError> {
        if json!(params) != json!(self.request) {
            return Err(invalid());
        }
        self.response.cloned().ok_or_else(invalid)
    }
}

#[cfg_attr(target_arch = "wasm32", async_trait::async_trait(?Send))]
#[cfg_attr(not(target_arch = "wasm32"), async_trait::async_trait)]
impl FundingVerifier for Adapter<'_> {
    async fn verify_funding(
        &self,
        _: &Request,
        result: &Proposal,
    ) -> std::result::Result<Vec<packed::OutPoint>, SessionError> {
        verify_inputs(self.policy, result, self.cells)
            .map_err(|s| SessionError::Invalid(s.into()))?;
        Ok(self
            .cells
            .iter()
            .map(|c| c.out_point.clone().into())
            .collect())
    }
}

impl Journal {
    pub(super) async fn prepare(
        &self,
        state: &mut State,
        session: &mut HostedSession<Transaction>,
    ) -> Result<()> {
        let material = session
            .allocate_pending_channel()
            .await
            .map_err(|_| CONFLICT)?;
        let p = &self.policy;
        let request = Request {
            pubkey: state.provider.into(),
            public: Some(false),
            funding_amount: self.terms.amount.parse().map_err(|_| INVALID)?,
            funding_udt_type_script: Some(
                serde_json::from_value(asset_script()).map_err(|_| INVALID)?,
            ),
            funding_lock_script: p.wallet.clone(),
            shutdown_script: p.shutdown.clone(),
            funding_lock_script_cell_deps: Some(p.wallet_deps.clone()),
            commitment_delay_epoch: Some(p.commitment_delay_epoch.into()),
            commitment_fee_rate: Some(p.commitment_fee_rate),
            funding_fee_rate: Some(p.funding_fee_rate),
            external_channel_signer: Some(fiber_lsp_sdk::json::open_material_to_rpc(&material)),
            tlc_expiry_delta: None,
            tlc_min_value: None,
            tlc_fee_proportional_millionths: None,
            max_tlc_value_in_flight: None,
            max_tlc_number_in_flight: None,
        };
        let adapter = Adapter {
            request: &request,
            response: None,
            policy: p,
            cells: &[],
        };
        let result = session
            .open_tenant_channel(request.clone(), &p.network(), &adapter, &adapter, &adapter)
            .await;
        if !matches!(result, Err(SessionError::Invalid(ref reason)) if reason == STAGED) {
            return Err(CONFLICT);
        }
        state.opening = Some(self.terms.clone());
        Ok(())
    }

    pub(super) async fn bind(
        &mut self,
        state: &mut State,
        session: &mut HostedSession<Transaction>,
        proposal: Proposal,
        cells: Vec<Input>,
    ) -> Result<()> {
        let request = request(session)?;
        let binding = binding(&proposal);
        let id = hex::encode(binding.channel_id.0);
        if state.opening.as_ref() != Some(&self.terms) || state.bound.contains_key(&id) {
            return Err(CONFLICT);
        }
        let adapter = Adapter {
            request: &request,
            response: Some(&proposal),
            policy: &self.policy,
            cells: &cells,
        };
        session
            .open_tenant_channel(
                request.clone(),
                &self.policy.network(),
                &adapter,
                &adapter,
                &adapter,
            )
            .await
            .map_err(|e| match e {
                SessionError::Invalid(s) if s == "Insufficient capacity" => "Insufficient capacity",
                SessionError::Invalid(s) if s == "Insufficient RUSD" => "Insufficient RUSD",
                _ => INVALID,
            })?;
        state.bound.insert(
            id,
            BoundOpening {
                terms: state.opening.take().ok_or(CONFLICT)?,
                outpoint: outpoint(binding),
                lanes: [None, None],
            },
        );
        self.inputs = cells;
        self.proposal = Some(proposal);
        self.point.binding = Some(binding);
        Ok(())
    }

    pub(super) async fn watch(&self, session: &HostedSession<Transaction>) -> Result<Value> {
        let proposal = self.proposal.as_ref().ok_or(CONFLICT)?;
        let ctx = proposal.opening_context.as_ref().ok_or(CONFLICT)?;
        let params = session
            .watch_channel_params(
                proposal.channel_id.into(),
                ctx.remote_funding_key.try_into().map_err(|_| INVALID)?,
                ctx.remote_settlement_key.try_into().map_err(|_| INVALID)?,
                request(session)?.funding_udt_type_script,
                SettlementData {
                    local_amount: ctx.local_amount,
                    remote_amount: ctx.remote_amount,
                    tlcs: vec![],
                },
                fiber_types::ChannelFeatures::V2,
            )
            .await
            .map_err(|_| CONFLICT)?;
        let mut value = json!(params);
        value
            .as_object_mut()
            .ok_or(CONFLICT)?
            .remove("local_settlement_key");
        Ok(value)
    }

    pub(super) fn check_signed(&self, signed: &FundingTx) -> Result<()> {
        let original = &self.proposal.as_ref().ok_or(CONFLICT)?.unsigned_funding_tx;
        let raw: packed::Transaction = original.clone().into();
        let returned: packed::Transaction = signed.clone().into();
        // V1 accepts one wallet lock group starting at input zero. Witnesses
        // outside its first slot must survive the wallet round trip byte for byte.
        if raw.raw().as_slice() != returned.raw().as_slice()
            || signed.witnesses.len() != original.witnesses.len().max(1)
            || signed
                .witnesses
                .iter()
                .skip(1)
                .ne(original.witnesses.iter().skip(1))
            || placeholder(&signed.witnesses[0])
            || signed.witnesses[0].as_bytes().iter().all(|b| *b == 0)
        {
            return Err(INVALID);
        }
        Ok(())
    }
}
