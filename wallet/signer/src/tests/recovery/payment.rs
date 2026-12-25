use super::*;
use fiber_types::HashAlgorithm;

async fn step(private: &[u8], command: Value) -> Result<Transition> {
    act(private, json!({"kind":"payment","command":command})).await
}

async fn after_expiry(private: &[u8], command: Value) -> Result<Transition> {
    at_time(private, command, TIME + 1_500).await
}

async fn at_time(private: &[u8], command: Value, now: u64) -> Result<Transition> {
    let action = json!({"kind":"payment","command":command});
    let request = json!({"type":"channel","expected":checkpoint(private),"action":action});
    Box::pin(run(
        private,
        PROFILE,
        &hex::encode(node().0),
        &request.to_string(),
        now,
    ))
    .await
}

async fn interrupted_handoff(
    pending: &[u8],
    resolved: &[u8],
    row: &Value,
    observation: &Value,
    command: Value,
) {
    let review =
        json!({"kind":"review_close","fee_rate":1000,"cell_deps":policy()["funding_deps"]});
    assert!(act(pending, review.clone()).await.is_err());
    let proposal = output(&act(resolved, review).await.unwrap());
    let mut spent = observation.clone();
    spent["live"] = Value::Null;
    spent["spend"] = mined(&proposal["value"]["transaction"]);
    let mut actor = row.clone();
    actor["state"] = json!(ChannelState::Closed(CloseFlags(CloseFlags::COOPERATIVE)));
    actor["shutdown_transaction_hash"] = spent["spend"]["hash"].clone();
    let closing = next(pending, reconcile(&spent, &Value::Null, false), "Closing").await;
    let node = node_view(pending, &actor, false);
    let closed = next(&closing.private, reconcile(&spent, &node, false), "Closed").await;
    assert!(act(&closed.private, start()).await.is_err());
    for prior in [&closing.private, &closed.private] {
        let id = &command["id"];
        assert!(step(prior, json!({"kind":"review","id":id})).await.is_err());
        let done = step(prior, command.clone()).await.unwrap();
        assert_eq!(output(&done)["identity"]["payment"]["finished"], true);
        assert!(step(&done.private, command.clone()).await.is_err());
        if checkpoint(prior)["stage"] == "Closed" {
            assert_eq!(checkpoint(&done.private), checkpoint(prior));
            next(&done.private, start(), "Unregistered").await;
        }
    }
}

