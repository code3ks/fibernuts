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
    let mut approve = check;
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
