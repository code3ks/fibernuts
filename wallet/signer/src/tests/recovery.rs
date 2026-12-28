//! Synthetic CKB cells and provider observations. Every step reopens the prior snapshot.
use super::*;
mod payment;
mod payout;
use ckb_types::prelude::*;
use fiber_json_types::{ChannelState, CloseFlags, SigningCommitmentFlags};

pub(super) fn policy() -> Value {
    let script = |byte: u8, args: &str| json!({"code_hash":format!("0x{}",hex::encode([byte;32])),"hash_type":"type","args":args});
    let mut wallet = script(0xaa, "0x1234");
    let mut deps = vec![
        json!(ckb_jsonrpc_types::CellDep::default()),
        json!({"out_point":{"tx_hash":format!("0x{}", "11".repeat(32)), "index":"0x0"},"dep_type":"code"}),
    ];
    let mut wallet_deps = vec![];
    if let Ok(provider) = std::env::var("FIBERNUTS_SYNTHETIC_WALLET") {
        let provider: Value = serde_json::from_str(&provider).unwrap();
        wallet = provider["lock"].clone();
        wallet_deps = provider["deps"].as_array().unwrap().clone();
        deps.extend(wallet_deps.iter().cloned());
    }
    json!({
        "wallet":wallet,"shutdown":wallet,"peer":script(0xbb,"0x1234"),
        "funding_lock":script(19,"0x"),"commitment_lock":script(23,"0x"),
        "funding_deps":deps,"wallet_deps":wallet_deps,
        "epoch_duration_ms":2000,"commitment_cell_deps":1,"minimum_shutdown_fee":100000000,
        "commitment_delay_epoch":0x10000000001u64,"commitment_fee_rate":1000,"funding_fee_rate":3000,
        "max_fee":5000,"max_reserve":19_000_000_000u64,"max_close_fee":10000,"max_close_fee_rate":2000,"confirmations":4,
    })
}

fn start() -> Value {
    json!({"kind":"start","profile":format!("0x{PROFILE}"),"policy":policy(),"amount":"1000000","expires":TIME+4500})
}

fn checkpoint(private: &[u8]) -> Value {
    serde_json::from_slice::<Value>(private).unwrap()["channel"]["point"].clone()
}

async fn act(private: &[u8], action: Value) -> Result<Transition> {
    Box::pin(apply(
        private,
        json!({"type":"channel","expected":checkpoint(private),"action":action}),
    ))
    .await
}

async fn next(private: &[u8], action: Value, stage: &str) -> Transition {
    let result = act(private, action).await.unwrap();
    let point = checkpoint(&result.private);
    assert_eq!(point["stage"], stage);
    assert_eq!(output(&result)["point"], point);
    result
}

pub(super) async fn prepare() -> (Transition, Transition) {
    let (enroll, id, result) = enrollment().await;
    let initial = next(&enroll.private, start(), "Unregistered").await;
    let point = checkpoint(&initial.private);
    assert_eq!(point["revision"], 0);
    assert_eq!(point["operation"].as_str().unwrap().len(), 32);
    let registered = apply(&initial.private, finish_command(&id, &result))
        .await
        .unwrap();
    assert_eq!(
        output(&registered)["checkpoint"]["stage"],
        "CredentialIssued"
    );
    let ready = apply(&registered.private, json!({"type":"checked"}))
        .await
        .unwrap();
    assert_eq!(checkpoint(&ready.private)["stage"], "SignerRestored");
    let review = next(&ready.private, json!({"kind":"prepare"}), "FundingReview").await;
    let sent = next(&review.private, json!({"kind":"open"}), "FundingReview").await;
    let retry = next(&sent.private, json!({"kind":"open"}), "FundingReview").await;
    assert!(output(&sent) == output(&retry));
    assert!(act(&sent.private, json!({"kind":"decline"})).await.is_err());
    assert!(act(&sent.private, start()).await.is_err());
    (ready, sent)
}