async fn expired_refund(
    snapshot: &[u8],
    mut actor: Value,
    inflight: &Value,
    poll: impl Fn(&Value, &Value) -> Value,
    payout: &Value,
    refund: &Value,
) -> (Vec<u8>, Value) {
    let mut failed = inflight.clone();
    failed["status"] = json!("Failed");
    failed["failed_error"] = json!("InvoiceExpired");
    let mut clearing = snapshot.to_vec();
    let signing = |reply: &Value, row: &Value, update: &Value| {
        let mut request = poll(reply, row);
        request["evidence"]["node"]["signing"] = json!(update["status"].to_string());
        request
    };
    let updates = &refund["vectors"].as_array().unwrap()[4..];
    assert!(
        after_expiry(&clearing, signing(inflight, &actor, &updates[0]))
            .await
            .is_err()
    );
    actor["pending_tlcs"][0]["status"] = json!({"Outbound":"RemoteRemoved"});
    let mut unrelated = actor.clone();
    unrelated["pending_tlcs"][0]["id"] = json!("0x1");
    assert!(
        after_expiry(&clearing, signing(inflight, &unrelated, &updates[0]))
            .await
            .is_err()
    );
    for result in [inflight, &failed] {
        assert!(after_expiry(&clearing, signing(result, &actor, payout))
            .await
            .is_err());
    }
    // RC2 keeps reporting Inflight until the channel acknowledges removal.
    for (i, update) in updates.iter().enumerate() {
        if i == 2 {
            actor["pending_tlcs"][0]["status"] = json!({"Outbound":"RemoveWaitAck"});
        }
        let request = signing(inflight, &actor, update);
        let signed = after_expiry(&clearing, request.clone()).await.unwrap();
        assert_eq!(output(&signed)["identity"]["payment"]["balanced"], false);
        assert!(output(&signed)["value"]["signature"].is_object());
        let replay = after_expiry(&signed.private, request).await.unwrap();
        assert_eq!(output(&signed)["value"], output(&replay)["value"]);
        clearing = replay.private.to_vec();
        actor["latest_commitment_transaction_hash"] = update["latest"].clone();
    }
    let waiting = after_expiry(&clearing, poll(&failed, &actor))
        .await
        .unwrap();
    assert_eq!(output(&waiting)["identity"]["payment"]["balanced"], false);
    actor["pending_tlcs"][0]["status"] = json!({"Outbound":"RemoveAckConfirmed"});
    let mut locked = actor.clone();
    locked["offered_tlc_balance"] = json!("0x1");
    let waiting = after_expiry(&clearing, poll(&failed, &locked))
        .await
        .unwrap();
    assert_eq!(output(&waiting)["identity"]["payment"]["balanced"], false);
    let pending = after_expiry(&clearing, poll(inflight, &actor))
        .await
        .unwrap();
    assert_eq!(output(&pending)["identity"]["payment"]["balanced"], false);
    let request = poll(&failed, &actor);
    let cleared = after_expiry(&pending.private, request.clone())
        .await
        .unwrap();
    let result = output(&cleared);
    assert_eq!(result["identity"]["payment"]["balanced"], true);
    assert_eq!(result["identity"]["payment"]["status"], "Failed");
    assert_eq!(result["identity"]["balances"]["local"], "1000000");
    let finish = json!({"kind":"finish","id":request["id"],"prepared":request["prepared"]});
    after_expiry(&cleared.private, finish).await.unwrap();
    (pending.private.to_vec(), actor)
}

// Rebuild each lane with the SDK and restore the signer between updates.
// The session survives the cancelled attempt. A second debit must not.
async fn retried(
    mut snapshot: Vec<u8>,
    mut row: Value,
    mut reply: Value,
    poll: impl Fn(&Value, &Value) -> Value,
    retry: Value,
) {
    reply["status"] = json!("Created");
    let restarted = step(&snapshot, poll(&reply, &row)).await.unwrap();
    snapshot = restarted.private.to_vec();
    row["pending_tlcs"]
        .as_array_mut()
        .unwrap()
        .push(retry["tlc"].clone());
    for (i, v) in retry["vectors"].as_array().unwrap().iter().enumerate() {
        if i == 1 {
            reply["status"] = json!("Inflight");
        }
        if i == 4 {
            reply["status"] = json!("Success");
            reply["payment_preimage"] = json!(Hash256::from([41; 32]));
        }
        let mut request = poll(&reply, &row);
        request["evidence"]["node"]["signing"] = json!(v["status"].to_string());
        let update = step(&snapshot, request)
            .await
            .unwrap_or_else(|e| panic!("retry {i}: {e}"));
        snapshot = update.private.to_vec();
        row["latest_commitment_transaction_hash"] = v["latest"].clone();
    }
    row["pending_tlcs"].as_array_mut().unwrap().pop();
    row["local_balance"] = json!("0x0");
    row["remote_balance"] = json!("0xf4240");
    let credited = step(&snapshot, poll(&reply, &row)).await.unwrap();
    assert_eq!(output(&credited)["identity"]["payment"]["balanced"], true);
    assert_eq!(
        output(&credited)["identity"]["payment"]["signedUpdates"],
        16
    );
}

