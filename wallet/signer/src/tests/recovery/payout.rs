//! Synthetic V2 settlement with the same key pair as the SDK opening fixture.
use super::*;
use fiber_types::{blake2b_hash_with_salt, settlement_data_to_witness, SettlementData};

pub(super) async fn withdraw(private: &[u8], row: &Value, observation: &Value, commitment: &Value) {
    let state: Value = serde_json::from_slice(private).unwrap();
    let j = &state["channel"];
    let local = &j["request"]["external_channel_signer"]["base_public_keys"]["tlc_base_key"];
    let remote = &j["proposal"]["opening_context"]["remote_settlement_key"];
    let mut balances = settlement_data_to_witness(
        &SettlementData {
            local_amount: 1_000_000,
            remote_amount: 0,
            tlcs: vec![],
        },
        false,
        serde_json::from_value(local.clone()).unwrap(),
        serde_json::from_value(remote.clone()).unwrap(),
    );
    let mut spend = commitment.clone();
    // The broadcaster resolves real dependencies after the V2 nonce exchange.
    spend["cell_deps"] = policy()["funding_deps"].clone();
    let mut view = observation.clone();
    view["live"] = Value::Null;
    view["spend"] = mined(&spend);
    let mut actor = row.clone();
    actor["shutdown_transaction_hash"] = view["spend"]["hash"].clone();
    actor["state"] = json!(ChannelState::Closed(CloseFlags(
        CloseFlags::UNCOOPERATIVE_LOCAL | CloseFlags::WAITING_ONCHAIN_SETTLEMENT
    )));
    let waiting = next(
        private,
        reconcile(&view, &node_view(private, &actor, false), false),
        "Closing",
    )
    .await;
    let original = &spend["outputs"][0];
    let prefix = hex::decode(&original["lock"]["args"].as_str().unwrap()[2..]).unwrap();
    let mut residual = original.clone();
    // The counterparty withdrew its zero-token share and its reserve first.
    balances[37..73].fill(0);
    let mut args = prefix[..36].to_vec();
    args.extend(&blake2b_hash_with_salt(&balances, &[])[..20]);
    args.extend([1, 1]);
    residual["lock"]["args"] = json!(format!("0x{}", hex::encode(args)));
    residual["capacity"] = json!(format!("0x{:x}", 18_000_000_000u64));
    let mut child = spend.clone();
    child["inputs"][0]["previous_output"]["tx_hash"] = view["spend"]["hash"].clone();
    child["inputs"][0]["since"] = json!("0xa000010000000001");
    child["outputs"][0] = residual.clone();
    let mut peer = residual.clone();
    peer["lock"] = policy()["peer"].clone();
    peer["capacity"] = json!(format!("0x{:x}", 18_199_998_000u64));
    child["outputs"].as_array_mut().unwrap().push(peer);
    child["outputs_data"]
        .as_array_mut()
        .unwrap()
        .push(json!(format!("0x{}", "00".repeat(16))));
    let child = mined(&child);
    let point = json!({"tx_hash":child["hash"],"index":"0x0"});
    let mut witness = 16u32.to_le_bytes().repeat(4);
    witness.push(1);
    witness.extend(balances);
    witness.push(0xfe);
    witness.extend([0; 66]);
    let mut tx = spend.clone();
    tx["inputs"][0]["previous_output"] = point.clone();
    tx["outputs"][0] = residual.clone();
    tx["outputs"][0]["lock"] = json!(ckb_jsonrpc_types::Script::default());
    tx["witnesses"] = json!([format!("0x{}", hex::encode(witness))]);
    let tower = json!({"channel_id":row["channel_id"],"status":{
        "type":"ExternalFundingRequired","request_id":format!("0x{}","a0".repeat(32)),
        "content":{"key_purpose":{"type":"Settlement"},"transaction":tx},
        "expires_at_ms":format!("0x{:x}",TIME+3000)}});
    let check = json!({"kind":"payout","tower":tower.to_string(),
        "chain":{"genesis":PUDGE,"spend":view["spend"],"child":child,
            "live":{"out_point":point,"output":residual,"data":tx["outputs_data"][0]},
            "mined_epoch":0x10000000003u64,"tip_epoch":0x10000000004u64,"median":TIME},
        "intent":{"kind":"review","fee_rate":1000,"cell_deps":tx["cell_deps"]}});
    for (path, bad) in [
        ("/chain/genesis", json!("other")),
        ("/chain/live/data", json!("0x")),
        ("/chain/child/confirmations", json!(3)),
        ("/chain/spend/transaction/outputs/0/capacity", json!("0x1")),
        ("/intent/fee_rate", json!(99999)),
        ("/intent/cell_deps", json!([])),
    ] {
        let mut attempt = check.clone();
        *attempt.pointer_mut(path).unwrap() = bad;
        assert!(act(&waiting.private, attempt).await.is_err(), "{path}");
    }
    let mut expired = tower.clone();
    expired["status"]["expires_at_ms"] = json!(format!("0x{TIME:x}"));
    let mut altered = check.clone();
    altered["tower"] = json!(expired.to_string());
    assert!(act(&waiting.private, altered).await.is_err());
    let reviewed = next(&waiting.private, check.clone(), "Closing").await;
    let mut approve = check.clone();
    let review = output(&reviewed)["value"].clone();
    assert_eq!(
        review["transaction"]["outputs"][0]["lock"],
        policy()["shutdown"]
    );
    approve["intent"] = json!({"kind":"approve","review":review});
    let mut wrong = approve.clone();
    wrong["intent"]["review"]["transaction"]["outputs"][0]["lock"] = policy()["peer"].clone();
    assert!(act(&reviewed.private, wrong).await.is_err());
    let signed = next(&reviewed.private, approve.clone(), "Closing").await;
    let retry = next(&signed.private, approve, "Closing").await;
    assert!(output(&retry)["value"] == output(&signed)["value"]);
    let payout = output(&retry)["value"]["signed_transaction"].clone();
    assert_eq!(payout, review["transaction"]);
    // The tower can renew a request before a lost submission is mined.
    // A different fee under the same request is never a byte-exact retry.
    let mut bump = check.clone();
    bump["intent"]["fee_rate"] = json!(2000);
    assert!(act(&retry.private, bump.clone()).await.is_err());
    let mut refreshed = tower.clone();
    refreshed["status"]["request_id"] = json!(format!("0x{}", "a1".repeat(32)));
    refreshed["status"]["expires_at_ms"] = json!(format!("0x{:x}", TIME + 6000));
    bump["tower"] = json!(refreshed.to_string());
    let revised = next(&retry.private, bump.clone(), "Closing").await;
    bump["intent"] = json!({"kind":"approve","review":output(&revised)["value"]});
    let renewed = next(&revised.private, bump.clone(), "Closing").await;
    let resubmitted = next(&renewed.private, bump, "Closing").await;
    assert_eq!(output(&renewed)["value"], output(&resubmitted)["value"]);
    let waiting_node = node_view(private, &actor, false);
    let mut previous = view.clone();
    previous["settlements"] = json!([child, mined(&payout)]);
    let closed = next(
        &resubmitted.private,
        reconcile(&previous, &waiting_node, false),
        "Closed",
    )
    .await;
    let identity = output(&closed)["identity"]["payment"].clone();
    assert_eq!(identity["onchain"], "Returned");
    assert!(act(&closed.private, start()).await.is_err());
    let finished = next(
        &closed.private,
        json!({"kind":"payment","command":{"kind":"finish",
        "id":identity["id"],"prepared":identity["prepared"]}}),
        "Closed",
    )
    .await;
    reopen(&finished.private, &waiting_node).await;
    previous["settlements"][1] = mined(&output(&renewed)["value"]["signed_transaction"]);
    next(
        &renewed.private,
        reconcile(&previous, &waiting_node, false),
        "Closed",
    )
    .await;
    actor["state"] = json!(ChannelState::Closed(CloseFlags(
        CloseFlags::UNCOOPERATIVE_LOCAL
    )));
    let node = node_view(private, &actor, false);
    view["settlements"] = json!([child, mined(&payout)]);
    // The last party's occupied capacity is below the original reserve.
    // A matched, approved spend is required even when both actor flags clear.
    next(&waiting.private, reconcile(&view, &node, false), "Closing").await;
    next(&retry.private, reconcile(&view, &node, false), "Closed").await;
    let mut changed = payout;
    changed["outputs"][0]["capacity"] = json!("0x4190ab000");
    view["settlements"][1] = mined(&changed);
    next(&retry.private, reconcile(&view, &node, false), "Closing").await;
}

