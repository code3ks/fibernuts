//! Synthetic peer for the native and browser payment tests. Only consumes
//! the public opening material, like a real peer.
use super::*;
use fiber_json_types::{
    ChannelOpenSignerMaterial, InboundTlcStatus, OutboundTlcStatus, SigningSettlementTlc, TlcStatus,
};
use fiber_types::{
    try_derive_tlc_pubkey, Attribute, CkbInvoice, CkbScript, Currency, HashAlgorithm, InvoiceData,
    SettlementTlc, TLCId,
};
use musig2::secp256k1::SECP256K1;

const CENT: u128 = 1_000_000;

fn invoice(hash: Hash256, inbound: bool, now: u64, mpp: bool, seconds: u64) -> Value {
    let payee = Privkey::from(&[if inbound { 12 } else { 11 }; 32]);
    let asset: ckb_jsonrpc_types::Script = serde_json::from_value(asset_script()).unwrap();
    let mut attrs = vec![
        Attribute::UdtScript(CkbScript(asset.into())),
        Attribute::PayeePublicKey(payee.pubkey().into()),
        Attribute::FinalHtlcMinimumExpiryDelta(86_400_000),
        Attribute::ExpiryTime(std::time::Duration::from_secs(seconds)),
        Attribute::HashAlgorithm(HashAlgorithm::CkbHash),
    ];
    if inbound {
        attrs.push(Attribute::TrampolineRouteHint(node().into()));
    }
    if mpp {
        attrs.push(Attribute::Feature(fiber_types::FeatureVector::default()));
    }
    let mut i = CkbInvoice {
        currency: Currency::Fibt,
        amount: Some(CENT),
        signature: None,
        data: InvoiceData {
            timestamp: now.into(),
            payment_hash: hash,
            attrs,
        },
    };
    i.update_signature(|msg| SECP256K1.sign_ecdsa_recoverable(msg, &payee.0))
        .unwrap();
    json!({"invoice_address":i.to_string(),"invoice":fiber_json_types::CkbInvoice::from(i)})
}

pub(in crate::tests) fn vectors(
    material: ChannelOpenSignerMaterial,
    incoming: Option<Hash256>,
    now: u64,
    total: u128,
) -> Value {
    resolution(material, incoming, now, total, None)
}

pub(in crate::tests) fn resolution(
    material: ChannelOpenSignerMaterial,
    incoming: Option<Hash256>,
    now: u64,
    total: u128,
    refund_fee: Option<u128>,
) -> Value {
    attempt(
        material,
        incoming,
        now,
        total,
        refund_fee.unwrap_or_default(),
        refund_fee.is_some(),
        0,
    )
}

