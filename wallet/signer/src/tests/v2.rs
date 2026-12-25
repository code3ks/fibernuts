//! Synthetic opening verified by the SDK using independently supplied test cells.
use super::*;
pub(super) mod payment;
use ckb_types::{
    core::{EpochNumberWithFraction, TransactionBuilder},
    packed::{CellDep, CellInput, CellOutput, OutPoint, Script},
    prelude::*,
};
use fiber_json_types::{
    ChannelSigningStatus, ChannelSigningTransition, ChannelState, GetChannelSigningStatusResult,
    NegotiatingFundingFlags, SigningCommitmentFlags, SigningSettlement,
    SubmitChannelSignatureParams,
};
use fiber_lsp_sdk::{
    json::{musig2_to_rpc, session_evidence_to_rpc},
    Musig2SignableContent, Musig2SigningContent, NoncePurpose, NonceSlot, SigningSessionEvidence,
};
use fiber_types::{
    blake2b_hash_with_salt, settlement_witness_hash, ChannelFeatures, InMemorySigner,
    SettlementData, V2NonceBinding,
};
use musig2::{AggNonce, KeyAggContext, PartialSignature, SecNonce};

fn lock_prefix(keys: [Pubkey; 2]) -> Vec<u8> {
    let aggregate = KeyAggContext::new(keys).unwrap();
    let point: musig2::secp::Point = aggregate.aggregated_pubkey();
    blake2b_hash_with_salt(&point.serialize_xonly(), &[])[..20].to_vec()
}

fn channel_row(outpoint: String, channel: [u8; 32], total: u128) -> Value {
    let id = hex::encode(channel);
    json!({
        "channel_id":format!("0x{id}"),"pubkey":node(),"is_public":false,
        "is_acceptor":false,"is_one_way":false,"channel_outpoint":outpoint,
        "funding_udt_type_script":asset_script(),"channel_features":"0x1",
        "state": ChannelState::NegotiatingFunding(NegotiatingFundingFlags(NegotiatingFundingFlags::AWAITING_EXTERNAL_FUNDING)),
        "local_balance":format!("0x{total:x}"),"remote_balance":"0x0","received_tlc_balance":"0x0","offered_tlc_balance":"0x0",
        "pending_tlcs":[],"latest_commitment_transaction_hash":null,"created_at":"0x1","enabled":true,
        "tlc_expiry_delta":"0x0","tlc_fee_proportional_millionths":"0x0","shutdown_transaction_hash":null,
        "failure_detail":null
    })
}

async fn inventory(private: &[u8], row: &Value, pending: Value) -> Result<Value> {
    let result = apply(
        private,
        json!({
            "type":"channels", "requested":row["channel_id"],
            "all":json!({"channels":[row]}).to_string(),
            "pending":json!({"channels":pending}).to_string(),
        }),
    )
    .await?;
    Ok(output(&result)["opening"].clone())
}