// An active single-part debit can outlive the browser. RC2 needs a second
// input carrying the absolute time lock in addition to the relative delay.
pub(super) async fn claim_tlc(
    private: &[u8],
    row: &Value,
    observation: &Value,
    locked: &Value,
    preimage: Option<Hash256>,
) {
    let mut view = observation.clone();
    view["live"] = Value::Null;
    let spend = &locked["tx"];
    view["spend"] = mined(spend);
    let mut actor = row.clone();
    actor["shutdown_transaction_hash"] = view["spend"]["hash"].clone();
    let inbound = row["pending_tlcs"][0]["status"]["Inbound"].is_string();
    actor[if inbound {
        "received_tlc_balance"
    } else {
        "offered_tlc_balance"
    }] = json!("0xf4240");
    actor["state"] = json!(ChannelState::Closed(CloseFlags(
        CloseFlags::UNCOOPERATIVE_LOCAL | CloseFlags::WAITING_ONCHAIN_SETTLEMENT
    )));
    let node = node_view(private, &actor, false);
    let waiting = next(private, reconcile(&view, &node, false), "Closing").await;
    let original = &spend["outputs"][0];
    let point = json!({"tx_hash":view["spend"]["hash"],"index":"0x0"});
    let mut parent = spend.clone();
    let plain = json!({"capacity":format!("0x{:x}",20_000_000_000u64),"type":null,"lock":policy()["wallet"]});
    parent["outputs"] = json!([plain]);
    parent["outputs_data"] = json!(["0x"]);
    parent["inputs"][0]["previous_output"]["tx_hash"] = json!(format!("0x{}", "19".repeat(32)));
    let parent = mined(&parent);
    let cell =
        json!({"out_point":{"tx_hash":parent["hash"],"index":"0x0"},"output":plain,"data":"0x"});
    let balances = hex::decode(locked["witness"].as_str().unwrap()).unwrap();
    assert_eq!(balances[0], 1);
    if inbound && preimage.is_none() {
        Box::pin(withdraw_reserve(
            &waiting.private,
            &node,
            view,
            balances,
            row,
            "Returned",
        ))
        .await;
        return;
    }
    let mut remainder = vec![0];
    remainder.extend_from_slice(&balances[balances.len() - 72..]);
    let mut args = hex::decode(&original["lock"]["args"].as_str().unwrap()[2..74]).unwrap();
    args.extend(&blake2b_hash_with_salt(&remainder, &[])[..20]);
    args.extend([1, 1]);
    let mut residual = original.clone();
    residual["lock"]["args"] = json!(format!("0x{}", hex::encode(args)));
    let mut payout = original.clone();
    payout["lock"] = json!(ckb_jsonrpc_types::Script::default());
    // RC2 prices the placeholder using the occupied UDT output capacity.
    let placeholder: ckb_jsonrpc_types::CellOutput =
        serde_json::from_value(payout.clone()).unwrap();
    let placeholder: ckb_types::packed::CellOutput = placeholder.into();
    let minimum = placeholder
        .occupied_capacity(ckb_types::core::Capacity::bytes(16).unwrap())
        .unwrap()
        .as_u64();
    payout["capacity"] = json!(format!("0x{minimum:x}"));
    let mut tx = spend.clone();
    tx["cell_deps"] = policy()["funding_deps"].clone();
    let delay = if inbound {
        "0xa000030001000000"
    } else {
        "0xa000030002000000"
    };
    tx["inputs"] = json!([{"previous_output":point,"since":delay}]);
    tx["outputs"] = json!([residual, payout]);
    tx["outputs_data"] = json!([format!("0x{}", "00".repeat(16)), spend["outputs_data"][0]]);
    let mut bytes = 16u32.to_le_bytes().repeat(4);
    bytes.push(1);
    bytes.extend(balances);
    bytes.extend([0, u8::from(inbound)]);
    bytes.extend([0; 65]);
    if let Some(secret) = preimage {
        bytes.extend_from_slice(secret.as_ref());
    }
    tx["witnesses"] = json!([format!("0x{}", hex::encode(bytes))]);
    let expiry = TIME + 90_000_000;
    let since = if inbound {
        0
    } else {
        fiber_types::watchtower::settlement_timestamp_since(expiry)
    };
    let mut tower = json!({"channel_id":row["channel_id"],"status":{"type":"ExternalFundingRequired",
        "request_id":format!("0x{}","a3".repeat(32)),"expires_at_ms":format!("0x{:x}",TIME+3000),
        "content":{"key_purpose":{"type":"Tlc","commitment_number":"0x1"},"transaction":tx}}});
    if !inbound {
        tower["status"]["required_expiry_since"] = json!(format!("0x{since:x}"));
    }
    let mut check = json!({"kind":"payout","tower":tower.to_string(),"chain":{"genesis":PUDGE,
        "spend":view["spend"],"child":null,"live":{"out_point":point,"output":original,
        "data":spend["outputs_data"][0]},"wallet_input":cell,
        "mined_epoch":0x10000000003u64,"tip_epoch":0x10000000004u64,"median":if inbound {TIME+1} else {expiry+1001}},
        "intent":{"kind":"review","fee_rate":1000,"cell_deps":tx["cell_deps"]}});
    for (path, bad) in [
        ("/chain/median", json!(if inbound { 0 } else { expiry - 1 })),
        ("/chain/tip_epoch", json!(0x10000000003u64)),
        ("/chain/wallet_input", Value::Null),
        ("/chain/wallet_input/output/lock", policy()["peer"].clone()),
        ("/chain/wallet_input/output/capacity", json!("0x1")),
        ("/chain/wallet_input/data", json!("0xab")),
    ] {
        let mut attempt = check.clone();
        *attempt.pointer_mut(path).unwrap() = bad;
        assert!(act(&waiting.private, attempt).await.is_err(), "{path}");
    }
    let reviewed = next(&waiting.private, check.clone(), "Closing").await;
    let review = output(&reviewed)["value"].clone();
    assert_eq!(review["wallet_input"], cell);
    assert_eq!(
        review["transaction"]["inputs"][1]["since"],
        format!("0x{since:x}")
    );
    assert_eq!(
        review["transaction"]["outputs"][1]["capacity"],
        format!(
            "0x{:x}",
            20_000_000_000u64 - review["fee"].as_u64().unwrap()
        )
    );
    check["intent"] = json!({"kind":"approve","review":review});
    assert!(act(&reviewed.private, check.clone()).await.is_err());
    let witness = |byte| {
        let args = ckb_types::packed::WitnessArgs::new_builder()
            .lock(Some(ckb_types::bytes::Bytes::from(vec![byte; 65])).pack())
            .build();
        json!(format!("0x{}", hex::encode(args.as_slice())))
    };
    check["intent"]["witness"] = witness(0);
    assert!(act(&reviewed.private, check.clone()).await.is_err());
    check["intent"]["witness"] = witness(9);
    let signed = next(&reviewed.private, check.clone(), "Closing").await;
    check["intent"]["witness"] = Value::Null;
    let repeated = next(&signed.private, check, "Closing").await;
    assert_eq!(output(&signed)["value"], output(&repeated)["value"]);
    let claim = output(&signed)["value"]["signed_transaction"].clone();
    view["settlements"] = json!([mined(&claim)]);
    view["sponsors"] = json!([parent]);
    let paid = next(&signed.private, reconcile(&view, &node, false), "Closing").await;
    Box::pin(withdraw_reserve(
        &paid.private,
        &node,
        view,
        remainder,
        row,
        if inbound { "Transferred" } else { "Returned" },
    ))
    .await;
}

