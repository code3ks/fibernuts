#![forbid(unsafe_code)]

mod signing;
mod store;
#[cfg(test)]
mod tests;

use fiber_json_types::{ChannelState, ListChannelsResult, RegisterLspTenantResult};
use fiber_lsp_sdk::{
    json::open_material_to_rpc, HostedSession, HostedSessionState, RootKey, RootSigner,
    SigningPolicy,
};
use fiber_types::Pubkey;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use store::{Records, Transaction};
#[cfg(target_arch = "wasm32")]
use wasm_bindgen::prelude::*;
use zeroize::{Zeroize, Zeroizing};

const VERSION: &str = "1:b6f722f5a5459f56bc253547a713de69e4443b02";
const INVALID: &str = "Invalid signer request";
const CONFLICT: &str = "Signer state conflict";
const EXPIRED: &str = "Credential expired";
type Result<T> = std::result::Result<T, &'static str>;

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct State {
    version: String,
    profile: String,
    provider: Pubkey,
    root: [u8; 32],
    invoice: Option<Pubkey>,
    attempt: Option<(String, u64)>,
    session: HostedSessionState,
    records: Records,
    opening: Option<Opening>,
    bound: std::collections::BTreeMap<String, signing::BoundOpening>,
}

const PUDGE: &str = "0x10639e0895502b5688a6be8cf69460d76541bfa4821629d86d62ba0aae3f9606";
const RUSD_CODE: &str = "0x1142755a044bf2ee358cba9f2da187ce928c91cd4dc8692ded0337efa677d21a";
const RUSD_ARGS: &str = "0x878fcc6f1f08d48e87bb1c3b3d5083f23f8a39c5d5c764f253b55b998526439b";

#[derive(Serialize, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
struct Opening {
    operation: String,
    tenant: String,
    chain: String,
    asset: Value,
    counterparty: String,
    amount: String,
    expires: u64,
}

impl Opening {
    fn check(&self, tenant: &str, node: Pubkey, now: u64) -> Result<()> {
        let amount = self.amount.parse::<u128>().map_err(|_| INVALID)?;
        if !canonical_hex(&self.operation, 32)
            || self.tenant != tenant
            || self.chain != PUDGE
            || self.asset != json!({"codeHash":RUSD_CODE,"hashType":"type","args":RUSD_ARGS})
            || self.counterparty != hex::encode(node.0)
            || amount == 0
            || self.amount != amount.to_string()
            || self.expires <= now
            || self.expires > 9_007_199_254_740_991
        {
            return Err(INVALID);
        }
        Ok(())
    }
}

impl Drop for State {
    fn drop(&mut self) {
        self.root.zeroize();
        self.session.tenant_token.zeroize();
    }
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
enum Command {
    Create,
    Inspect,
    Begin,
    Finish { id: String, result: String },
    Clear,
    Access,
    Channels { result: String },
    Allocate { intent: Opening },
    Review { status: String },
    Confirm { status: String, approval: String },
}

// The browser vault seals and commits the complete write set before releasing any output.
#[cfg_attr(target_arch = "wasm32", wasm_bindgen)]
pub struct Transition {
    private: Zeroizing<Vec<u8>>,
    reply: Zeroizing<String>,
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen)]
impl Transition {
    pub fn take_state(&mut self) -> Vec<u8> {
        std::mem::take(&mut self.private)
    }

    pub fn take_reply(&mut self) -> String {
        std::mem::take(&mut self.reply)
    }
}

fn canonical_hex(s: &str, length: usize) -> bool {
    s.len() == length
        && s.bytes()
            .all(|v| v.is_ascii_hexdigit() && !v.is_ascii_uppercase())
}

fn decode_rpc<T: serde::de::DeserializeOwned + Serialize>(raw: &str) -> Result<T> {
    // Typed deserialization rejects duplicate fields. Round-trip checks catch extra
    // fields, missing defaults and noncanonical RC2 quantities.
    let reply: T = serde_json::from_str(raw).map_err(|_| INVALID)?;
    let wire: Value = serde_json::from_str(raw).map_err(|_| INVALID)?;
    if serde_json::to_value(&reply).map_err(|_| INVALID)? != wire {
        return Err(INVALID);
    }
    Ok(reply)
}