#[tokio::test]
async fn only_an_exact_unbound_stop_with_empty_inventory_releases_an_attempted_opening() {
    let (_, sent) = prepare().await;
    let params = output(&sent)["value"].clone();
    let stopped = json!({"operation":params["intent"]["operation"],"tenant":params["intent"]["tenant"],
        "signer":params["request"]["external_channel_signer"]["base_public_keys"]["tlc_base_key"]});
    let list = json!({"channels":[]}).to_string();
    let command = json!({"kind":"retire_unbound","stopped":stopped,"all":list,"pending":list});
    for field in ["signer", "tenant", "operation"] {
        let mut wrong = command.clone();
        wrong["stopped"][field] = json!("other");
        assert!(act(&sent.private, wrong).await.is_err());
    }
    let mut malformed = command.clone();
    malformed["pending"] = json!(r#"{"channels":[{}]}"#);
    assert!(act(&sent.private, malformed).await.is_err());
    let retired = next(&sent.private, command.clone(), "FundingReview").await;
    assert!(act(&retired.private, json!({"kind":"open"})).await.is_err());
    let fresh = next(&retired.private, start(), "Unregistered").await;
    assert!(act(&fresh.private, command).await.is_err());
}

#[tokio::test]
async fn an_expired_attempt_can_only_read_until_the_same_intent_is_approved_again() {
    let (ready, sent) = prepare().await;
    let unsent = next(&ready.private, json!({"kind":"prepare"}), "FundingReview").await;
    let expired = |private: &[u8], action: Value| {
        let private = private.to_vec();
        async move {
            let command = json!({"type":"channel","expected":checkpoint(&private),"action":action});
            run(
                &private,
                PROFILE,
                &hex::encode(node().0),
                &command.to_string(),
                TIME + 4500,
            )
            .await
        }
    };
    let open = json!({"kind":"open"});
    assert!(expired(&unsent.private, open.clone()).await.is_err());
    let read = expired(&sent.private, open.clone()).await.unwrap();
    let mut expected = output(&sent)["value"].clone();
    expected["recover_only"] = json!(true);
    assert_eq!(output(&read)["value"], expected);
    assert!(expired(&read.private, json!({"kind":"decline"}))
        .await
        .is_err());
    let renew = json!({"kind":"renew","expires":TIME+8000});
    assert!(act(&sent.private, renew.clone()).await.is_err());
    let fresh = expired(&read.private, renew.clone()).await.unwrap();
    let same = expired(&fresh.private, renew).await.unwrap();
    assert_eq!(checkpoint(&same.private), checkpoint(&fresh.private));
    let retried = expired(&same.private, open).await.unwrap();
    let mut expected = output(&sent)["value"].clone();
    expected["renewed_until"] = json!(TIME + 8000);
    assert_eq!(output(&retried)["value"], expected);
}

#[tokio::test]
async fn revision_fences_stale_writers_and_failed_or_unknown_records() {
    let (ready, sent) = prepare().await;
    let review = next(&ready.private, json!({"kind":"prepare"}), "FundingReview").await;
    for (key, value) in [
        ("revision", json!(1)),
        ("profile", json!(format!("0x{}", "77".repeat(32)))),
        ("tenant", json!("00".repeat(32))),
        ("operation", json!("00".repeat(16))),
        ("version", json!(2)),
    ] {
        let mut point = checkpoint(&review.private);
        point[key] = value;
        assert!(apply(
            &review.private,
            json!({"type":"channel","expected":point,"action":{"kind":"open"}})
        )
        .await
        .is_err());
    }
    let declined = next(&review.private, json!({"kind":"decline"}), "FundingReview").await;
    assert_eq!(
        checkpoint(&declined.private)["problem"]["reason"],
        "UserDeclined"
    );
    assert!(act(&declined.private, json!({"kind":"open"}))
        .await
        .is_err());
    let fresh = next(&declined.private, start(), "Unregistered").await;
    assert_ne!(
        checkpoint(&fresh.private)["operation"],
        checkpoint(&declined.private)["operation"]
    );
    let problem = json!({"kind":"problem","reason":"UnknownOutcome"});
    let lost = next(&sent.private, problem.clone(), "FundingReview").await;
    let again = next(&lost.private, problem, "FundingReview").await;
    assert_eq!(checkpoint(&lost.private), checkpoint(&again.private));
    let mut state: Value = serde_json::from_slice(&again.private).unwrap();
    state["channel"]["point"]["revision"] = json!(9_007_199_254_740_991u64);
    assert!(act(
        &serde_json::to_vec(&state).unwrap(),
        json!({"kind":"problem","reason":"AuthExpired"})
    )
    .await
    .is_err());
    state["channel"]["point"]["version"] = json!(2);
    assert!(apply(
        &serde_json::to_vec(&state).unwrap(),
        json!({"type":"inspect"})
    )
    .await
    .is_err());
}

pub(super) fn inputs(proposal: &Value) -> Value {
    let tx = &proposal["unsigned_funding_tx"];
    json!([
        {"out_point":tx["inputs"][0]["previous_output"],"output":{"capacity":format!("0x{:x}",14_400_000_000u64),
          "lock":policy()["wallet"],"type":asset_script()},"data":format!("0x{}",hex::encode(1_500_000u128.to_le_bytes()))},
        {"out_point":tx["inputs"][1]["previous_output"],"output":{"capacity":format!("0x{:x}",25_000_000_000u64),
          "lock":policy()["wallet"],"type":null},"data":"0x"},
        {"out_point":tx["inputs"][2]["previous_output"],"output":{"capacity":format!("0x{:x}",18_100_000_000u64),
          "lock":policy()["peer"],"type":null},"data":"0x"}
    ])
}

pub(super) async fn bind(private: &[u8], proposal: &Value) -> Transition {
    let params = json!({"kind":"bind","genesis":PUDGE,"proposal":proposal.to_string(),"inputs":inputs(proposal)});
    for (path, value) in [
        ("/opening_context", Value::Null),
        ("/opening_context/local_reserved_ckb_amount", json!("0x1")),
        ("/unsigned_funding_tx/cell_deps", json!([])),
        ("/unsigned_funding_tx/witnesses/1", json!("0x01")),
        (
            "/unsigned_funding_tx/cell_deps/0",
            proposal["unsigned_funding_tx"]["cell_deps"][1].clone(),
        ),
        (
            "/unsigned_funding_tx/cell_deps/0/dep_type",
            match proposal["unsigned_funding_tx"]["cell_deps"][0]["dep_type"].as_str() {
                Some("code") => json!("dep_group"),
                Some("dep_group") => json!("code"),
                _ => panic!("unexpected dependency type in funding fixture"),
            },
        ),
        ("/unsigned_funding_tx/outputs/0/type", Value::Null),
        (
            "/unsigned_funding_tx/outputs/1/lock",
            policy()["peer"].clone(),
        ),
        (
            "/unsigned_funding_tx/outputs/2/capacity",
            json!(format!("0x{:x}", 6_899_994_999u64)),
        ),
        (
            "/unsigned_funding_tx/outputs_data/1",
            json!(format!("0x{}", "00".repeat(16))),
        ),
        ("/channel_id", json!(format!("0x{}", "00".repeat(32)))),
    ] {
        let mut changed = proposal.clone();
        *changed.pointer_mut(path).unwrap() = value;
        let mut action = params.clone();
        action["proposal"] = json!(changed.to_string());
        assert!(act(private, action).await.is_err(), "{path}");
    }
    for (path, value) in [
        ("/genesis", json!("other")),
        ("/inputs/0/output/lock", policy()["peer"].clone()),
        ("/inputs/0/output/type/args", json!("0x1234")),
        ("/inputs/0/out_point/index", json!("0x0")),
    ] {
        let mut action = params.clone();
        *action.pointer_mut(path).unwrap() = value;
        assert!(act(private, action).await.is_err(), "{path}");
    }
    for (path, value, fault) in [
        (
            "/inputs/0/output/capacity",
            json!("0x1"),
            "Insufficient capacity",
        ),
        (
            "/inputs/0/data",
            proposal["unsigned_funding_tx"]["outputs_data"][1].clone(),
            "Insufficient RUSD",
        ),
    ] {
        let mut action = params.clone();
        *action.pointer_mut(path).unwrap() = value;
        assert_eq!(act(private, action).await.err(), Some(fault));
    }
    let bound = next(private, params.clone(), "ProposalVerified").await;
    let review = act(&bound.private, json!({"kind":"review_funding"}))
        .await
        .unwrap();
    assert_eq!(
        output(&review)["value"]["costs"],
        json!({
            "rusd":"1000000","change_rusd":"500000","reserve":"18100000000","wallet_fee":"4000",
            "debit":"18100004000","change":"21299996000","funding_fee":"4000","service_fee":"0"
        })
    );
    assert!(act(&bound.private, params).await.is_err());
    let watch = next(&bound.private, json!({"kind":"watch"}), "ProposalVerified").await;
    let params = &output(&watch)["value"];
    assert!(params.get("local_settlement_key").is_none());
    assert!(params["local_settlement_key_pubkey"].is_string());
    bound
}

pub(super) async fn rejected(private: &[u8], row: &Value, proposal: &Value) {
    let mut rejected = row.clone();
    rejected["state"] = json!(ChannelState::Closed(CloseFlags(
        CloseFlags::FUNDING_ABORTED
    )));
    let view = node_view(private, &rejected, true);
    let observation = json!({"type":"absent","inputs":inputs(proposal)});
    let mut unresolved = view.clone();
    unresolved["signing"] = Value::Null;
    let unknown = next(
        private,
        reconcile(&observation, &unresolved, false),
        "ProposalVerified",
    )
    .await;
    assert_eq!(
        checkpoint(&unknown.private)["problem"]["status"],
        "Recoverable"
    );
    let result = next(
        private,
        reconcile(&observation, &view, false),
        "ProposalVerified",
    )
    .await;
    assert_eq!(
        checkpoint(&result.private)["problem"]["reason"],
        "OpeningRejected"
    );
    reopen(&result.private, &view).await;

    let pending = pending_abort(&rejected);
    let mut spent = proposal["unsigned_funding_tx"].clone();
    spent["outputs"][0]["lock"] = policy()["wallet"].clone();
    let conflict = json!({"type":"conflict","spender":mined(&spent)});
    let mut shallow = conflict.clone();
    shallow["spender"]["confirmations"] = json!(3);
    for (chain, node) in [(&shallow, &pending), (&conflict, &Value::Null)] {
        let blocked = next(private, reconcile(chain, node, false), "ProposalVerified").await;
        assert_eq!(
            checkpoint(&blocked.private)["problem"]["reason"],
            "ChainConflict"
        );
        assert!(act(&blocked.private, start()).await.is_err());
    }
    let original = json!({"type":"conflict","spender":mined(&proposal["unsigned_funding_tx"])});
    let mut forged = conflict.clone();
    forged["spender"]["hash"] = original["spender"]["hash"].clone();
    spent["inputs"] = json!([]);
    let unrelated = json!({"type":"conflict","spender":mined(&spent)});
    for bad in [original, forged, unrelated] {
        assert!(act(private, reconcile(&bad, &pending, false))
            .await
            .is_err());
    }
    let stopped = next(
        private,
        reconcile(&conflict, &pending, false),
        "ProposalVerified",
    )
    .await;
    assert_eq!(
        checkpoint(&stopped.private)["problem"]["reason"],
        "OpeningRejected"
    );
    reopen(&stopped.private, &pending).await;

    for field in ["all", "signing", "tower", "online", "protection"] {
        let mut mixed = pending.clone();
        mixed[field] = view[field].clone();
        assert!(
            act(private, reconcile(&observation, &mixed, false))
                .await
                .is_err(),
            "{field}"
        );
    }
    let failed = serde_json::from_str::<Value>(pending["pending"].as_str().unwrap()).unwrap();
    let hash = json!(format!("0x{}", "55".repeat(32)));
    for (field, value) in [
        ("state", row["state"].clone()),
        ("channel_id", hash.clone()),
        ("pubkey", json!(Privkey::from(&[3; 32]).pubkey())),
        ("local_balance", json!("0x1")),
        ("offered_tlc_balance", json!("0x1")),
        ("latest_commitment_transaction_hash", hash.clone()),
        ("shutdown_transaction_hash", hash),
        ("enabled", json!(true)),
    ] {
        let mut wrong = failed.clone();
        wrong["channels"][0][field] = value;
        let mut node = pending.clone();
        node["pending"] = json!(wrong.to_string());
        assert!(
            act(private, reconcile(&observation, &node, false))
                .await
                .is_err(),
            "{field}"
        );
    }
    let empty = json!({"all":pending["all"],"pending":pending["all"]});
    assert!(act(private, reconcile(&observation, &empty, false))
        .await
        .is_err());
    let stopped = next(
        &unknown.private,
        reconcile(&observation, &pending, false),
        "ProposalVerified",
    )
    .await;
    assert_eq!(
        checkpoint(&stopped.private)["problem"],
        json!({"status":"Failed","reason":"OpeningRejected"})
    );
    reopen(&stopped.private, &pending).await;
}

pub(super) async fn interrupted_review(
    private: &[u8],
    row: &Value,
    proposal: &Value,
    remote: bool,
) {
    let observation = json!({"type":"absent","inputs":inputs(proposal)});
    let mut pending = pending_abort(row);
    assert!(act(private, reconcile(&observation, &pending, false))
        .await
        .is_err());
    assert!(act(private, start()).await.is_err());
    let point = checkpoint(private);
    pending["unsubmitted"] = json!({"operation":point["operation"],"channel_id":row["channel_id"]});
    for field in ["operation", "channel_id"] {
        let mut wrong = pending.clone();
        wrong["unsubmitted"][field] = json!("ab".repeat(32));
        assert!(act(private, reconcile(&observation, &wrong, false))
            .await
            .is_err());
    }
    let action = reconcile(&observation, &pending, false);
    if remote {
        assert!(act(private, action).await.is_err());
        return;
    }
    let stopped = next(private, action, "ProposalVerified").await;
    let info = apply(&stopped.private, json!({"type":"inspect"}))
        .await
        .unwrap();
    assert_eq!(output(&info)["unresolved"], false);
    assert_eq!(
        checkpoint(&stopped.private)["problem"]["reason"],
        "OpeningRejected"
    );
    assert!(act(&stopped.private, json!({"kind":"watch"}))
        .await
        .is_err());
    reopen(&stopped.private, &pending).await;
}

fn pending_abort(row: &Value) -> Value {
    let mut failed = row.clone();
    failed["state"] = json!(ChannelState::Closed(CloseFlags(
        CloseFlags::FUNDING_ABORTED
    )));
    failed["enabled"] = json!(false);
    failed["channel_outpoint"] = Value::Null;
    failed["funding_udt_type_script"] = Value::Null;
    failed["latest_commitment_transaction_hash"] = Value::Null;
    json!({"all":json!({"channels":[]}).to_string(),
        "pending":json!({"channels":[failed]}).to_string()})
}

async fn reopen(private: &[u8], view: &Value) {
    let new = next(private, start(), "Unregistered").await;
    let registered = next(&new.private, json!({"kind":"reuse"}), "CredentialIssued").await;
    let snapshot = apply(
        &registered.private,
        json!({"type":"channels","all":view["all"],"pending":view["pending"]}),
    )
    .await
    .unwrap();
    assert_eq!(output(&snapshot)["ready"], true);
    let checked = apply(&registered.private, json!({"type":"checked"}))
        .await
        .unwrap();
    let prepared = next(&checked.private, json!({"kind":"prepare"}), "FundingReview").await;
    let opened = next(&prepared.private, json!({"kind":"open"}), "FundingReview").await;
    let value = output(&opened);
    assert_eq!(
        value["value"]["supersedes"],
        checkpoint(private)["binding"]["channel_id"]
    );
    let old: Value = serde_json::from_slice(private).unwrap();
    assert_ne!(
        value["value"]["request"]["external_channel_signer"]["base_public_keys"]["tlc_base_key"],
        old["channel"]["request"]["external_channel_signer"]["base_public_keys"]["tlc_base_key"]
    );
}

fn node_view(private: &[u8], row: &Value, pending: bool) -> Value {
    let idle =
        json!({"channel_id":row["channel_id"],"status":{"type":"NoSignatureRequired"}}).to_string();
    let point = checkpoint(private);
    json!({"all":json!({"channels":[row]}).to_string(),
        "pending":json!({"channels":if pending{json!([row])}else{json!([])}}).to_string(),
        "signing":idle, "tower":idle,"online":true,
        "protection":{"binding":point["binding"],"operation":point["operation"],"protected_until":TIME+4000}})
}

fn mined(tx: &Value) -> Value {
    let json: ckb_jsonrpc_types::Transaction = serde_json::from_value(tx.clone()).unwrap();
    let packed: ckb_types::packed::Transaction = json.into();
    json!({"transaction":tx,"hash":format!("0x{}",hex::encode(packed.calc_tx_hash().as_slice())),
        "block_hash":format!("0x{}","33".repeat(32)),"confirmations":4})
}

fn reconcile(observation: &Value, node: &Value, dispatch: bool) -> Value {
    json!({"kind":"reconcile","chain":{"genesis":PUDGE,"observation":observation},"node":node,"dispatch":dispatch})
}

async fn stopped_before_funding(
    stages: [&[u8]; 3],
    row: &Value,
    absent: &Value,
    late_return: &Value,
) {
    let mut node = pending_abort(row);
    let point = checkpoint(stages[0]);
    node["stopped"] = json!({"operation":point["operation"],"binding":point["binding"]});
    for private in stages {
        for path in [
            "/operation",
            "/binding/channel_id",
            "/binding/funding_tx_hash",
        ] {
            let mut wrong = node.clone();
            *wrong["stopped"].pointer_mut(path).unwrap() = json!(format!("0x{}", "98".repeat(32)));
            assert!(act(private, reconcile(absent, &wrong, false))
                .await
                .is_err());
        }
        let mut mixed = node.clone();
        mixed["tower"] = node_view(private, row, true)["tower"].clone();
        assert!(act(private, reconcile(absent, &mixed, false))
            .await
            .is_err());
        let mut altered = absent.clone();
        altered["inputs"][0]["data"] = json!("0x");
        let stale = act(private, reconcile(&altered, &node, false))
            .await
            .unwrap();
        assert!(act(&stale.private, start()).await.is_err());
        let stopped = act(private, reconcile(absent, &node, false)).await.unwrap();
        let stage = &checkpoint(private)["stage"];
        let reason = if stage == "FundingDispatchRecorded" {
            "FundingAborted"
        } else {
            "OpeningRejected"
        };
        let final_point = checkpoint(&stopped.private);
        assert_eq!(final_point["stage"], *stage);
        assert_eq!(
            final_point["problem"],
            json!({"status":"Failed","reason":reason})
        );
        assert!(act(&stopped.private, late_return.clone()).await.is_err());
        assert!(act(&stopped.private, json!({"kind":"pending_wallet"}))
            .await
            .is_err());
        assert!(act(&stopped.private, reconcile(absent, &node, true))
            .await
            .is_err());
        reopen(&stopped.private, &node).await;
    }
}

pub(super) async fn settle(private: &[u8], row: &Value, proposal: &Value, commitment: &Value) {
    let mut row = row.clone();
    let wallet = |r: &Value| {
        json!({"kind":"wallet","node":node_view(private,r,true),
        "chain":{"genesis":PUDGE,"observation":{"type":"absent","inputs":inputs(proposal)}}})
    };
    assert!(act(private, wallet(&row)).await.is_err());
    row["state"] = json!(ChannelState::SigningCommitment(SigningCommitmentFlags(
        SigningCommitmentFlags::COMMITMENT_SIGNED_SENT
    )));
    let mut changed = wallet(&row);
    changed["chain"]["observation"]["inputs"][0]["data"] = json!("0x");
    assert_eq!(
        act(private, changed).await.err(),
        Some("Funding inputs changed")
    );
    let pending = json!({"kind":"pending_wallet"});
    assert!(act(private, pending.clone()).await.is_err());
    let approved = next(private, wallet(&row), "AwaitingWalletSignature").await;
    let restored = act(&approved.private, pending.clone()).await.unwrap();
    assert!(output(&restored)["value"] == output(&approved)["value"]);
    let original = &proposal["unsigned_funding_tx"];
    let mut signed = original.clone();
    signed["witnesses"][0] = json!("0xaabb");
    let record = json!({"kind":"record","continuation":output(&approved)["value"]["continuation"],"signed":signed.to_string()});
    let mut fresh = wallet(&row);
    fresh["fresh"] = json!(true);
    let renewed = next(&approved.private, fresh, "AwaitingWalletSignature").await;
    assert_ne!(checkpoint(&approved.private), checkpoint(&renewed.private));
    assert!(act(&renewed.private, record.clone()).await.is_err());
    let mut deps = signed["cell_deps"].clone();
    deps.as_array_mut().unwrap().reverse();
    let mut wrong = record.clone();
    wrong["continuation"] = json!("replayed");
    assert!(act(&approved.private, wrong.clone()).await.is_err());
    let placeholder = ckb_types::packed::WitnessArgs::new_builder()
        .lock(Some(ckb_types::bytes::Bytes::from(vec![0; 65])).pack())
        .build();
    for (path, value) in [
        ("/cell_deps", deps),
        ("/witnesses/0", json!("0x00")),
        (
            "/witnesses/0",
            json!(format!("0x{}", hex::encode(placeholder.as_slice()))),
        ),
        ("/witnesses/1", json!("0x11")),
        ("/witnesses/2", json!("0x22")),
        ("/outputs/0/capacity", json!("0x2")),
    ] {
        let mut altered = signed.clone();
        *altered.pointer_mut(path).unwrap() = value;
        wrong["continuation"] = record["continuation"].clone();
        wrong["signed"] = json!(altered.to_string());
        assert!(act(&approved.private, wrong.clone()).await.is_err());
    }
    let dispatch = next(&approved.private, record.clone(), "FundingDispatchRecorded").await;
    assert!(act(&dispatch.private, pending).await.is_err());
    assert!(act(&dispatch.private, record.clone()).await.is_err());
    let view = node_view(&dispatch.private, &row, true);
    let absent = json!({"type":"absent","inputs":inputs(proposal)});
    Box::pin(stopped_before_funding(
        [private, &approved.private, &dispatch.private],
        &row,
        &absent,
        &record,
    ))
    .await;
    let poll = |node| reconcile(&absent, node, false);
    let held = act(&dispatch.private, poll(&Value::Null)).await.unwrap();
    assert!(output(&held)["value"].is_null());
    let verified = act(&dispatch.private, poll(&view)).await.unwrap();
    assert_eq!(output(&verified)["value"], json!({"can_submit":true}));
    let mut unprotected = view.clone();
    unprotected["protection"] = Value::Null;
    let paused = act(&dispatch.private, poll(&unprotected)).await.unwrap();
    assert!(output(&paused)["value"].is_null());
    assert_eq!(
        checkpoint(&paused.private)["problem"]["reason"],
        "ProtectionUnavailable"
    );
    let send = reconcile(&absent, &view, true);
    let first = next(&dispatch.private, send.clone(), "FundingDispatchRecorded").await;
    // The first release deliberately serializes like a legacy signed journal.
    // Neither a removed actor nor a contradictory gateway can retire it.
    let mut aborted = pending_abort(&row);
    let point = checkpoint(private);
    aborted["stopped"] = json!({"operation":point["operation"],"binding":point["binding"]});
    let blocked = act(&first.private, poll(&aborted)).await.unwrap();
    assert!(act(&blocked.private, start()).await.is_err());
    assert!(act(&blocked.private, reconcile(&absent, &aborted, true))
        .await
        .is_err());
    let retry = next(&first.private, send, "FundingDispatchRecorded").await;
    assert!(output(&first)["value"] == output(&retry)["value"]);
    let binding = checkpoint(private)["binding"].clone();
    let submit = |v: &Value| json!({"kind":"submitted","receipt":v.to_string()});
    let mut wrong = binding.clone();
    wrong["channel_id"] = json!(format!("0x{}", "44".repeat(32)));
    assert!(act(&dispatch.private, submit(&wrong)).await.is_err());
    let ok = next(&dispatch.private, submit(&binding), "FundingSubmitted").await;
    let spent = next(
        &ok.private,
        reconcile(&absent, &view, true),
        "FundingSubmitted",
    )
    .await;
    assert!(output(&spent)["value"].is_null());
    let anchor = mined(&signed);
    let mut tampered = anchor.clone();
    for index in [0, 1] {
        tampered["transaction"]["witnesses"][index] = json!("0xff");
        let attempt = json!({"type":"pending","transaction":tampered["transaction"]});
        assert!(act(&dispatch.private, reconcile(&attempt, &view, false))
            .await
            .is_err());
        tampered = anchor.clone();
    }
    let mut complete = signed.clone();
    complete["witnesses"][2] = json!("0x4455");
    next(
        &dispatch.private,
        reconcile(
            &json!({"type":"pending","transaction":complete}),
            &view,
            false,
        ),
        "FundingSubmitted",
    )
    .await;
    let outpoint = json!({"tx_hash":anchor["hash"],"index":"0x0"});
    let mut observation = json!({"type":"confirmed","funding":anchor,
        "live":{"out_point":outpoint,"output":signed["outputs"][0],"data":signed["outputs_data"][0]},"settlements":[]});
    observation["funding"]["confirmations"] = json!(3);
    let low = next(
        &dispatch.private,
        reconcile(&observation, &view, false),
        "FundingSubmitted",
    )
    .await;
    observation["funding"]["confirmations"] = json!(4);
    row["state"] = json!(ChannelState::ChannelReady);
    let mut online = node_view(private, &row, false);
    online["online"] = json!(false);
    let pending = next(
        &low.private,
        reconcile(&observation, &online, false),
        "ChannelPending",
    )
    .await;
    online["online"] = json!(true);
    let mut wrong_exit = row.clone();
    wrong_exit["latest_commitment_transaction_hash"] = Value::Null;
    let stale = next(
        &pending.private,
        reconcile(&observation, &node_view(private, &wrong_exit, false), false),
        "ChannelPending",
    )
    .await;
    assert_eq!(
        checkpoint(&stale.private)["problem"]["reason"],
        "ChainConflict"
    );
    assert!(act(
        &stale.private,
        json!({"kind":"close","force":true,"fee_rate":0,"node":online})
    )
    .await
    .is_err());
    let mut unprotected = online.clone();
    unprotected["protection"] = Value::Null;
    let blocked = next(
        &pending.private,
        reconcile(&observation, &unprotected, false),
        "ChannelPending",
    )
    .await;
    assert_eq!(
        checkpoint(&blocked.private)["problem"]["reason"],
        "ProtectionUnavailable"
    );
    let ready = next(
        &blocked.private,
        reconcile(&observation, &online, false),
        "ChannelReady",
    )
    .await;
    let again = next(
        &ready.private,
        reconcile(&observation, &online, false),
        "ChannelReady",
    )
    .await;
    assert_eq!(checkpoint(&ready.private), checkpoint(&again.private));
    if std::env::var_os("FIBERNUTS_SYNTHETIC_SIGNER_SOCKET").is_none() {
        payment::roundtrip(&ready.private, row.clone(), &observation, commitment).await;
    }
    close_and_abort(
        &dispatch.private,
        &pending.private,
        &ready.private,
        &row,
        &observation,
        (&outpoint, commitment),
    )
    .await;
}

async fn close_and_abort(
    dispatch: &[u8],
    pending: &[u8],
    ready: &[u8],
    row: &Value,
    observation: &Value,
    (outpoint, commitment): (&Value, &Value),
) {
    let review =
        json!({"kind":"review_close","fee_rate":1000,"cell_deps":policy()["funding_deps"]});
    let approval = output(&next(ready, review, "ChannelReady").await)["value"].clone();
    assert_eq!(approval["remote_fee"], 0);
    assert!(approval["local_fee"].as_u64().unwrap() > 0);
    let coop = json!({"kind":"close","force":false,"fee_rate":1000,"approval":approval,"node":node_view(ready,row,false)});
    for (field, bad) in [
        ("local_fee", json!(99)),
        ("remote_fee", json!(1)),
        ("fee_rate", json!(999)),
    ] {
        let mut other = coop.clone();
        other["approval"][field] = bad;
        assert!(act(ready, other).await.is_err());
    }
    let mut other = coop.clone();
    other["approval"]["transaction"]["outputs"][0]["capacity"] = json!("0x1");
    assert!(act(ready, other).await.is_err());
    assert!(act(pending, coop.clone()).await.is_err());
    let cooperative = next(ready, coop.clone(), "Closing").await;
    assert_eq!(
        output(&cooperative)["value"]["close_script"],
        policy()["shutdown"]
    );
    let force =
        json!({"kind":"close","force":true,"fee_rate":0,"node":node_view(pending,row,false)});
    let retry = next(&cooperative.private, coop.clone(), "Closing").await;
    let acknowledged = next(&retry.private, json!({"kind":"close_accepted"}), "Closing").await;
    let mut stalled = row.clone();
    let phase = ChannelState::ShuttingDown(fiber_json_types::ShuttingDownFlags(5));
    stalled["state"] = json!(phase);
    let peer = next(
        ready,
        reconcile(
            observation,
            &node_view(ready, &stalled, phase.is_pending()),
            false,
        ),
        "ChannelReady",
    )
    .await;
    assert_eq!(
        checkpoint(&peer.private)["problem"]["reason"],
        "PeerClosing"
    );
    assert!(act(&peer.private, json!({"kind":"review_peer_close","cell_deps":policy()["funding_deps"],"node":node_view(ready,&stalled,phase.is_pending())})).await.is_err());
    let mut escalation = force.clone();
    escalation["node"] = node_view(ready, &stalled, phase.is_pending());
    for before in [&cooperative.private, &acknowledged.private, &peer.private] {
        let unilateral = next(before, escalation.clone(), "Closing").await;
        assert_eq!(output(&unilateral)["value"]["force"], true);
        assert!(act(&unilateral.private, coop.clone()).await.is_err());
    }
    stalled["state"] = json!(ChannelState::ShuttingDown(
        fiber_json_types::ShuttingDownFlags(8)
    ));
    escalation["node"] = node_view(ready, &stalled, phase.is_pending());
    assert!(act(&acknowledged.private, escalation).await.is_err());
    let closing = next(pending, force.clone(), "Closing").await;
    let same = next(&closing.private, force.clone(), "Closing").await;
    assert_eq!(output(&same)["value"], output(&closing)["value"]);
    let accepted = next(&same.private, json!({"kind":"close_accepted"}), "Closing").await;
    assert!(act(&accepted.private, force).await.is_err());
    let mut tx = observation["funding"]["transaction"].clone();
    tx["inputs"] = json!([{"since":"0x0","previous_output":outpoint}]);
    tx["outputs"].as_array_mut().unwrap().truncate(1);
    tx["outputs_data"].as_array_mut().unwrap().truncate(1);
    tx["outputs"][0]["lock"] = policy()["shutdown"].clone();
    let mut spent = observation.clone();
    spent["live"] = Value::Null;
    spent["spend"] = mined(&tx);
    let mut row = row.clone();
    row["shutdown_transaction_hash"] = spent["spend"]["hash"].clone();
    row["state"] = json!(ChannelState::Closed(CloseFlags(CloseFlags::COOPERATIVE)));
    next(
        &cooperative.private,
        reconcile(&spent, &node_view(ready, &row, false), false),
        "Closing",
    )
    .await;
    let mut two_party = tx.clone();
    two_party["outputs"][0]["capacity"] = json!(format!("0x{:x}", 18_099_999_000u64));
    let mut remote = two_party["outputs"][0].clone();
    remote["lock"] = policy()["peer"].clone();
    two_party["outputs"].as_array_mut().unwrap().push(remote);
    two_party["outputs_data"]
        .as_array_mut()
        .unwrap()
        .push(json!(format!("0x{}", "00".repeat(16))));
    spent["spend"] = mined(&two_party);
    row["shutdown_transaction_hash"] = spent["spend"]["hash"].clone();
    let mut shallow = spent.clone();
    let mut replaced = two_party.clone();
    replaced["outputs"][0]["capacity"] = json!(format!("0x{:x}", 18_099_999_100u64));
    shallow["spend"] = mined(&replaced);
    shallow["spend"]["confirmations"] = json!(1);
    let observed = next(
        &cooperative.private,
        reconcile(&shallow, &Value::Null, false),
        "Closing",
    )
    .await;
    assert!(act(&observed.private, coop.clone()).await.is_err());
    let live = next(
        &observed.private,
        reconcile(observation, &coop["node"], false),
        "Closing",
    )
    .await;
    let retried = next(&live.private, coop, "Closing").await;
    assert_eq!(output(&retried)["value"], output(&cooperative)["value"]);
    next(
        &observed.private,
        reconcile(&spent, &node_view(ready, &row, false), false),
        "Closed",
    )
    .await;
    row["state"] = json!(ChannelState::Closed(CloseFlags(
        CloseFlags::UNCOOPERATIVE_LOCAL
    )));
    let wrong_spend = next(
        &closing.private,
        reconcile(&spent, &node_view(ready, &row, false), false),
        "Closing",
    )
    .await;
    assert_eq!(
        checkpoint(&wrong_spend.private)["problem"]["reason"],
        "ChainConflict"
    );
    spent["spend"] = mined(commitment);
    row["shutdown_transaction_hash"] = spent["spend"]["hash"].clone();
    let offline = next(ready, reconcile(&spent, &Value::Null, false), "Closing").await;
    assert_eq!(
        checkpoint(&offline.private)["problem"]["status"],
        "Recoverable"
    );
    row["state"] = json!(ChannelState::Closed(CloseFlags(
        CloseFlags::UNCOOPERATIVE_LOCAL | CloseFlags::WAITING_ONCHAIN_SETTLEMENT
    )));
    let wait = next(
        &closing.private,
        reconcile(&spent, &node_view(pending, &row, false), false),
        "Closing",
    )
    .await;
    row["state"] = json!(ChannelState::Closed(CloseFlags(
        CloseFlags::UNCOOPERATIVE_LOCAL
    )));
    let final_node = node_view(pending, &row, false);
    next(
        &wait.private,
        reconcile(&spent, &final_node, false),
        "Closing",
    )
    .await;
    tx["inputs"][0]["previous_output"]["tx_hash"] = spent["spend"]["hash"].clone();
    tx["outputs"][0]["capacity"] = commitment["outputs"][0]["capacity"].clone();
    spent["settlements"] = json!([mined(&tx)]);
    let mut sponsored = spent.clone();
    let mut claim = tx.clone();
    let mut source = tx.clone();
    source["inputs"][0]["previous_output"] =
        json!({"tx_hash":format!("0x{}", "99".repeat(32)),"index":"0x0"});
    source["outputs"][0]["type"] = Value::Null;
    source["outputs_data"][0] = json!("0x");
    source["outputs"][0]["capacity"] = json!(format!("0x{:x}", 20_000_000_000u64));
    let parent = mined(&source);
    claim["inputs"].as_array_mut().unwrap().push(json!({
        "since":"0x0","previous_output":{"tx_hash":parent["hash"],"index":"0x0"}
    }));
    sponsored["settlements"] = json!([mined(&claim)]);
    next(
        &wait.private,
        reconcile(&sponsored, &final_node, false),
        "Closing",
    )
    .await;
    sponsored["sponsors"] = json!([parent]);
    next(
        &wait.private,
        reconcile(&sponsored, &final_node, false),
        "Closing",
    )
    .await;
    claim["outputs"][0]["capacity"] = json!(format!("0x{:x}", 56_199_998_000u64));
    sponsored["settlements"] = json!([mined(&claim)]);
    next(
        &wait.private,
        reconcile(&sponsored, &final_node, false),
        "Closed",
    )
    .await;
    for (pointer, wrong) in [
        ("/outputs/0/lock", policy()["peer"].clone()),
        ("/outputs/0/capacity", json!("0x1")),
        ("/outputs_data/0", json!(format!("0x{}", "00".repeat(16)))),
        ("/inputs/0/previous_output", outpoint.clone()),
    ] {
        let mut changed = tx.clone();
        *changed.pointer_mut(pointer).unwrap() = wrong;
        let mut invalid = spent.clone();
        invalid["settlements"] = json!([mined(&changed)]);
        next(
            &wait.private,
            reconcile(&invalid, &final_node, false),
            "Closing",
        )
        .await;
    }
    let mut early = spent.clone();
    early["settlements"][0]["confirmations"] = json!(3);
    next(
        &wait.private,
        reconcile(&early, &final_node, false),
        "Closing",
    )
    .await;
    early["settlements"] = json!([mined(&tx), mined(&tx)]);
    next(
        &wait.private,
        reconcile(&early, &final_node, false),
        "Closing",
    )
    .await;
    row["state"] = json!(ChannelState::Closed(CloseFlags(
        CloseFlags::UNCOOPERATIVE_LOCAL | CloseFlags::WAITING_ONCHAIN_SETTLEMENT
    )));
    next(
        &wait.private,
        reconcile(&spent, &node_view(pending, &row, false), false),
        "Closing",
    )
    .await;
    let closed = next(
        &wait.private,
        reconcile(&spent, &final_node, false),
        "Closed",
    )
    .await;
    reopen(&closed.private, &final_node).await;
    assert!(act(
        &closed.private,
        json!({"kind":"problem","reason":"UnknownOutcome"})
    )
    .await
    .is_err());

    let mut other = observation["funding"]["transaction"].clone();
    other["outputs"][0]["lock"] = policy()["wallet"].clone();
    let mut conflict = json!({"type":"conflict","spender":mined(&other)});
    let missing = next(
        dispatch,
        reconcile(&conflict, &Value::Null, false),
        "FundingDispatchRecorded",
    )
    .await;
    assert_eq!(
        checkpoint(&missing.private)["problem"]["status"],
        "Recoverable"
    );
    row["state"] = json!(ChannelState::Closed(CloseFlags(
        CloseFlags::FUNDING_ABORTED
    )));
    row["shutdown_transaction_hash"] = Value::Null;
    let abort = node_view(dispatch, &row, true);
    conflict["spender"]["confirmations"] = json!(3);
    let early = next(
        dispatch,
        reconcile(&conflict, &abort, false),
        "FundingDispatchRecorded",
    )
    .await;
    assert_eq!(
        checkpoint(&early.private)["problem"]["status"],
        "Recoverable"
    );
    conflict["spender"]["confirmations"] = json!(4);
    for (field, value) in [
        ("local_balance", json!("0x1")),
        ("remote_balance", json!("0x1")),
        (
            "latest_commitment_transaction_hash",
            json!(format!("0x{}", "44".repeat(32))),
        ),
    ] {
        let mut wrong = row.clone();
        wrong[field] = value;
        let blocked = next(
            dispatch,
            reconcile(&conflict, &node_view(dispatch, &wrong, true), false),
            "FundingDispatchRecorded",
        )
        .await;
        assert_eq!(
            checkpoint(&blocked.private)["problem"]["status"],
            "Recoverable"
        );
    }
    let only_pending = pending_abort(&row);
    let retired = next(
        dispatch,
        reconcile(&conflict, &only_pending, false),
        "FundingDispatchRecorded",
    )
    .await;
    reopen(&retired.private, &only_pending).await;
    let terminal = next(
        dispatch,
        reconcile(&conflict, &abort, false),
        "FundingDispatchRecorded",
    )
    .await;
    reopen(&terminal.private, &abort).await;
    assert_eq!(
        checkpoint(&terminal.private)["problem"],
        json!({"status":"Failed","reason":"FundingAborted"})
    );
    conflict["spender"] = observation["funding"].clone();
    assert!(act(dispatch, reconcile(&conflict, &abort, false))
        .await
        .is_err());
}