// Recover the channel reserve with the peer's slot still unclaimed, both
// after a TLC withdrawal and after an incoming payment expires.
async fn withdraw_reserve(
    private: &[u8],
    node: &Value,
    mut view: Value,
    balances: Vec<u8>,
    row: &Value,
    outcome: &str,
) {
    let child = &view["settlements"][0];
    let first = child.is_null();
    let source = if first { &view["spend"] } else { child };
    let live = &source["transaction"]["outputs"][0];
    let data = &source["transaction"]["outputs_data"][0];
    let mut slots = balances.clone();
    let offset = slots.len() - 72;
    slots[offset..offset + 36].fill(0);
    let mut args = hex::decode(&live["lock"]["args"].as_str().unwrap()[2..74]).unwrap();
    args.extend(&blake2b_hash_with_salt(&slots, &[])[..20]);
    args.extend([1, 1]);
    let mut residual = live.clone();
    residual["lock"]["args"] = json!(format!("0x{}", hex::encode(args)));
    let residual_output: ckb_jsonrpc_types::CellOutput =
        serde_json::from_value(residual.clone()).unwrap();
    let occupied = ckb_types::packed::CellOutput::from(residual_output)
        .occupied_capacity(ckb_types::core::Capacity::bytes(16).unwrap())
        .unwrap()
        .as_u64();
    residual["capacity"] = json!(format!("0x{occupied:x}"));
    let mut payout = live.clone();
    payout["lock"] = json!(ckb_jsonrpc_types::Script::default());
    let total = u64::from_str_radix(&live["capacity"].as_str().unwrap()[2..], 16).unwrap();
    payout["capacity"] = json!(format!("0x{:x}", total - occupied));
    let mut witness = 16u32.to_le_bytes().repeat(4);
    witness.push(1);
    witness.extend(balances);
    witness.push(0xfe);
    witness.extend([0; 66]);
    let point = json!({"tx_hash":source["hash"],"index":"0x0"});
    let mut tx = view["spend"]["transaction"].clone();
    tx["cell_deps"] = policy()["funding_deps"].clone();
    let since = if first { "0xa000010000000001" } else { "0x0" };
    tx["inputs"] = json!([{"previous_output":point,"since":since}]);
    tx["outputs"] = json!([residual, payout]);
    tx["outputs_data"] = json!([data, format!("0x{}", "00".repeat(16))]);
    tx["witnesses"] = json!([format!("0x{}", hex::encode(witness))]);
    let tower = json!({"channel_id":row["channel_id"],"status":{"type":"ExternalFundingRequired",
        "request_id":format!("0x{}","a4".repeat(32)),"expires_at_ms":format!("0x{:x}",TIME+3000),
        "content":{"key_purpose":{"type":"Settlement"},"transaction":tx}}});
    let mut check = json!({"kind":"payout","tower":tower.to_string(),
        "chain":{"genesis":PUDGE,"spend":view["spend"],"child":child,
        "live":{"out_point":point,"output":live,"data":data},
        "mined_epoch":0x10000000003u64,"tip_epoch":0x10000000004u64,"median":TIME+90_001_000},
        "intent":{"kind":"review","fee_rate":1000,"cell_deps":tx["cell_deps"]}});
    let reviewed = next(private, check.clone(), "Closing").await;
    check["intent"] = json!({"kind":"approve","review":output(&reviewed)["value"]});
    let signed = next(&reviewed.private, check, "Closing").await;
    let payout = output(&signed)["value"]["signed_transaction"].clone();
    let mut wrong = payout.clone();
    wrong["outputs"][1]["lock"] = policy()["peer"].clone();
    view["settlements"]
        .as_array_mut()
        .unwrap()
        .push(mined(&wrong));
    next(&signed.private, reconcile(&view, node, false), "Closing").await;
    view["settlements"][usize::from(!first)] = mined(&payout);
    let closed = next(&signed.private, reconcile(&view, node, false), "Closed").await;
    assert_eq!(output(&closed)["identity"]["payment"]["onchain"], outcome);
}