fn asset_script() -> Value {
    json!({"code_hash": RUSD_CODE, "hash_type": "type", "args": RUSD_ARGS})
}

fn channels(state: &State, raw: &str) -> Result<Value> {
    let list: ListChannelsResult = decode_rpc(raw)?;
    let mut ids = std::collections::BTreeSet::new();
    for row in list.channels {
        let id = hex::encode(row.channel_id.0);
        let bound = state.bound.get(&id).ok_or(CONFLICT)?;
        if !ids.insert(format!("0x{id}"))
            || row.pubkey.0 != state.provider.0
            || row.is_public
            || row.channel_features.0 != 1
            || matches!(row.state, ChannelState::Stale)
            || json!(row.funding_udt_type_script) != asset_script()
            || json!(row)["channel_outpoint"] != bound.outpoint
        {
            return Err(CONFLICT);
        }
    }
    Ok(json!(ids))
}

fn finish(
    state: &mut State,
    session: &mut HostedSession<Transaction>,
    id: String,
    raw: &str,
    now: u64,
) -> Result<()> {
    let Some((current, at)) = &state.attempt else {
        return Err(CONFLICT);
    };
    if *current != id || now < *at || now - at > 300_000 {
        return Err(CONFLICT);
    }
    let reply: RegisterLspTenantResult = decode_rpc(raw)?;
    let tenant = &reply.tenant;
    let invoice = Pubkey::try_from(tenant.invoice_pubkey).map_err(|_| INVALID)?;
    let mut seen = std::collections::BTreeSet::new();
    let token = reply.access_token.trim_end_matches('=');
    if tenant.tenant_id != session.tenant_id().as_str()
        || tenant.root_signer_pubkey.map(|k| k.0) != Some(session.identity_public_key().serialize())
        || state.invoice.is_some_and(|key| key != invoice)
        || tenant.channels.iter().any(|c| {
            session.binding(c.channel_id.into()).is_none()
                || !seen.insert(c.channel_id.0)
                || json!(c.funding_udt_type_script) != asset_script()
        })
        || reply.expires_at_ms <= now
        || reply.expires_at_ms > 9_007_199_254_740_991
        || !(1..=16384).contains(&reply.access_token.len())
        || token.is_empty()
        || reply.access_token.len() - token.len() > 2
        || !token
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-_".contains(&b))
    {
        return Err(INVALID);
    }
    session.finish_registration(reply).map_err(|_| INVALID)?;
    state.attempt = None;
    state.invoice = Some(invoice);
    Ok(())
}

fn info(state: &State, session: &HostedSession<Transaction>) -> Value {
    json!({
        "root": session.identity_public_key().to_string(),
        "tenant": session.tenant_id().as_str(),
        "invoice": state.invoice,
        "expires": session.state().token_expires_at_ms,
        "registering": state.attempt.is_some(),
        "pending": state.opening,
        "channels": state.bound.keys().map(|id| format!("0x{id}")).collect::<Vec<_>>(),
        "unresolved": state.bound.values().any(|binding| binding.lanes.iter().any(Option::is_some)),
    })
}