pub(in crate::tests) fn attempt(
    material: ChannelOpenSignerMaterial,
    incoming: Option<Hash256>,
    now: u64,
    total: u128,
    fee: u128,
    cancelled: bool,
    id: u64,
) -> Value {
    let debit = CENT + fee;
    let opening = peer_opening(material.clone(), total);
    let inbound = incoming.is_some();
    let hash = incoming.unwrap_or_else(|| HashAlgorithm::CkbHash.hash([41; 32]).into());
    let expiry = now + 90_000_000 + id;
    let local: Pubkey = material.base_public_keys.funding_pubkey.try_into().unwrap();
    let base: Pubkey = material.base_public_keys.tlc_base_key.try_into().unwrap();
    let local_key =
        try_derive_tlc_pubkey(&base, &material.first_commitment_point.try_into().unwrap()).unwrap();
    let peer = InMemorySigner::generate_from_seed(b"synthetic test peer");
    let remote_key = peer.funding_key.pubkey();
    let remote_tlc = peer.derive_tlc_key(1).pubkey();
    let channel: fiber_json_types::Hash256 =
        serde_json::from_value(opening["proposal"]["channel_id"].clone()).unwrap();
    let mut vectors = vec![];
    let mut latest = Value::Null;
    let mut locked = Value::Null;
    for resolving in [false, true] {
        let version = 2 + (u64::from(inbound) + id) * 2 + u64::from(resolving);
        let local_amount = if resolving && (inbound != cancelled) {
            total
        } else {
            total - debit
        };
        let remote_amount = if resolving && (inbound == cancelled) {
            debit
        } else {
            0
        };
        for (remote, revoke) in [(false, false), (false, true), (true, false), (true, true)] {
            let index = 2 + (usize::from(inbound) + id as usize) * 8 + vectors.len();
            let mut keys = if remote {
                [local, remote_key]
            } else {
                [remote_key, local]
            };
            let template: ckb_jsonrpc_types::Transaction = serde_json::from_value(
                opening["vectors"][usize::from(remote)]["commitment"].clone(),
            )
            .unwrap();
            let template: ckb_types::packed::Transaction = template.into();
            let output = template.raw().outputs().get(0).unwrap();
            let mut args = output.lock().args().raw_data().to_vec();
            let (content, transition, settlement) = if revoke {
                let dest: ckb_jsonrpc_types::Script = serde_json::from_value(
                    recovery::policy()[if remote { "shutdown" } else { "peer" }].clone(),
                )
                .unwrap();
                args[28..36].copy_from_slice(&(version - 1).to_be_bytes());
                (
                    Musig2SignableContent::Revocation {
                        output: output.as_builder().lock(dest).build(),
                        output_data: template
                            .raw()
                            .outputs_data()
                            .get(0)
                            .unwrap()
                            .as_slice()
                            .to_vec(),
                        commitment_lock_script_args: args[..36].to_vec(),
                    },
                    if remote {
                        ChannelSigningTransition::CompleteReceivedRevokeAndAck
                    } else {
                        ChannelSigningTransition::SendRevokeAndAck
                    },
                    None,
                )
            } else {
                keys.sort();
                let tlc = SettlementTlc {
                    tlc_id: if remote == inbound {
                        TLCId::Received(id)
                    } else {
                        TLCId::Offered(id)
                    },
                    hash_algorithm: HashAlgorithm::CkbHash,
                    payment_hash: hash,
                    payment_amount: debit,
                    expiry,
                    local_key: None,
                    local_key_pubkey: Some(local_key),
                    local_key_commitment_number: Some(1),
                    remote_key: remote_tlc,
                };
                let data = SettlementData {
                    local_amount,
                    remote_amount,
                    tlcs: if resolving { vec![] } else { vec![tlc] },
                };
                args[28..36].copy_from_slice(&version.to_be_bytes());
                args[36..56].copy_from_slice(&settlement_witness_hash(
                    &data,
                    remote,
                    base,
                    peer.tlc_base_key.pubkey(),
                ));
                let lock = output.lock().as_builder().args(args.pack()).build();
                let raw = template
                    .raw()
                    .as_builder()
                    .outputs(vec![output.as_builder().lock(lock).build()])
                    .build();
                let tx = template.as_builder().raw(raw).build();
                if !remote {
                    latest = json!(format!("0x{}", hex::encode(tx.calc_tx_hash().as_slice())));
                    if !resolving {
                        let witness = fiber_types::settlement_data_to_witness(
                            &data,
                            remote,
                            base,
                            peer.tlc_base_key.pubkey(),
                        );
                        locked = json!({"tx":ckb_jsonrpc_types::Transaction::from(tx.clone()),
                            "witness":hex::encode(witness)});
                    }
                }
                let settlement = SigningSettlement {
                    local_amount,
                    remote_amount,
                    local_settlement_pubkey: base.into(),
                    remote_settlement_pubkey: peer.tlc_base_key.pubkey().into(),
                    for_remote: remote,
                    tlcs: if resolving {
                        vec![]
                    } else {
                        vec![SigningSettlementTlc {
                            tlc_id: id,
                            local_key_commitment_number: 1,
                            inbound,
                            payment_hash: hash.into(),
                            payment_amount: debit,
                            hash_algorithm: fiber_json_types::HashAlgorithm::CkbHash,
                            expiry,
                            local_key_pubkey: local_key.into(),
                            remote_key: remote_tlc.into(),
                        }]
                    },
                };
                (
                    Musig2SignableContent::CommitmentTransaction(tx),
                    if remote {
                        ChannelSigningTransition::SendCommitmentSigned
                    } else {
                        ChannelSigningTransition::CompleteReceivedCommitment
                    },
                    Some(settlement),
                )
            };
            let nonce = musig2::PubNonce::from_bytes(&material.v2_nonces[index]).unwrap();
            let mut entropy = [0; 32];
            getrandom::fill(&mut entropy).unwrap();
            let secret = SecNonce::build(entropy).build();
            let peer_public_nonce = secret.public_nonce();
            let agg_nonce = AggNonce::sum([nonce.clone(), peer_public_nonce.clone()]);
            let key_agg_ctx = KeyAggContext::new(keys).unwrap();
            let peer_partial_signature = (remote == revoke).then(|| {
                musig2::sign_partial(
                    &key_agg_ctx,
                    peer.funding_key.clone(),
                    secret,
                    &agg_nonce,
                    content.signing_message(),
                )
                .unwrap()
            });
            let status = GetChannelSigningStatusResult {
                channel_id: channel,
                status: ChannelSigningStatus::SignatureRequired {
                    request_id: Hash256::from([index as u8; 32]).into(),
                    transition,
                    settlement,
                    content: musig2_to_rpc(&Musig2SigningContent {
                        v2: Some(V2NonceBinding {
                            channel_id: channel.into(),
                            owner: if remote { remote_key } else { local },
                            public_nonce: nonce,
                        }),
                        slot: NonceSlot {
                            purpose: if revoke {
                                NoncePurpose::Revocation
                            } else {
                                NoncePurpose::Commitment
                            },
                            commitment_number: version,
                        },
                        commitment_counter: None,
                        key_agg_ctx,
                        agg_nonce,
                        content,
                    }),
                    session_evidence: session_evidence_to_rpc(&SigningSessionEvidence {
                        peer_public_nonce,
                        peer_partial_signature,
                    }),
                },
            };
            vectors.push(json!({"status":status,"latest":latest,"index":index}));
        }
    }
    let status = if inbound {
        TlcStatus::Inbound(InboundTlcStatus::Committed)
    } else {
        TlcStatus::Outbound(OutboundTlcStatus::Committed)
    };
    let tlc = json!({"id":format!("0x{id:x}"),"amount":format!("0x{debit:x}"),"payment_hash":hash,"expiry":format!("0x{expiry:x}"),
        "forwarding_channel_id":null,"forwarding_tlc_id":null,"status":status});
    json!({"hash":hash,"locked":locked,"vectors":vectors,"tlc":tlc,"invoice":invoice(hash,inbound,now,false,if inbound {900} else {1800}),
        "long":invoice(hash,false,now,false,3600)["invoice_address"],
        "short":invoice(hash,false,now,false,300)["invoice_address"],
        "cancelled":invoice(HashAlgorithm::CkbHash.hash([42; 32]).into(),false,now,false,1800)["invoice_address"],
        "mpp":invoice(hash,inbound,now,true,900)["invoice_address"],"mintKey":Privkey::from(&[11;32]).pubkey()})
}