async fn check_inventory(private: &[u8], row: &Value) {
    assert!(inventory(private, row, json!([])).await.is_err());
    assert!(inventory(private, row, json!([row, row])).await.is_err());
    for (key, value) in [
        ("pubkey", json!(Privkey::from(&[3; 32]).pubkey())),
        ("channel_id", json!(format!("0x{}", "55".repeat(32)))),
        ("channel_outpoint", json!(format!("0x{}", "55".repeat(36)))),
        ("funding_udt_type_script", Value::Null),
        ("is_public", json!(true)),
        ("is_acceptor", json!(true)),
        ("is_one_way", json!(true)),
        ("channel_features", json!("0x0")),
        ("extra", json!(false)),
    ] {
        let mut changed = row.clone();
        changed[key] = value;
        assert!(
            inventory(private, &changed, json!([changed]))
                .await
                .is_err(),
            "{key}"
        );
    }
    for (key, value) in [
        ("local_balance", json!("0x10")),
        ("offered_tlc_balance", json!("0x1")),
        ("received_tlc_balance", json!("0x1")),
        ("failure_detail", json!("failed")),
        (
            "latest_commitment_transaction_hash",
            json!(format!("0x{}", "99".repeat(32))),
        ),
    ] {
        let mut changed = row.clone();
        changed[key] = value;
        assert!(
            inventory(private, row, json!([changed])).await.is_err(),
            "{key}"
        );
        assert!(
            inventory(private, &changed, json!([changed]))
                .await
                .unwrap()
                .is_null(),
            "{key}"
        );
    }
    for stage in [
        ChannelState::ChannelReady,
        ChannelState::Closed(fiber_json_types::CloseFlags(
            fiber_json_types::CloseFlags::COOPERATIVE,
        )),
        ChannelState::ShuttingDown(fiber_json_types::ShuttingDownFlags(0)),
        ChannelState::NegotiatingFunding(NegotiatingFundingFlags(
            NegotiatingFundingFlags::OUR_INIT_SENT,
        )),
        ChannelState::ShuttingDown(fiber_json_types::ShuttingDownFlags(5)),
        ChannelState::CollaboratingFundingTx(fiber_json_types::CollaboratingFundingTxFlags(9)),
        ChannelState::Stale,
        ChannelState::SigningCommitment(SigningCommitmentFlags(
            SigningCommitmentFlags::COMMITMENT_SIGNED_SENT,
        )),
    ] {
        let mut changed = row.clone();
        changed["state"] = json!(stage);
        let pending = if stage.is_pending() {
            json!([changed])
        } else {
            json!([])
        };
        assert!(inventory(private, &changed, pending)
            .await
            .unwrap()
            .is_null());
    }
}

