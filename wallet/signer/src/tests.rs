use super::*;
mod recovery;
mod v2;
use fiber_lsp_sdk::{SignerStore, TenantRegistryPayload, TenantRegistrySignature};
use fiber_types::{Hash256, Privkey};

const TIME: u64 = 1_800_000_000_000;
const PROFILE: &str = "1111111111111111111111111111111111111111111111111111111111111111";

// All keys, RPC results and credentials used by these tests are synthetic.
fn node() -> Pubkey {
    Privkey::from(&[7; 32]).pubkey()
}

async fn apply(private: &[u8], command: Value) -> Result<Transition> {
    run(
        private,
        PROFILE,
        &hex::encode(node().0),
        &command.to_string(),
        TIME,
    )
    .await
}

fn output(t: &Transition) -> Value {
    serde_json::from_str(&t.reply).unwrap()
}

fn finish_command(id: &Value, result: &Value) -> Value {
    json!({"type":"finish", "id":id, "result":result.to_string()})
}

async fn enrollment() -> (Transition, Value, Value) {
    let new = apply(&[], json!({"type":"create"})).await.unwrap();
    let info = output(&new);
    let start = apply(&new.private, json!({"type":"begin"})).await.unwrap();
    let id = output(&start)["request_id"].clone();
    let result = json!({
        "tenant": {
            "root_signer_pubkey": info["root"], "tenant_id": info["tenant"],
            "invoice_pubkey": Privkey::from(&[12;32]).pubkey(), "runtime_status":"cold",
            "created_at":"0x1", "channels": []
        },
        "expires_at_ms": format!("0x{:x}", TIME + 5000), "access_token":"synthetic"
    });
    (start, id, result)
}

#[tokio::test]
async fn proof_is_bound_to_this_node_root_request_and_time() {
    let (start, _, _) = enrollment().await;
    let params: fiber_json_types::RegisterLspTenantParams =
        serde_json::from_str(&start.reply).unwrap();
    let root = Pubkey::try_from(params.root_signer_pubkey).unwrap();
    let signature =
        TenantRegistrySignature::from_slice(&hex::decode(params.signature).unwrap()).unwrap();
    let id: Hash256 = params.request_id.into();
    let request: [u8; 32] = id.into();
    let other = Privkey::from(&[8; 32]).pubkey();
    let verify = |node, root, request, time| {
        TenantRegistryPayload::new(node, root, request, time)
            .verify_signature(&signature)
            .is_ok()
    };
    assert!(verify(node(), root, request, TIME));
    assert!(!verify(other, root, request, TIME));
    assert!(!verify(node(), other, request, TIME));
    assert!(!verify(node(), root, [0; 32], TIME));
    assert!(!verify(node(), root, request, TIME + 1));
}

#[tokio::test]
async fn fresh_proof_fences_lost_response_and_logout_preserves_identity() {
    let (start, old, result) = enrollment().await;
    let retry = apply(&start.private, json!({"type":"begin"}))
        .await
        .unwrap();
    let id = &output(&retry)["request_id"];
    assert_ne!(id, &old);
    assert_eq!(
        output(&retry)["root_signer_pubkey"],
        output(&start)["root_signer_pubkey"]
    );
    assert!(apply(&retry.private, finish_command(&old, &result))
        .await
        .is_err());
    let ok = apply(&retry.private, finish_command(id, &result))
        .await
        .unwrap();
    assert!(apply(&ok.private, finish_command(id, &result))
        .await
        .is_err());
    assert!(!ok.reply.contains("synthetic"));
    let clear = apply(&ok.private, json!({"type":"clear"})).await.unwrap();
    assert_eq!(output(&clear)["tenant"], output(&ok)["tenant"]);
    assert!(output(&clear)["expires"].is_null());
    assert!(apply(&clear.private, json!({"type":"access"}))
        .await
        .is_err());
    let next = apply(&clear.private, json!({"type":"begin"}))
        .await
        .unwrap();
    let mut changed = result;
    changed["tenant"]["invoice_pubkey"] = json!(node());
    assert!(apply(
        &next.private,
        finish_command(&output(&next)["request_id"], &changed)
    )
    .await
    .is_err());
}