async fn execute(
    state: &mut State,
    mut session: HostedSession<Transaction>,
    command: Command,
    now: u64,
) -> Result<Value> {
    let reply = match command {
        Command::Create | Command::Inspect => info(state, &session),
        Command::Begin => {
            let mut request = [0; 32];
            getrandom::fill(&mut request).map_err(|_| CONFLICT)?;
            let params = session
                .begin_registration(state.provider, request.into(), now)
                .map_err(|_| INVALID)?;
            state.attempt = Some((format!("0x{}", hex::encode(request)), now));
            serde_json::to_value(params).map_err(|_| INVALID)?
        }
        Command::Finish { id, result } => {
            finish(state, &mut session, id, &result, now)?;
            info(state, &session)
        }
        Command::Clear => {
            let mut saved = session.state().clone();
            saved.tenant_token.zeroize();
            saved.token_expires_at_ms = None;
            session = session.with_state(saved);
            state.attempt = None;
            info(state, &session)
        }
        Command::Access
        | Command::Channels { .. }
        | Command::Allocate { .. }
        | Command::Review { .. }
        | Command::Confirm { .. }
            if state.attempt.is_some() || session.is_token_near_expiry(now, 0) =>
        {
            return Err(EXPIRED);
        }
        Command::Access => json!(session.tenant_token().ok_or(EXPIRED)?),
        Command::Channels { result } => channels(state, &result)?,
        Command::Review { status } => {
            signing::process(state, &mut session, &status, None, now).await?
        }
        Command::Confirm { status, approval } => {
            signing::process(state, &mut session, &status, Some(&approval), now).await?
        }
        Command::Allocate { intent } => {
            intent.check(session.tenant_id().as_str(), state.provider, now)?;
            if state.opening.as_ref().is_some_and(|old| *old != intent) {
                return Err(CONFLICT);
            }
            let material = session
                .allocate_pending_channel()
                .await
                .map_err(|_| CONFLICT)?;
            state.opening = Some(intent);
            serde_json::to_value(open_material_to_rpc(&material)).map_err(|_| INVALID)?
        }
    };
    state.session = session.state().clone();
    Ok(reply)
}

async fn run(
    private: &[u8],
    profile: &str,
    public_node: &str,
    command: &str,
    now: u64,
) -> Result<Transition> {
    let command: Command = serde_json::from_str(command).map_err(|_| INVALID)?;
    let key = hex::decode(public_node).map_err(|_| INVALID)?;
    if !canonical_hex(profile, 64) || key.len() != 33 || now == 0 {
        return Err(INVALID);
    }
    let provider = Pubkey::from_slice(&key).map_err(|_| INVALID)?;
    let (mut state, store, root) = if matches!(command, Command::Create) {
        if !private.is_empty() {
            return Err(CONFLICT);
        }
        let store = Transaction::default();
        let created = RootSigner::create_random(store.clone())
            .await
            .map_err(|_| CONFLICT)?;
        let state = State {
            version: VERSION.into(),
            profile: profile.into(),
            provider,
            root: created.root_key_backup.expose_secret(),
            invoice: None,
            attempt: None,
            session: HostedSessionState::default(),
            records: Records::default(),
            opening: None,
            bound: Default::default(),
        };
        (state, store, created.root_signer)
    } else {
        let mut state: State = serde_json::from_slice(private).map_err(|_| CONFLICT)?;
        if state.version != VERSION
            || state.profile != profile
            || state.provider != provider
            || state.opening.is_some() != state.session.pending.is_some()
            || state.bound.len() != state.session.bindings.len()
            || state
                .session
                .bindings
                .keys()
                .any(|id| !state.bound.contains_key(&hex::encode(id.as_ref())))
        {
            return Err(CONFLICT);
        }
        let store = Transaction::start(std::mem::take(&mut state.records));
        let key = RootKey::import(state.root).map_err(|_| CONFLICT)?;
        let root = RootSigner::open(key, store.clone())
            .await
            .map_err(|_| CONFLICT)?;
        for channel in state
            .session
            .bindings
            .values()
            .chain(state.session.pending.iter())
        {
            root.open_channel(*channel).await.map_err(|_| CONFLICT)?;
        }
        (state, store, root)
    };
    let session = HostedSession::new(root)
        .with_policy(SigningPolicy::Manual)
        .with_state(std::mem::take(&mut state.session));
    let reply = execute(&mut state, session, command, now).await?;
    state.records = store.finish()?;
    Ok(Transition {
        private: Zeroizing::new(serde_json::to_vec(&state).map_err(|_| CONFLICT)?),
        reply: Zeroizing::new(reply.to_string()),
    })
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen)]
pub async fn transition(
    private: Vec<u8>,
    profile: String,
    provider: String,
    command: String,
    now_ms: u64,
) -> std::result::Result<Transition, String> {
    run(
        &Zeroizing::new(private),
        &profile,
        &provider,
        &command,
        now_ms,
    )
    .await
    .map_err(str::to_owned)
}