async fn cancelled_invoice(
    snapshot: &[u8],
    mut row: Value,
    mut reply: Value,
    poll: impl Fn(&Value, &Value) -> Value,
    refund: Value,
) {
    let mut saved = snapshot.to_vec();
    reply["status"] = json!("Cancelled");
    for v in &refund["vectors"].as_array().unwrap()[4..] {
        let mut request = poll(&reply, &row);
        request["evidence"]["node"]["signing"] = json!(v["status"].to_string());
        let update = step(&saved, request).await.unwrap();
        saved = update.private.to_vec();
        row["latest_commitment_transaction_hash"] = v["latest"].clone();
    }
    row["pending_tlcs"][0]["status"] = json!({"Inbound":"RemoveAckConfirmed"});
    let mut wrong = row.clone();
    wrong["pending_tlcs"][0]["id"] = json!("0x1");
    assert!(step(&saved, poll(&reply, &wrong)).await.is_err());
    let request = poll(&reply, &row);
    let credited = step(&saved, request.clone()).await.unwrap();
    assert_eq!(output(&credited)["identity"]["payment"]["balanced"], true);
    assert_eq!(output(&credited)["identity"]["payment"]["released"], false);
    let finish = json!({"kind":"finish","id":request["id"],"prepared":request["prepared"]});
    let finished = step(&credited.private, finish).await.unwrap();
    let point = next(
        &finished.private,
        reconcile(
            &request["evidence"]["chain"]["observation"],
            &request["evidence"]["node"],
            false,
        ),
        "ChannelReady",
    )
    .await;
    assert!(checkpoint(&point.private)["problem"].is_null());
}