#[tokio::test]
async fn check_registration_fields_before_saving_credentials() {
    let (start, id, valid) = enrollment().await;
    for (path, value) in [
        ("/tenant/root_signer_pubkey", json!(node())),
        ("/tenant/tenant_id", json!("00".repeat(32))),
        ("/tenant/invoice_pubkey", json!("00".repeat(33))),
        ("/tenant/runtime_status", json!("unknown")),
        ("/access_token", json!("")),
        ("/access_token", json!("bad\nheader")),
        ("/expires_at_ms", json!(format!("0x{TIME:x}"))),
        ("/expires_at_ms", json!("0xffffffffffffffff")),
    ] {
        let mut changed = valid.clone();
        *changed.pointer_mut(path).unwrap() = value;
        assert!(
            apply(&start.private, finish_command(&id, &changed))
                .await
                .is_err(),
            "{path}"
        );
    }
    for raw in [
        valid.to_string().replacen('{', "{\"extra\":true,", 1),
        valid
            .to_string()
            .replacen('{', "{\"access_token\":\"duplicate\",", 1),
    ] {
        assert!(apply(
            &start.private,
            json!({"type":"finish","id":id,"result":raw})
        )
        .await
        .is_err());
    }
    let ok = apply(&start.private, finish_command(&id, &valid))
        .await
        .unwrap();
    let key = hex::encode(node().0);
    assert!(run(
        &ok.private,
        PROFILE,
        &key,
        r#"{"type":"access"}"#,
        TIME + 5000
    )
    .await
    .is_err());
    assert!(run(
        &ok.private,
        &"22".repeat(32),
        &key,
        r#"{"type":"inspect"}"#,
        TIME
    )
    .await
    .is_err());
    assert!(apply(&ok.private, json!({"type":"create"})).await.is_err());
}

#[tokio::test]
async fn private_v2_nonce_pool_survives_reloads_and_renewal_for_exactly_one_intent() {
    let (start, id, result) = enrollment().await;
    let mut command = json!({"type":"allocate","intent":{
        "operation": "0a".repeat(16), "tenant":result["tenant"]["tenant_id"], "chain": PUDGE,
        "asset":{"codeHash":RUSD_CODE,"hashType":"type","args":RUSD_ARGS},
        "amount":"1000000","expires":TIME+60000,"counterparty":node()
    }});
    assert!(apply(&start.private, command.clone()).await.is_err());
    let ok = apply(&start.private, finish_command(&id, &result))
        .await
        .unwrap();
    let first = apply(&ok.private, command.clone()).await.unwrap();
    let value = output(&first);
    let pool = value["v2_nonces"].as_array().unwrap();
    assert_eq!(pool.len(), 64);
    assert_eq!(
        pool.iter().collect::<std::collections::HashSet<_>>().len(),
        64
    );
    assert!(value["channel_announcement_nonce"].is_null());
    let renew = apply(&first.private, json!({"type":"begin"}))
        .await
        .unwrap();
    let resumed = apply(
        &renew.private,
        finish_command(&output(&renew)["request_id"], &result),
    )
    .await
    .unwrap();
    assert_eq!(output(&resumed)["pending"], command["intent"]);
    let retry = apply(&resumed.private, command.clone()).await.unwrap();
    assert!(output(&retry) == value);
    command["intent"]["amount"] = json!("1000001");
    assert!(apply(&retry.private, command).await.is_err());
    let mut saved: Value = serde_json::from_slice(&resumed.private).unwrap();
    saved["records"] = json!({});
    assert!(apply(
        &serde_json::to_vec(&saved).unwrap(),
        json!({"type":"inspect"})
    )
    .await
    .is_err());
}

#[tokio::test]
async fn store_compares_opaque_bytes_before_mutation() {
    let tx = Transaction::default();
    assert!(tx.insert_if_absent(b"k", b"first").await.unwrap());
    assert!(!tx.insert_if_absent(b"k", b"other").await.unwrap());
    assert!(tx
        .compare_and_swap(b"k", Some(b"first"), b"second")
        .await
        .unwrap());
    assert!(!tx
        .compare_and_swap(b"k", Some(b"first"), b"stale")
        .await
        .unwrap());
    let reopened = Transaction::start(tx.finish().unwrap());
    assert_eq!(reopened.get(b"k").await.unwrap().unwrap(), b"second");
}