// Simulate the other side from public opening material alone. An empty
// browser can now drive the complete flow without importing a test signer.
fn peer_opening(material: fiber_json_types::ChannelOpenSignerMaterial, total: u128) -> Value {
    let funding_pubkey: Pubkey = material.base_public_keys.funding_pubkey.try_into().unwrap();
    let tlc_base_key: Pubkey = material.base_public_keys.tlc_base_key.try_into().unwrap();
    let peer = InMemorySigner::generate_from_seed(b"synthetic test peer");
    let remote_key = peer.funding_key.pubkey();
    let mut participants = [funding_pubkey, remote_key];
    participants.sort();
    let mut pair = [
        tlc_base_key.serialize(),
        peer.tlc_base_key.pubkey().serialize(),
    ];
    pair.sort();
    let channel = blake2b_hash_with_salt(&pair.concat(), &[]);
    let input = OutPoint::new([21; 32].pack(), 1);
    let asset = Script::new_builder()
        .code_hash(
            ckb_types::packed::Byte32::from_slice(&hex::decode(&RUSD_CODE[2..]).unwrap()).unwrap(),
        )
        .hash_type(1u8)
        .args(hex::decode(&RUSD_ARGS[2..]).unwrap().pack())
        .build();
    let capacity = 36_200_000_000u64;
    // RC2 can emit its exact set in either order.
    let deps: Vec<ckb_jsonrpc_types::CellDep> =
        serde_json::from_value(recovery::policy()["funding_deps"].clone()).unwrap();
    let wallet: ckb_jsonrpc_types::Script =
        serde_json::from_value(recovery::policy()["wallet"].clone()).unwrap();
    let wallet: Script = wallet.into();
    let placeholder = ckb_types::packed::WitnessArgs::new_builder()
        .lock(Some(ckb_types::bytes::Bytes::from(vec![0; 65])).pack())
        .build()
        .as_bytes();
    let funding = TransactionBuilder::default()
        .set_cell_deps(deps.into_iter().rev().map(Into::into).collect())
        .input(CellInput::new(input.clone(), 0))
        .input(CellInput::new(OutPoint::new([25; 32].pack(), 0), 0))
        .input(CellInput::new(OutPoint::new([22; 32].pack(), 0), 0))
        .output(
            CellOutput::new_builder()
                .capacity(capacity)
                .lock(
                    Script::new_builder()
                        .code_hash([19; 32].pack())
                        .hash_type(1u8)
                        .args(lock_prefix(participants).pack())
                        .build(),
                )
                .type_(Some(asset.clone()).pack())
                .build(),
        )
        .output_data(total.to_le_bytes().to_vec().pack())
        .output(
            CellOutput::new_builder()
                .capacity(14_400_000_000u64)
                .lock(wallet.clone())
                .type_(Some(asset.clone()).pack())
                .build(),
        )
        .output_data((1_500_000u128 - total).to_le_bytes().to_vec().pack())
        .output(
            CellOutput::new_builder()
                .capacity(6_899_996_000u64)
                .lock(wallet)
                .build(),
        )
        .output_data(Vec::<u8>::new().pack())
        .witness(placeholder.clone().pack())
        .witness(Vec::<u8>::new().pack())
        .witness(placeholder.pack())
        .build()
        .data();
    let lock = Script::new_builder()
        .code_hash([23; 32].pack())
        .hash_type(1u8)
        .build();
    let delay = (0xa000_0000_0000_0000u64 | EpochNumberWithFraction::new(1, 0, 1).full_value())
        .to_le_bytes();
    let fee = TransactionBuilder::default()
        .cell_dep(CellDep::default())
        .input(CellInput::default())
        .output(
            CellOutput::new_builder()
                .lock(lock.clone().as_builder().args([0u8; 58].pack()).build())
                .type_(Some(asset).pack())
                .build(),
        )
        .output_data([0u8; 16].pack())
        .witness([0u8; 112].pack())
        .build()
        .data()
        .serialized_size_in_block() as u64;
    let proposal = json!({
        "channel_id":format!("0x{}",hex::encode(channel)),
        "unsigned_funding_tx":ckb_jsonrpc_types::Transaction::from(funding.clone()),
        "opening_context":{
            "remote_funding_key":remote_key, "remote_settlement_key":peer.tlc_base_key.pubkey(),
            "remote_shutdown_script":recovery::policy()["peer"], "commitment_delay_epoch":"0x10000000001",
            "commitment_fee_rate":"0x3e8","local_amount":format!("0x{total:x}"),"remote_amount":"0x0",
            "local_reserved_ckb_amount":format!("0x{:x}",capacity/2),
            "remote_reserved_ckb_amount":format!("0x{:x}",capacity/2),
        }
    });
    let outpoint = format!(
        "0x{}00000000",
        hex::encode(funding.calc_tx_hash().as_slice())
    );
    let mut row = channel_row(outpoint, channel, total);
    let mut vectors = Vec::new();
    let aggregate = KeyAggContext::new(participants).unwrap();
    for (index, remote) in [false, true].into_iter().enumerate() {
        let mut args = lock_prefix(if remote {
            [funding_pubkey, remote_key]
        } else {
            [remote_key, funding_pubkey]
        });
        let balances = SettlementData {
            local_amount: total,
            remote_amount: 0,
            tlcs: vec![],
        };
        args.extend(delay);
        args.extend(1u64.to_be_bytes());
        args.extend(settlement_witness_hash(
            &balances,
            remote,
            tlc_base_key,
            peer.tlc_base_key.pubkey(),
        ));
        args.extend([0, ChannelFeatures::V2.bits()]);
        let commitment = TransactionBuilder::default()
            .input(CellInput::new(OutPoint::new(funding.calc_tx_hash(), 0), 0))
            .output(
                funding
                    .raw()
                    .outputs()
                    .get(0)
                    .unwrap()
                    .as_builder()
                    .capacity(capacity - fee)
                    .lock(lock.clone().as_builder().args(args.pack()).build())
                    .build(),
            )
            .output_data(funding.raw().outputs_data().get(0).unwrap())
            .build()
            .data();
        let tx_hash = format!("0x{}", hex::encode(commitment.calc_tx_hash().as_slice()));
        let content = Musig2SignableContent::CommitmentTransaction(commitment.clone());
        let message = content.signing_message();
        let nonce = musig2::PubNonce::from_bytes(&material.v2_nonces[index]).unwrap();
        let mut entropy = [0; 32];
        getrandom::fill(&mut entropy).unwrap();
        let peer_secret = SecNonce::build(entropy).build();
        let peer_public_nonce = peer_secret.public_nonce();
        let agg_nonce = AggNonce::sum([nonce.clone(), peer_public_nonce.clone()]);
        let peer_partial_signature = (!remote).then(|| {
            musig2::sign_partial(
                &aggregate,
                peer.funding_key.clone(),
                peer_secret,
                &agg_nonce,
                message,
            )
            .unwrap()
        });
        let status = GetChannelSigningStatusResult {
            channel_id: Hash256::from(channel).into(),
            status: ChannelSigningStatus::SignatureRequired {
                request_id: Hash256::from([55 + index as u8; 32]).into(),
                transition: if remote {
                    ChannelSigningTransition::SendCommitmentSigned
                } else {
                    ChannelSigningTransition::CompleteReceivedCommitment
                },
                content: musig2_to_rpc(&Musig2SigningContent {
                    v2: Some(V2NonceBinding {
                        channel_id: channel.into(),
                        owner: if remote { remote_key } else { funding_pubkey },
                        public_nonce: nonce.clone(),
                    }),
                    slot: NonceSlot {
                        purpose: NoncePurpose::Commitment,
                        commitment_number: 1,
                    },
                    commitment_counter: None,
                    key_agg_ctx: aggregate.clone(),
                    agg_nonce: agg_nonce.clone(),
                    content,
                }),
                session_evidence: session_evidence_to_rpc(&SigningSessionEvidence {
                    peer_public_nonce,
                    peer_partial_signature,
                }),
                settlement: Some(SigningSettlement {
                    local_amount: total,
                    remote_amount: 0,
                    local_settlement_pubkey: tlc_base_key.into(),
                    remote_settlement_pubkey: peer.tlc_base_key.pubkey().into(),
                    for_remote: remote,
                    tlcs: vec![],
                }),
            },
        };
        vectors.push(json!({"row":row,"status":status,
                "commitment":ckb_jsonrpc_types::Transaction::from(commitment)}));
        if !remote {
            row["state"] = json!(ChannelState::SigningCommitment(SigningCommitmentFlags(
                SigningCommitmentFlags::THEIR_COMMITMENT_SIGNED_SENT
            ),));
            row["latest_commitment_transaction_hash"] = json!(tx_hash);
        }
    }
    row["state"] = json!(ChannelState::SigningCommitment(SigningCommitmentFlags(
        SigningCommitmentFlags::COMMITMENT_SIGNED_SENT
    )));
    json!({"complete":row,"vectors":vectors,"proposal":proposal,"inputs":recovery::inputs(&proposal)})
}