pub(super) async fn roundtrip(
    private: &[u8],
    mut row: Value,
    observation: &Value,
    commitment: &Value,
) {
    let saved: Value = serde_json::from_slice(private).unwrap();
    let material = || {
        serde_json::from_value(saved["channel"]["request"]["external_channel_signer"].clone())
            .unwrap()
    };
    let mut snapshot = private.to_vec();
    let evidence = |row: &Value| {
        json!({"node":node_view(private,row,false),
        "chain":{"genesis":PUDGE,"observation":observation},"median":TIME-100})
    };
    let mut test = v2::payment::vectors(material(), None, TIME, 1_000_000);
    for inbound in [false, true] {
        let quote = |test: &Value| {
            json!({"mint":"https://mint.fibernuts.xyz","unit":"rusd","amount":1,
            "invoice":test["invoice"]["invoice_address"],"expires":TIME+1_000,"id":if inbound{"melt"}else{"mint"}})
        };
        let start = json!({"kind":"start","amount":1,"mint_key":test["mintKey"],"evidence":evidence(&row),
            "quote":if inbound{Value::Null}else{quote(&test)}});
        if !inbound {
            for (invoice, expected) in [("short", 300_000), ("long", 1_800_000)] {
                let mut offer = start.clone();
                offer["quote"]["expires"] = json!(TIME + 3_600_000);
                offer["quote"]["invoice"] = test[invoice].clone();
                let draft = step(&snapshot, offer).await.unwrap();
                assert_eq!(
                    output(&draft)["identity"]["payment"]["expires"],
                    TIME + expected
                );
            }
            for (path, v) in [
                ("/quote/mint", json!("https://susd.fibernuts.xyz")),
                ("/quote/unit", json!("susd")),
                ("/quote/expires", json!(TIME)),
                ("/quote/amount", json!(2)),
                ("/mint_key", json!(node())),
                ("/quote/invoice", json!("fibt1invalid")),
                ("/quote/invoice", test["mpp"].clone()),
                ("/evidence/node/protection", Value::Null),
            ] {
                let mut altered = start.clone();
                *altered.pointer_mut(path).unwrap() = v;
                assert!(step(&snapshot, altered).await.is_err(), "{path}");
            }
        }
        let initial = step(&snapshot, start.clone()).await.unwrap();
        assert_eq!(
            output(&initial)["identity"]["payment"]["expires"],
            TIME + if inbound { 900_000 } else { 1_000 }
        );
        assert!(step(&initial.private, start).await.is_err());
        let params = output(&initial)["value"].clone();
        assert!(params.get("payment_preimage").is_none());
        if inbound {
            assert_eq!(params["allow_mpp"], false);
            test = v2::payment::vectors(
                material(),
                serde_json::from_value(params["payment_hash"].clone()).unwrap(),
                TIME,
                1_000_000,
            );
        } else {
            assert_eq!(params["dry_run"], true);
            assert_eq!(params["max_parts"], "0x1");
            assert_eq!(params["trampoline_hops"], json!([node()]));
            assert_eq!(params["max_fee_amount"], "0x1388");
        }
        let id = output(&initial)["identity"]["payment"]["id"].clone();
        let mut reply = if inbound {
            test["invoice"].clone()
        } else {
            json!({"payment_hash":test["hash"],"payment_preimage":null,"status":"Created","fee":"0x0",
              "created_at":"0x1","last_updated_at":"0x1","failed_error":null,"custom_records":null})
        };
        let prepared =
            |r: &Value| json!({"kind":"prepared","id":id,"lookup":false,"result":r.to_string()});
        let mut changed = reply.clone();
        if inbound {
            changed["invoice"]["currency"] = json!("Fibb");
        } else {
            changed["fee"] = json!("0x1389");
        }
        assert!(step(&initial.private, prepared(&changed)).await.is_err());
        let review = step(&initial.private, prepared(&reply)).await.unwrap();
        let discard = json!({"kind":"discard","id":id});
        let discarded = step(&review.private, discard.clone()).await.unwrap();
        assert_eq!(output(&discarded)["identity"]["payment"]["finished"], true);
        Box::pin(interrupted_handoff(
            &review.private,
            &discarded.private,
            &row,
            observation,
            discard.clone(),
        ))
        .await;
        let commit = "ab".repeat(32);
        let dispatch = json!({"kind":"dispatch","id":id,"fee":"0","prepared":commit,"quote":quote(&test),"evidence":evidence(&row)});
        let mut changed = dispatch.clone();
        changed["quote"]["invoice"] = json!("fibt1invalid");
        assert!(step(&review.private, changed).await.is_err());
        let authorized = step(&review.private, dispatch.clone()).await.unwrap();
        assert!(step(&authorized.private, discard).await.is_err());
        if !inbound {
            Box::pin(payout::withdraw(
                &authorized.private,
                &row,
                observation,
                commitment,
            ))
            .await;
            let mut announced = row.clone();
            announced["pending_tlcs"] = json!([test["tlc"]]);
            announced["pending_tlcs"][0]["status"] = json!({"Outbound":"LocalAnnounced"});
            announced["offered_tlc_balance"] = test["tlc"]["amount"].clone();
            Box::pin(payout::withdraw(
                &authorized.private,
                &announced,
                observation,
                commitment,
            ))
            .await;
            let sent = output(&authorized)["value"].clone();
            assert_eq!(sent["dry_run"], false);
            assert_eq!(sent["trampoline_hops"], json!([node()]));
            assert_eq!(sent["max_fee_amount"], "0x0");
            assert_eq!(sent["max_fee_rate"], "0x0");
        }
        assert!(step(&authorized.private, dispatch).await.is_err());
        snapshot = authorized.private.to_vec();
        let handoff = json!({"kind":"handoff_melt","id":id,"prepared":commit});
        if inbound {
            assert_eq!(
                output(&authorized)["identity"]["payment"]["melt"]["state"],
                "reserved"
            );
            assert!(after_expiry(&snapshot, handoff.clone()).await.is_err());
            let mut wrong = handoff.clone();
            wrong["prepared"] = json!("01".repeat(32));
            assert!(step(&snapshot, wrong).await.is_err());
            let handed = step(&snapshot, handoff.clone()).await.unwrap();
            assert_eq!(
                output(&handed)["identity"]["payment"]["melt"],
                json!({"state":"submitted","at":TIME})
            );
            snapshot = handed.private.to_vec();
        }
        assert!(step(&snapshot, handoff).await.is_err());
        let poll = |r: &Value, row: &Value| json!({"kind":"poll","id":id,"prepared":commit,"result":r.to_string(),"evidence":evidence(row)});
        for reason in ["Unsent", "SessionAbsent"] {
            let missing = json!({"payment_hash":test["hash"], "status":reason});
            let mut absent = poll(&missing, &row);
            assert_eq!(step(&snapshot, absent.clone()).await.is_ok(), !inbound);
            absent["evidence"] = Value::Null;
            assert!(step(&snapshot, absent).await.is_err());
            let mut other = missing.clone();
            other["payment_hash"] = json!(Hash256::from([88; 32]));
            assert!(step(&snapshot, poll(&other, &row)).await.is_err());
            if !inbound {
                let retired = step(&snapshot, poll(&missing, &row)).await.unwrap();
                assert_eq!(output(&retired)["identity"]["payment"]["balanced"], true);
                assert_eq!(output(&retired)["identity"]["payment"]["status"], "Failed");
                assert!(step(&retired.private, poll(&reply, &row)).await.is_err());
            }
        }
        reply["status"] = json!(if inbound { "Open" } else { "Inflight" });
        let pending = step(&snapshot, poll(&reply, &row)).await.unwrap();
        assert_eq!(output(&pending)["identity"]["payment"]["balanced"], false);
        snapshot = pending.private.to_vec();
        let latest = |i: usize| test["vectors"][i]["latest"].clone();
        row["pending_tlcs"] = json!([test["tlc"]]);
        for (i, vector) in test["vectors"].as_array().unwrap().iter().enumerate() {
            if i == 4 {
                if inbound {
                    let refund = v2::payment::resolution(
                        material(),
                        serde_json::from_value(params["payment_hash"].clone()).unwrap(),
                        TIME,
                        1_000_000,
                        Some(0),
                    );
                    Box::pin(cancelled_invoice(
                        &snapshot,
                        row.clone(),
                        reply.clone(),
                        poll,
                        refund,
                    ))
                    .await;
                    // If the browser never released the preimage, the peer
                    // can retain an expired TLC after our reserve is paid.
                    Box::pin(payout::claim_tlc(
                        &snapshot,
                        &row,
                        observation,
                        &test["locked"],
                        None,
                    ))
                    .await;
                    reply["status"] = json!("Received");
                    let release = poll(&reply, &row);
                    let mut status = release.clone();
                    status["evidence"] = Value::Null;
                    let held = step(&snapshot, status).await.unwrap();
                    assert!(output(&held)["value"].is_null());
                    assert_eq!(output(&held)["identity"]["payment"]["status"], "Received");
                    assert_eq!(output(&held)["identity"]["payment"]["released"], false);
                    snapshot = held.private.to_vec();
                    // Reserve 30s for transport and ceil(2/3 of the 2s fixture
                    // epoch) for on-chain recovery, even while the TLC is live.
                    let expiry = TIME + 90_000_000;
                    let cutoff = expiry - 30_000 - 1_334;
                    let at = |median: u64| {
                        let mut request = release.clone();
                        request["evidence"]["median"] = json!(median);
                        request
                    };
                    for median in [cutoff, cutoff + 1, expiry] {
                        assert!(step(&snapshot, at(median)).await.is_err());
                    }
                    let mut invalid = release.clone();
                    invalid["evidence"]["chain"]["observation"]["live"] = Value::Null;
                    assert!(step(&snapshot, invalid).await.is_err());
                    let released = step(&snapshot, at(cutoff - 1)).await.unwrap();
                    let repeat = step(&released.private, at(cutoff - 1)).await.unwrap();
                    assert!(output(&released)["value"] == output(&repeat)["value"]);
                    assert!(step(&repeat.private, at(cutoff)).await.is_err());
                    let secret: Hash256 = serde_json::from_value(
                        output(&released)["value"]["settle"]["payment_preimage"].clone(),
                    )
                    .unwrap();
                    assert!(
                        json!(Hash256::from(HashAlgorithm::CkbHash.hash(secret))) == test["hash"]
                    );
                    let mut expired = reply.clone();
                    expired["status"] = json!("Expired");
                    assert!(step(&repeat.private, poll(&expired, &row)).await.is_err());
                    snapshot = repeat.private.to_vec();
                    Box::pin(payout::claim_tlc(
                        &snapshot,
                        &row,
                        observation,
                        &test["locked"],
                        Some(secret),
                    ))
                    .await;
                    reply["status"] = json!("Paid");
                } else {
                    Box::pin(payout::claim_tlc(
                        &snapshot,
                        &row,
                        observation,
                        &test["locked"],
                        None,
                    ))
                    .await;
                    let cancelled =
                        v2::payment::resolution(material(), None, TIME, 1_000_000, Some(0));
                    let (saved, actor) = Box::pin(expired_refund(
                        &snapshot,
                        row.clone(),
                        &reply,
                        poll,
                        vector,
                        &cancelled,
                    ))
                    .await;
                    let retry =
                        v2::payment::attempt(material(), None, TIME, 1_000_000, 0, false, 1);
                    Box::pin(retried(saved, actor, reply.clone(), poll, retry)).await;
                    reply["status"] = json!("Success");
                    reply["payment_preimage"] = json!(Hash256::from([42; 32]));
                    assert!(step(&snapshot, poll(&reply, &row)).await.is_err());
                    reply["payment_preimage"] = json!(Hash256::from([41; 32]));
                }
            }
            let mut request = poll(&reply, &row);
            request["evidence"]["node"]["signing"] = json!(vector["status"].to_string());
            if i == 0 {
                // A dispatched melt may outlive the quote, never the invoice.
                assert_eq!(
                    after_expiry(&snapshot, request.clone()).await.is_ok(),
                    inbound
                );
                let mut expired = request.clone();
                expired["evidence"]["node"]["protection"]["protected_until"] =
                    json!(TIME + 904_000);
                assert!(at_time(&snapshot, expired, TIME + 900_000).await.is_err());
                for (field, value) in [
                    ("payment_amount", json!("0x1")),
                    ("inbound", json!(!inbound)),
                    ("expiry", json!(format!("0x{:x}", TIME + 1000))),
                    ("expiry", json!(format!("0x{:x}", TIME + 15 * 86_400_000))),
                    ("hash_algorithm", json!("sha256")),
                ] {
                    let mut invalid = request.clone();
                    let mut status = vector["status"].clone();
                    status["status"]["settlement"]["tlcs"][0][field] = value;
                    invalid["evidence"]["node"]["signing"] = json!(status.to_string());
                    assert!(step(&snapshot, invalid).await.is_err(), "{field}");
                }
            }
            let late = !inbound && i == 3;
            let signed = if late {
                after_expiry(&snapshot, request.clone()).await
            } else {
                step(&snapshot, request.clone()).await
            }
            .unwrap_or_else(|e| panic!("inbound={inbound} transition={i} {e}"));
            assert!(output(&signed)["value"]["signature"].is_object());
            let replay = if late {
                after_expiry(&signed.private, request).await
            } else {
                step(&signed.private, request).await
            }
            .unwrap();
            assert!(output(&signed)["value"] == output(&replay)["value"]);
            assert_eq!(
                output(&replay)["identity"]["payment"]["signedUpdates"],
                i + 1
            );
            snapshot = replay.private.to_vec();
            row["latest_commitment_transaction_hash"] = latest(i);
            if inbound && i == 2 {
                let mut held = reply.clone();
                held["status"] = json!("Received");
                // The old peer commitment is still unrevoked.
                assert!(step(&snapshot, poll(&held, &row)).await.is_err());
            }
        }
        row["pending_tlcs"] = json!([]);
        let stale = step(&snapshot, poll(&reply, &row)).await.unwrap();
        assert_eq!(output(&stale)["identity"]["payment"]["balanced"], false);
        row["local_balance"] = json!(if inbound { "0xf4240" } else { "0x0" });
        row["remote_balance"] = json!(if inbound { "0x0" } else { "0xf4240" });
        let current = step(&snapshot, poll(&reply, &row)).await.unwrap();
        assert_eq!(output(&current)["identity"]["payment"]["balanced"], true);
        let finish = json!({"kind":"finish","id":id,"prepared":commit});
        let finished = step(&current.private, finish.clone()).await.unwrap();
        Box::pin(interrupted_handoff(
            &current.private,
            &finished.private,
            &row,
            observation,
            finish,
        ))
        .await;
        let ready = next(
            &finished.private,
            reconcile(observation, &node_view(private, &row, false), false),
            "ChannelReady",
        )
        .await;
        assert!(checkpoint(&ready.private)["problem"].is_null());
        snapshot = ready.private.to_vec();
    }
}