fn verify_response(
    status: &GetChannelSigningStatusResult,
    response: SubmitChannelSignatureParams,
    funding: Pubkey,
    nonce: &musig2::PubNonce,
) {
    let ChannelSigningStatus::SignatureRequired {
        content,
        request_id,
        ..
    } = &status.status
    else {
        panic!("missing simulated signing request");
    };
    assert_eq!(status.channel_id, response.channel_id);
    assert_eq!(request_id, &response.request_id);
    let signed = fiber_lsp_sdk::json::musig2_from_rpc(content.clone()).unwrap();
    musig2::verify_partial(
        &signed.key_agg_ctx,
        PartialSignature::from_slice(&response.partial_signature).unwrap(),
        &signed.agg_nonce,
        funding,
        nonce,
        signed.content.signing_message(),
    )
    .unwrap();
}

#[tokio::test]
async fn peer_uses_only_the_requested_public_nonces() {
    #[cfg(unix)]
    if let Some(path) = std::env::var_os("FIBERNUTS_SYNTHETIC_SIGNER_SOCKET") {
        let socket = std::os::unix::net::UnixStream::connect(path).unwrap();
        let input: Value = serde_json::from_reader(&socket).unwrap();
        let material: fiber_json_types::ChannelOpenSignerMaterial =
            serde_json::from_value(input["opening"]["material"].clone()).unwrap();
        let total = u128::from(input["opening"]["total"].as_u64().unwrap());
        if let Some(params) = input.pointer("/check/payment") {
            let hash = serde_json::from_value(params["hash"].clone()).unwrap();
            serde_json::to_writer(
                socket,
                &payment::resolution(
                    material,
                    hash,
                    params["now"].as_u64().unwrap(),
                    total,
                    (params["refund"] == true).then_some(5_000),
                ),
            )
            .unwrap();
        } else if let Some(check) = input.get("check") {
            let index = check["index"].as_u64().unwrap() as usize;
            verify_response(
                &serde_json::from_value(check["status"].clone()).unwrap(),
                serde_json::from_value(check["response"].clone()).unwrap(),
                material.base_public_keys.funding_pubkey.try_into().unwrap(),
                &musig2::PubNonce::from_bytes(&material.v2_nonces[index]).unwrap(),
            );
            serde_json::to_writer(socket, &true).unwrap();
        } else {
            serde_json::to_writer(socket, &peer_opening(material, total)).unwrap();
        }
        return;
    }
    let (_, pending) = recovery::prepare().await;
    let public = output(&pending)["value"]["request"]["external_channel_signer"].clone();
    let peer = peer_opening(serde_json::from_value(public.clone()).unwrap(), 1_000_000);
    for i in 0..2 {
        let source = &public["v2_nonces"][i];
        assert!(source.is_string());
        assert_eq!(
            &peer["vectors"][i]["status"]["status"]["content"]["v2"]["public_nonce"],
            source
        );
    }
}

#[tokio::test]
async fn verifies_both_v2_lanes_and_replays_only_the_committed_receipt() {
    let (_, pending) = recovery::prepare().await;
    let mut state: State = serde_json::from_slice(&pending.private).unwrap();
    let store = Transaction::start(std::mem::take(&mut state.records));
    let root = RootSigner::open(RootKey::import(state.root).unwrap(), store.clone())
        .await
        .unwrap();
    let key_id = state.session.pending.take().unwrap();
    let signer = root.open_channel(key_id).await.unwrap();
    let material = signer.channel_open_material(false).await.unwrap();
    let mut peer = peer_opening(open_material_to_rpc(&material), 1_000_000);
    let proposal = peer["proposal"].clone();
    let bound = recovery::bind(&pending.private, &proposal).await;
    let state: State = serde_json::from_slice(&bound.private).unwrap();
    let vectors = peer["vectors"].as_array_mut().unwrap();
    recovery::rejected(&bound.private, &vectors[0]["row"], &proposal).await;
    let mut restored = serde_json::to_vec(&state).unwrap();
    let initial = restored.clone();
    for (index, vector) in vectors.iter_mut().enumerate() {
        let remote = index == 1;
        let row = &vector["row"];
        let status: GetChannelSigningStatusResult =
            serde_json::from_value(vector["status"].clone()).unwrap();
        if remote {
            assert!(inventory(&initial, row, json!([row]))
                .await
                .unwrap()
                .is_null());
        }
        check_inventory(&restored, row).await;
        let expected = inventory(&restored, row, json!([row])).await.unwrap();
        let raw = serde_json::to_string(&status).unwrap();
        let review = json!({"type":"review","status":raw});
        assert_eq!(expected["transition"], json!(status.status)["transition"]);
        if remote {
            assert!(apply(&initial, review.clone()).await.is_err());
        }
        assert!(apply(&pending.private, review.clone()).await.is_err());
        let prepared = apply(&restored, review.clone()).await.unwrap();
        let confirm =
            json!({"type":"confirm","status":raw,"approval":output(&prepared)["approval"]});
        assert_eq!(output(&prepared)["channel"], json!(status.channel_id));
        assert_eq!(
            output(&prepared)["request"],
            json!(status.status)["request_id"]
        );
        for (path, value) in [
            (
                "/status/content/v2/channel_id",
                json!(format!("0x{}", "bb".repeat(32))),
            ),
            ("/status/content/v2/owner", json!(node())),
            ("/status/content/slot/commitment_number", json!("0x2")),
            ("/status/settlement/local_amount", json!("0x1")),
            ("/status/settlement/for_remote", json!(!remote)),
            ("/status/transition", json!("SendClosingSigned")),
        ] {
            let mut changed = serde_json::to_value(&status).unwrap();
            *changed.pointer_mut(path).unwrap() = value;
            let mut substituted = confirm.clone();
            substituted["status"] = json!(changed.to_string());
            assert!(
                apply(&prepared.private, substituted).await.is_err(),
                "{path}"
            );
            assert!(
                apply(
                    &restored,
                    json!({"type":"review","status":changed.to_string()})
                )
                .await
                .is_err(),
                "{path}"
            );
        }
        let mut fresh = serde_json::to_value(&status).unwrap();
        fresh["status"]["request_id"] = json!(Hash256::from([92; 32]));
        let replacement = json!({"type":"review","status":fresh.to_string()});
        let updated = apply(&prepared.private, replacement.clone()).await.unwrap();
        assert_ne!(output(&updated)["approval"], output(&prepared)["approval"]);
        assert!(apply(&updated.private, confirm.clone()).await.is_err());
        let mut stale = confirm.clone();
        stale["status"] = json!(fresh.to_string());
        assert!(apply(&updated.private, stale).await.is_err());
        assert!(apply(&restored, confirm.clone()).await.is_err());
        let mut altered = confirm.clone();
        altered["approval"] = json!("00".repeat(32));
        assert!(apply(&prepared.private, altered).await.is_err());
        assert!(run(
            &prepared.private,
            PROFILE,
            &hex::encode(node().0),
            &confirm.to_string(),
            TIME + 4500
        )
        .await
        .is_err());
        let signed = apply(&prepared.private, confirm.clone()).await.unwrap();
        assert!(apply(&signed.private, replacement).await.is_err());
        recovery::interrupted_review(&prepared.private, row, &proposal, remote).await;
        recovery::interrupted_review(&signed.private, row, &proposal, remote).await;
        let response: SubmitChannelSignatureParams = serde_json::from_str(&signed.reply).unwrap();
        verify_response(
            &status,
            response,
            material.base_public_keys.funding_pubkey,
            &material.v2_nonces[index],
        );
        vector["partial"] = output(&signed)["partial_signature"].clone();
        let retry = apply(&signed.private, confirm.clone()).await.unwrap();
        assert!(signed.reply == retry.reply);
        let saved = apply(&retry.private, review.clone()).await.unwrap();
        assert_eq!(output(&saved)["signed"], true);
        let info = apply(&saved.private, json!({"type":"inspect"}))
            .await
            .unwrap();
        assert_eq!(output(&info)["unresolved"], true);
        let mut changed = serde_json::to_value(&status).unwrap();
        changed["status"]["content"]["v2"]["public_nonce"] = json!(format!(
            "0x{}",
            hex::encode(material.v2_nonces[2].serialize())
        ));
        assert!(apply(
            &signed.private,
            json!({"type":"review","status":changed.to_string()})
        )
        .await
        .is_err());
        restored = retry.private.to_vec();
    }

    recovery::settle(
        &restored,
        &vectors[1]["row"],
        &proposal,
        &vectors[0]["commitment"],
    )
    .await;
    // Transfer only these unfunded, synthetic fixtures over a private socket.
    #[cfg(unix)]
    if let Some(path) = std::env::var_os("FIBERNUTS_SYNTHETIC_SIGNER_SOCKET") {
        peer["snapshot"] = json!(state);
        peer["now"] = json!(TIME);
        peer["pending"] = serde_json::from_slice(&pending.private).unwrap();
        peer["policy"] = recovery::policy();
        let socket = std::os::unix::net::UnixStream::connect(path).unwrap();
        serde_json::to_writer(socket, &peer).unwrap();
    }
}
