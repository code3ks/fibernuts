//! The `MintPayment` contract, exercised against a scripted node.
//!
//! These tests encode the invariants that keep a mint solvent. Each one corresponds to a
//! behaviour of the real Fiber node verified against the pinned stable Fiber source.

use std::collections::VecDeque;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use async_trait::async_trait;
use cdk_common::nuts::MeltQuoteState;
use cdk_common::payment::{
    CustomIncomingPaymentOptions, CustomOutgoingPaymentOptions, IncomingPaymentOptions,
    MintPayment, OutgoingPaymentOptions, PaymentIdentifier,
};
use cdk_common::{Amount, CurrencyUnit, QuoteId};
use tempfile::tempdir;
use tokio::sync::Mutex;

use cdk_fiber::error::Error;
use cdk_fiber::journal::{
    EventState, JournalScope, NewSettlementOperation, ObservedState, ReconciliationErrorClass,
    SettlementAsset, SettlementDirection,
};
use cdk_fiber::rpc::FiberRpc;
use cdk_fiber::wire::{
    CkbInvoice, CkbInvoiceStatus, GetInvoiceResult, InvoiceData, InvoiceResult, NewInvoiceParams,
    ParseInvoiceResult, PaymentResult, PaymentStatus, SendPaymentParams,
};
use cdk_fiber::{FiberBackend, FiberConfig, SettlementJournal};

const HASH_HEX: &str = "0x5e51a85b7382b235440249867bc49e43fb30afb21bcf4663cb2ebf4f97c60078";
const OTHER_HASH_HEX: &str = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const THIRD_HASH_HEX: &str = "0x1111111111111111111111111111111111111111111111111111111111111111";
const INVOICE: &str = "fibt1001pqn7qyqsm6uqzg7dwfhdvmratf9umr7lfhtc";
const SCALE: u64 = 1_000_000;
const PACKED_RUSD_SCRIPT: &str = concat!(
    "0x55000000100000003000000031000000",
    "1142755a044bf2ee358cba9f2da187ce928c91cd4dc8692ded0337efa677d21a",
    "0120000000",
    "878fcc6f1f08d48e87bb1c3b3d5083f23f8a39c5d5c764f253b55b998526439b"
);

const PACKED_SUSD_SCRIPT: &str = concat!(
    "0x59000000100000003000000031000000",
    "25c29dc317811a6f6f3985a7a9ebc4838bd388d19d0feeecf0bcd60f6c0975bb",
    "0124000000",
    "6ff0537e5c2510e58ecf8c82766d42e8ff281c993a90189b85178ba6ee19cdc000000000"
);

fn susd_invoice() -> CkbInvoice {
    invoice_with(
        cdk_fiber::wire::Currency::Fibt,
        Some(AMOUNT_BASE),
        vec![serde_json::json!({ "udt_script": PACKED_SUSD_SCRIPT })],
    )
}

/// The invoice amount used throughout: 100 ecash units == 1.00 RUSD.
const AMOUNT_ECASH: u64 = 100;
const AMOUNT_BASE: u128 = AMOUNT_ECASH as u128 * SCALE as u128;

fn invoice(amount: Option<u128>) -> CkbInvoice {
    invoice_with(
        cdk_fiber::wire::Currency::Fibt,
        amount,
        vec![serde_json::json!({ "udt_script": PACKED_RUSD_SCRIPT })],
    )
}

fn invoice_for_hash(hash: &str, amount: Option<u128>) -> CkbInvoice {
    let mut invoice = invoice(amount);
    invoice.data.payment_hash = hash.to_string();
    invoice
}

fn invoice_with(
    currency: cdk_fiber::wire::Currency,
    amount: Option<u128>,
    attrs: Vec<serde_json::Value>,
) -> CkbInvoice {
    CkbInvoice {
        currency,
        amount,
        data: InvoiceData {
            payment_hash: HASH_HEX.to_string(),
            attrs,
        },
    }
}

fn payment(status: PaymentStatus, fee: u128) -> PaymentResult {
    payment_for_hash(HASH_HEX, status, fee)
}

fn payment_for_hash(hash: &str, status: PaymentStatus, fee: u128) -> PaymentResult {
    PaymentResult {
        payment_hash: hash.to_string(),
        payment_preimage: None,
        status,
        fee,
        failed_error: None,
    }
}

fn payment_with_preimage(status: PaymentStatus, fee: u128) -> PaymentResult {
    PaymentResult {
        // Synthetic fixture: never use or record a real payment preimage in tests.
        payment_preimage: Some(format!("0x{}", "42".repeat(32))),
        ..payment(status, fee)
    }
}

#[derive(Default)]
struct Script {
    created_invoice: Option<CkbInvoice>,
    invoice_status: Option<CkbInvoiceStatus>,
    invoice_result: Option<GetInvoiceResult>,
    invoice_error: bool,
    invoice_errors_remaining: usize,
    parsed_invoice: Option<CkbInvoice>,
    /// Popped per call; the last entry repeats once exhausted.
    get_payment: VecDeque<Option<PaymentResult>>,
    /// Popped per call; the last delay repeats once exhausted.
    get_payment_delays: VecDeque<Duration>,
    send_payment: Option<PaymentResult>,
    send_delay: Option<Duration>,
    send_error: bool,
    get_error: bool,
}

#[derive(Default)]
struct Recorded {
    new_invoices: Vec<NewInvoiceParams>,
    invoice_lookups: Vec<String>,
    sends: Vec<SendPaymentParams>,
}

struct MockNode {
    script: Mutex<Script>,
    recorded: Mutex<Recorded>,
}

impl std::fmt::Debug for MockNode {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("MockNode")
    }
}

impl MockNode {
    fn new(script: Script) -> Arc<Self> {
        Arc::new(Self {
            script: Mutex::new(script),
            recorded: Mutex::new(Recorded::default()),
        })
    }
}

#[async_trait]
impl FiberRpc for MockNode {
    async fn new_invoice(&self, params: NewInvoiceParams) -> Result<InvoiceResult, Error> {
        self.recorded.lock().await.new_invoices.push(params.clone());
        Ok(InvoiceResult {
            invoice_address: INVOICE.to_string(),
            invoice: self
                .script
                .lock()
                .await
                .created_invoice
                .clone()
                .unwrap_or_else(|| invoice(Some(params.amount))),
        })
    }

    async fn get_invoice(&self, payment_hash: &str) -> Result<GetInvoiceResult, Error> {
        self.recorded
            .lock()
            .await
            .invoice_lookups
            .push(payment_hash.to_string());
        let mut script = self.script.lock().await;
        if script.invoice_error || script.invoice_errors_remaining > 0 {
            script.invoice_errors_remaining = script.invoice_errors_remaining.saturating_sub(1);
            return Err(Error::Transport("synthetic invoice RPC outage".to_string()));
        }
        if let Some(result) = script.invoice_result.clone() {
            return Ok(result);
        }
        let status = script.invoice_status.unwrap_or(CkbInvoiceStatus::Open);
        Ok(GetInvoiceResult {
            invoice: invoice(Some(AMOUNT_BASE)),
            status,
        })
    }

    async fn parse_invoice(&self, _invoice: &str) -> Result<ParseInvoiceResult, Error> {
        let invoice = self
            .script
            .lock()
            .await
            .parsed_invoice
            .clone()
            .unwrap_or_else(|| invoice(Some(AMOUNT_BASE)));
        Ok(ParseInvoiceResult { invoice })
    }

    async fn send_payment(&self, params: SendPaymentParams) -> Result<PaymentResult, Error> {
        self.recorded.lock().await.sends.push(params.clone());
        let script = self.script.lock().await;
        let send_error = script.send_error;
        let delay = script.send_delay;
        let result = script
            .send_payment
            .clone()
            .unwrap_or_else(|| payment(PaymentStatus::Created, 0));
        drop(script);
        if let Some(delay) = delay {
            tokio::time::sleep(delay).await;
        }
        if send_error {
            return Err(Error::Rpc {
                code: -32000,
                message: "Send payment error: Failed to build route".to_string(),
            });
        }
        Ok(result)
    }

    async fn get_payment(&self, _payment_hash: &str) -> Result<Option<PaymentResult>, Error> {
        let mut script = self.script.lock().await;
        let get_error = script.get_error;
        let delay = match script.get_payment_delays.len() {
            0 => Duration::ZERO,
            1 => script.get_payment_delays[0],
            _ => script.get_payment_delays.pop_front().unwrap_or_default(),
        };
        let result = match script.get_payment.len() {
            0 => None,
            1 => script.get_payment[0].clone(),
            _ => script.get_payment.pop_front().flatten(),
        };
        drop(script);
        if !delay.is_zero() {
            tokio::time::sleep(delay).await;
        }
        if get_error {
            return Err(Error::Transport("synthetic RPC outage".to_string()));
        }
        Ok(result)
    }
}

fn config() -> FiberConfig {
    FiberConfig {
        // Keep the settlement loop fast; these tests never touch a real node.
        poll_interval: Duration::from_millis(1),
        payment_timeout: Duration::from_millis(30),
        fee_percent: 0,
        min_fee_reserve: 0,
        ..FiberConfig::rusd_testnet()
    }
}

fn backend(script: Script) -> (FiberBackend, Arc<MockNode>) {
    let node = MockNode::new(script);
    let journal = Arc::new(SettlementJournal::in_memory().unwrap());
    backend_with_journal(node, journal)
}

fn backend_with_journal(
    node: Arc<MockNode>,
    journal: Arc<SettlementJournal>,
) -> (FiberBackend, Arc<MockNode>) {
    backend_with_config(node, journal, config())
}

fn backend_with_config(
    node: Arc<MockNode>,
    journal: Arc<SettlementJournal>,
    config: FiberConfig,
) -> (FiberBackend, Arc<MockNode>) {
    (
        FiberBackend::new(node.clone(), config, journal).unwrap(),
        node,
    )
}

fn insert_incoming_operation(
    journal: &SettlementJournal,
    config: &FiberConfig,
    payment_hash: &str,
) {
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs();
    let scope = JournalScope::new(
        config.mint_url.clone(),
        config.unit.to_string(),
        config.unit_scale,
        config.currency,
        SettlementAsset::from(config.udt_type_script.clone()),
    );
    journal
        .insert(NewSettlementOperation::incoming(
            scope,
            QuoteId::new().to_string(),
            payment_hash,
            "synthetic-fiber-invoice",
            AMOUNT_BASE,
            now.saturating_add(60),
            now,
        ))
        .unwrap();
}

struct ActiveRpc<'a> {
    active: &'a AtomicUsize,
}

impl Drop for ActiveRpc<'_> {
    fn drop(&mut self) {
        self.active.fetch_sub(1, Ordering::SeqCst);
    }
}

struct IsolatingNode {
    active: AtomicUsize,
    maximum_active: AtomicUsize,
}

impl IsolatingNode {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            active: AtomicUsize::new(0),
            maximum_active: AtomicUsize::new(0),
        })
    }

    fn begin_rpc(&self) -> ActiveRpc<'_> {
        let active = self.active.fetch_add(1, Ordering::SeqCst) + 1;
        self.maximum_active.fetch_max(active, Ordering::SeqCst);
        ActiveRpc {
            active: &self.active,
        }
    }
}

impl std::fmt::Debug for IsolatingNode {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("IsolatingNode")
    }
}

#[async_trait]
impl FiberRpc for IsolatingNode {
    async fn new_invoice(&self, _params: NewInvoiceParams) -> Result<InvoiceResult, Error> {
        unreachable!("the isolation test restores durable invoice watches")
    }

    async fn get_invoice(&self, payment_hash: &str) -> Result<GetInvoiceResult, Error> {
        let _active = self.begin_rpc();
        if payment_hash == HASH_HEX {
            std::future::pending::<()>().await;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
        Ok(GetInvoiceResult {
            invoice: invoice_for_hash(payment_hash, Some(AMOUNT_BASE)),
            status: CkbInvoiceStatus::Paid,
        })
    }

    async fn parse_invoice(&self, _invoice: &str) -> Result<ParseInvoiceResult, Error> {
        unreachable!("the isolation test does not parse outgoing invoices")
    }

    async fn send_payment(&self, _params: SendPaymentParams) -> Result<PaymentResult, Error> {
        unreachable!("the isolation test does not dispatch payments")
    }

    async fn get_payment(&self, _payment_hash: &str) -> Result<Option<PaymentResult>, Error> {
        unreachable!("the isolation test has no outgoing payments")
    }
}

fn rusd() -> CurrencyUnit {
    CurrencyUnit::Custom("rusd".into())
}

/// The gRPC bridge always delivers `method` as an empty string; mirror that here.
fn incoming(amount: u64, unit: CurrencyUnit) -> IncomingPaymentOptions {
    incoming_with_quote(amount, unit, QuoteId::new())
}

fn incoming_with_quote(
    amount: u64,
    unit: CurrencyUnit,
    quote_id: QuoteId,
) -> IncomingPaymentOptions {
    incoming_with_quote_and_expiry(amount, unit, quote_id, None)
}

fn incoming_with_quote_and_expiry(
    amount: u64,
    unit: CurrencyUnit,
    quote_id: QuoteId,
    unix_expiry: Option<u64>,
) -> IncomingPaymentOptions {
    IncomingPaymentOptions::Custom(Box::new(CustomIncomingPaymentOptions {
        method: String::new(),
        description: Some("fibernuts".to_string()),
        amount: Some(Amount::new(amount, unit)),
        unix_expiry,
        extra_json: None,
        quote_id,
        pubkey: None,
    }))
}

fn amountless_incoming() -> IncomingPaymentOptions {
    IncomingPaymentOptions::Custom(Box::new(CustomIncomingPaymentOptions {
        method: String::new(),
        description: Some("fibernuts".to_string()),
        amount: None,
        unix_expiry: None,
        extra_json: None,
        quote_id: QuoteId::new(),
        pubkey: None,
    }))
}

fn outgoing(max_fee: Option<u64>) -> OutgoingPaymentOptions {
    outgoing_with_quote(max_fee, QuoteId::new())
}

fn outgoing_with_quote(max_fee: Option<u64>, quote_id: QuoteId) -> OutgoingPaymentOptions {
    OutgoingPaymentOptions::Custom(Box::new(CustomOutgoingPaymentOptions {
        method: String::new(),
        request: INVOICE.to_string(),
        amount: None,
        max_fee_amount: max_fee.map(|f| Amount::new(f, rusd())),
        timeout_secs: None,
        melt_options: None,
        extra_json: None,
        quote_id,
    }))
}

fn hash_id() -> PaymentIdentifier {
    PaymentIdentifier::PaymentHash(cdk_fiber::wire::hash_from_hex(HASH_HEX).unwrap())
}

async fn wait_for_incoming_state(
    journal: &SettlementJournal,
    observed_state: ObservedState,
    event_state: EventState,
) {
    for _ in 0..100 {
        let operation = journal
            .by_payment_hash(SettlementDirection::Incoming, HASH_HEX)
            .unwrap()
            .unwrap();
        if operation.observed_state() == observed_state && operation.event_state() == event_state {
            return;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    panic!("incoming operation did not reach {observed_state:?}/{event_state:?}");
}

async fn wait_for_outgoing_state(
    journal: &SettlementJournal,
    observed_state: ObservedState,
    event_state: EventState,
) {
    for _ in 0..400 {
        let operation = journal
            .by_payment_hash(SettlementDirection::Outgoing, HASH_HEX)
            .unwrap()
            .unwrap();
        if operation.observed_state() == observed_state && operation.event_state() == event_state {
            return;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    panic!("outgoing operation did not reach {observed_state:?}/{event_state:?}");
}

#[tokio::test]
async fn settings_advertise_the_fiber_method_and_the_configured_unit() {
    // cdk-mintd registers methods from the `custom` keys and requires `unit` to match its
    // normalized `[payment_backend].unit`.
    let (backend, _) = backend(Script::default());
    let settings = backend.get_settings().await.unwrap();

    assert_eq!(settings.unit, "rusd");
    assert!(settings.custom.contains_key("fiber"));
    assert!(settings.bolt11.is_none());
    assert!(settings.onchain.is_none());
}

#[tokio::test]
async fn susd_issues_only_for_the_complete_pudge_script() {
    let config = FiberConfig::susd_testnet();
    let node = MockNode::new(Script {
        created_invoice: Some(susd_invoice()),
        invoice_result: Some(GetInvoiceResult {
            invoice: susd_invoice(),
            status: CkbInvoiceStatus::Paid,
        }),
        ..Script::default()
    });
    let (backend, node) = backend_with_config(
        node,
        Arc::new(SettlementJournal::in_memory().unwrap()),
        config.clone(),
    );
    assert_eq!(backend.get_settings().await.unwrap().unit, "susd");
    assert!(backend
        .create_incoming_payment_request(incoming(100, rusd()))
        .await
        .is_err());
    backend
        .create_incoming_payment_request(incoming(100, config.unit.clone()))
        .await
        .unwrap();
    let recorded = node.recorded.lock().await;
    assert_eq!(recorded.new_invoices.len(), 1);
    let params = &recorded.new_invoices[0];
    assert_eq!(params.currency, cdk_fiber::wire::Currency::Fibt);
    assert_eq!(params.amount, 100_000_000);
    assert_eq!(params.udt_type_script, config.udt_type_script);
    drop(recorded);
    let paid = backend
        .check_incoming_payment_status(&hash_id())
        .await
        .unwrap();
    assert_eq!(paid[0].payment_amount, Amount::new(100, config.unit));
}

#[tokio::test]
async fn susd_only_quotes_the_exact_asset_and_never_probes_rusd() {
    let config = FiberConfig::susd_testnet();
    let (backend, node) = backend_with_config(
        MockNode::new(Script::default()),
        Arc::new(SettlementJournal::in_memory().unwrap()),
        config.clone(),
    );
    // The node defaults to returning RUSD for both invoice calls.
    assert!(backend
        .create_incoming_payment_request(incoming(100, config.unit.clone()))
        .await
        .is_err());
    assert!(backend
        .get_payment_quote(&config.unit, outgoing(None))
        .await
        .is_err());
    let mut different_flags = susd_invoice();
    different_flags.data.attrs = vec![serde_json::json!({
        "udt_script": format!("{}01", &PACKED_SUSD_SCRIPT[..PACKED_SUSD_SCRIPT.len() - 2])
    })];
    node.script.lock().await.parsed_invoice = Some(different_flags);
    assert!(backend
        .make_payment(&config.unit, outgoing(None))
        .await
        .is_err());
    assert!(node.recorded.lock().await.sends.is_empty());
    node.script.lock().await.parsed_invoice = Some(susd_invoice());
    let quote = backend
        .get_payment_quote(&config.unit, outgoing(None))
        .await
        .unwrap();
    assert_eq!(quote.amount, Amount::new(100, config.unit));
    assert_eq!(node.recorded.lock().await.sends[0].dry_run, Some(true));
}

#[tokio::test]
async fn rusd_rejects_susd_invoices_and_never_shares_a_journal() {
    let journal = Arc::new(SettlementJournal::in_memory().unwrap());
    let node = MockNode::new(Script {
        parsed_invoice: Some(susd_invoice()),
        ..Script::default()
    });
    let (backend, node) = backend_with_journal(node, journal.clone());
    assert!(backend
        .get_payment_quote(&rusd(), outgoing(None))
        .await
        .is_err());
    assert!(node.recorded.lock().await.sends.is_empty());
    assert!(FiberBackend::new(node, FiberConfig::susd_testnet(), journal).is_err());
}

#[test]
fn susd_rejects_a_mislabeled_script_network_or_scale_at_startup() {
    let susd = FiberConfig::susd_testnet();
    for invalid in [
        FiberConfig {
            unit: rusd(),
            ..susd.clone()
        },
        FiberConfig {
            udt_type_script: None,
            ..susd.clone()
        },
        FiberConfig {
            udt_type_script: config().udt_type_script,
            ..susd.clone()
        },
        FiberConfig {
            currency: cdk_fiber::wire::Currency::Fibb,
            ..susd.clone()
        },
        FiberConfig {
            currency: cdk_fiber::wire::Currency::Fibd,
            ..susd.clone()
        },
        FiberConfig {
            unit_scale: 100,
            ..susd
        },
    ] {
        let result = FiberBackend::new(
            MockNode::new(Script::default()),
            invalid,
            Arc::new(SettlementJournal::in_memory().unwrap()),
        );
        assert!(matches!(result, Err(Error::InvalidConfiguration { .. })));
    }
}

#[tokio::test]
async fn an_incoming_request_creates_a_standard_auto_settling_invoice() {
    let (backend, node) = backend(Script::default());
    backend
        .create_incoming_payment_request(incoming(AMOUNT_ECASH, rusd()))
        .await
        .unwrap();

    let recorded = node.recorded.lock().await;
    let params = &recorded.new_invoices[0];
    assert_eq!(params.amount, AMOUNT_BASE);

    // Omitting both preimage and hash is what makes FNN auto-settle rather than hold the TLC.
    let json = serde_json::to_value(params).unwrap();
    let obj = json.as_object().unwrap();
    assert!(!obj.contains_key("payment_preimage"));
    assert!(!obj.contains_key("payment_hash"));
    assert!(
        obj.contains_key("udt_type_script"),
        "RUSD must be denominated"
    );
}

#[tokio::test]
async fn an_incoming_quote_replay_after_restart_returns_the_durable_invoice() {
    let directory = tempdir().unwrap();
    let path = directory.path().join("settlement.sqlite3");
    let quote_id = QuoteId::new();

    let first_node = MockNode::new(Script::default());
    let first_journal = Arc::new(SettlementJournal::open(&path).unwrap());
    let (first_backend, _) = backend_with_journal(first_node, first_journal);
    let first = first_backend
        .create_incoming_payment_request(incoming_with_quote(
            AMOUNT_ECASH,
            rusd(),
            quote_id.clone(),
        ))
        .await
        .unwrap();
    drop(first_backend);

    let restarted_node = MockNode::new(Script::default());
    let restarted_journal = Arc::new(SettlementJournal::open(&path).unwrap());
    let (restarted_backend, restarted_node) =
        backend_with_journal(restarted_node, restarted_journal);
    let replay = restarted_backend
        .create_incoming_payment_request(incoming_with_quote(AMOUNT_ECASH, rusd(), quote_id))
        .await
        .unwrap();

    assert_eq!(replay, first);
    assert!(
        restarted_node.recorded.lock().await.new_invoices.is_empty(),
        "restart replay must not create a second Fiber invoice"
    );
}

#[tokio::test]
async fn the_empty_method_delivered_by_the_grpc_bridge_is_accepted() {
    // cdk-payment-processor reconstructs `method` as "", so rejecting on it would break every
    // request the mint ever makes.
    let (backend, _) = backend(Script::default());
    assert!(backend
        .create_incoming_payment_request(incoming(AMOUNT_ECASH, rusd()))
        .await
        .is_ok());
}

#[tokio::test]
async fn an_incoming_request_in_a_foreign_unit_is_rejected() {
    let (backend, _) = backend(Script::default());
    assert!(backend
        .create_incoming_payment_request(incoming(AMOUNT_ECASH, CurrencyUnit::Sat))
        .await
        .is_err());
}

#[tokio::test]
async fn a_custom_unit_is_compared_in_its_normalized_form() {
    let (backend, _) = backend(Script::default());
    let manually_constructed = CurrencyUnit::Custom(" RUSD ".into());

    assert!(backend
        .create_incoming_payment_request(incoming(AMOUNT_ECASH, manually_constructed))
        .await
        .is_ok());
}

#[tokio::test]
async fn an_amountless_incoming_request_is_rejected() {
    let (backend, node) = backend(Script::default());
    assert!(backend
        .create_incoming_payment_request(amountless_incoming())
        .await
        .is_err());
    assert!(node.recorded.lock().await.new_invoices.is_empty());
}

#[tokio::test]
async fn a_settled_invoice_credits_the_wallet() {
    let (backend, node) = backend(Script::default());
    backend
        .create_incoming_payment_request(incoming(AMOUNT_ECASH, rusd()))
        .await
        .unwrap();
    node.script.lock().await.invoice_status = Some(CkbInvoiceStatus::Paid);

    let paid = backend
        .check_incoming_payment_status(&hash_id())
        .await
        .unwrap();
    assert_eq!(paid.len(), 1);
    assert_eq!(paid[0].payment_amount.value(), AMOUNT_ECASH);
}

#[tokio::test]
async fn a_paid_invoice_without_durable_quote_state_fails_closed() {
    let (backend, _) = backend(Script {
        invoice_status: Some(CkbInvoiceStatus::Paid),
        ..Script::default()
    });

    assert!(backend
        .check_incoming_payment_status(&hash_id())
        .await
        .is_err());
}

#[tokio::test]
async fn a_received_invoice_does_not_credit_the_wallet() {
    // `Received` means a TLC arrived but has NOT settled. Crediting here would mint ecash against
    // money the mint does not hold.
    let (backend, _) = backend(Script {
        invoice_status: Some(CkbInvoiceStatus::Received),
        ..Script::default()
    });

    assert!(backend
        .check_incoming_payment_status(&hash_id())
        .await
        .unwrap()
        .is_empty());
}

#[tokio::test]
async fn an_unpaid_invoice_does_not_credit_the_wallet() {
    for status in [
        CkbInvoiceStatus::Open,
        CkbInvoiceStatus::Cancelled,
        CkbInvoiceStatus::Expired,
    ] {
        let (backend, _) = backend(Script {
            invoice_status: Some(status),
            ..Script::default()
        });
        assert!(
            backend
                .check_incoming_payment_status(&hash_id())
                .await
                .unwrap()
                .is_empty(),
            "{status:?} must not credit"
        );
    }
}

#[tokio::test]
async fn a_melt_quote_prices_from_the_nodes_dry_run_fee() {
    let routed_fee = 3 * SCALE as u128; // 3 ecash units
    let (backend, node) = backend(Script {
        send_payment: Some(payment(PaymentStatus::Created, routed_fee)),
        ..Script::default()
    });

    let quote = backend
        .get_payment_quote(&rusd(), outgoing(None))
        .await
        .unwrap();

    assert_eq!(quote.amount.value(), AMOUNT_ECASH);
    assert_eq!(quote.fee.value(), 3);
    assert_eq!(quote.state, MeltQuoteState::Unpaid);

    // The quote must probe, never dispatch a TLC.
    let recorded = node.recorded.lock().await;
    assert_eq!(recorded.sends.len(), 1);
    assert_eq!(recorded.sends[0].dry_run, Some(true));
}

#[tokio::test]
async fn a_mismatched_route_probe_is_rejected_before_quote_persistence() {
    let quote_id = QuoteId::new();
    let journal = Arc::new(SettlementJournal::in_memory().unwrap());
    let node = MockNode::new(Script {
        send_payment: Some(payment_for_hash(OTHER_HASH_HEX, PaymentStatus::Created, 0)),
        ..Script::default()
    });
    let (backend, _) = backend_with_journal(node, journal.clone());

    assert!(backend
        .get_payment_quote(&rusd(), outgoing_with_quote(None, quote_id.clone()))
        .await
        .is_err());
    assert!(journal
        .by_quote_id(SettlementDirection::Outgoing, &quote_id.to_string())
        .unwrap()
        .is_none());
}

#[tokio::test]
async fn a_paid_outgoing_check_after_restart_recovers_principal_and_fee_from_disk() {
    let directory = tempdir().unwrap();
    let path = directory.path().join("settlement.sqlite3");
    let quote_id = QuoteId::new();
    let fee = 2 * SCALE as u128;

    let first_node = MockNode::new(Script {
        send_payment: Some(payment(PaymentStatus::Created, fee)),
        ..Script::default()
    });
    let first_journal = Arc::new(SettlementJournal::open(&path).unwrap());
    let (first_backend, _) = backend_with_journal(first_node, first_journal);
    first_backend
        .get_payment_quote(&rusd(), outgoing_with_quote(None, quote_id))
        .await
        .unwrap();
    drop(first_backend);

    let restarted_node = MockNode::new(Script {
        get_payment: VecDeque::from(vec![Some(payment_with_preimage(
            PaymentStatus::Success,
            fee,
        ))]),
        ..Script::default()
    });
    let restarted_journal = Arc::new(SettlementJournal::open(&path).unwrap());
    let (restarted_backend, _) = backend_with_journal(restarted_node, restarted_journal);
    let result = restarted_backend
        .check_outgoing_payment(&hash_id())
        .await
        .unwrap();

    assert_eq!(result.status, MeltQuoteState::Paid);
    assert_eq!(result.total_spent.value(), AMOUNT_ECASH + 2);
}

#[tokio::test]
async fn a_paid_outgoing_check_without_durable_principal_fails_closed() {
    let (backend, _) = backend(Script {
        get_payment: VecDeque::from(vec![Some(payment_with_preimage(PaymentStatus::Success, 0))]),
        ..Script::default()
    });

    assert!(backend.check_outgoing_payment(&hash_id()).await.is_err());
}

#[tokio::test]
async fn a_mismatched_existing_payment_cannot_mutate_the_durable_operation() {
    let quote_id = QuoteId::new();
    let journal = Arc::new(SettlementJournal::in_memory().unwrap());
    let node = MockNode::new(Script {
        get_payment: VecDeque::from(vec![Some(payment_for_hash(
            OTHER_HASH_HEX,
            PaymentStatus::Success,
            0,
        ))]),
        ..Script::default()
    });
    let (backend, _) = backend_with_journal(node, journal.clone());

    assert!(backend
        .make_payment(&rusd(), outgoing_with_quote(None, quote_id.clone()))
        .await
        .is_err());

    let durable = journal
        .by_quote_id(SettlementDirection::Outgoing, &quote_id.to_string())
        .unwrap()
        .unwrap();
    assert_eq!(durable.observed_state(), ObservedState::OutgoingQuoted);
    assert_eq!(durable.dispatch_count(), 0);
    assert!(durable.actual_fee_base().is_none());
}

#[tokio::test]
async fn a_mismatched_dispatch_response_remains_ambiguous_and_nonterminal() {
    let quote_id = QuoteId::new();
    let journal = Arc::new(SettlementJournal::in_memory().unwrap());
    let node = MockNode::new(Script {
        send_payment: Some(payment_for_hash(OTHER_HASH_HEX, PaymentStatus::Success, 0)),
        ..Script::default()
    });
    let (backend, _) = backend_with_journal(node, journal.clone());

    assert!(backend
        .make_payment(&rusd(), outgoing_with_quote(None, quote_id.clone()))
        .await
        .is_err());

    let durable = journal
        .by_quote_id(SettlementDirection::Outgoing, &quote_id.to_string())
        .unwrap()
        .unwrap();
    assert_eq!(
        durable.observed_state(),
        ObservedState::OutgoingDispatchPrepared
    );
    assert_eq!(durable.dispatch_count(), 1);
    assert!(durable.terminal_at().is_none());
}

#[tokio::test]
async fn a_terminal_operation_does_not_mask_a_later_rpc_failure() {
    let quote_id = QuoteId::new();
    let node = MockNode::new(Script {
        send_payment: Some(payment(PaymentStatus::Success, 0)),
        ..Script::default()
    });
    let (backend, node) =
        backend_with_journal(node, Arc::new(SettlementJournal::in_memory().unwrap()));
    backend
        .make_payment(&rusd(), outgoing_with_quote(None, quote_id))
        .await
        .unwrap();
    node.script.lock().await.get_error = true;

    let error = backend
        .check_outgoing_payment(&hash_id())
        .await
        .unwrap_err();
    let rendered = error.to_string();
    assert!(rendered.contains("fiber node unreachable"));
    assert!(!rendered.contains("invalid settlement journal state transition"));
}

#[tokio::test]
async fn a_wrong_network_melt_invoice_is_rejected_before_route_probe() {
    let (backend, node) = backend(Script {
        parsed_invoice: Some(invoice_with(
            cdk_fiber::wire::Currency::Fibb,
            Some(AMOUNT_BASE),
            vec![serde_json::json!({ "udt_script": PACKED_RUSD_SCRIPT })],
        )),
        ..Script::default()
    });

    assert!(backend
        .get_payment_quote(&rusd(), outgoing(None))
        .await
        .is_err());
    assert!(node.recorded.lock().await.sends.is_empty());
}

#[tokio::test]
async fn a_native_ckb_melt_invoice_is_rejected_by_a_rusd_backend() {
    let (backend, node) = backend(Script {
        parsed_invoice: Some(invoice_with(
            cdk_fiber::wire::Currency::Fibt,
            Some(AMOUNT_BASE),
            vec![],
        )),
        ..Script::default()
    });

    assert!(backend
        .get_payment_quote(&rusd(), outgoing(None))
        .await
        .is_err());
    assert!(node.recorded.lock().await.sends.is_empty());
}

#[tokio::test]
async fn a_different_udt_melt_invoice_is_rejected_before_route_probe() {
    let mut packed_other_asset = PACKED_RUSD_SCRIPT.to_string();
    packed_other_asset.replace_range(packed_other_asset.len() - 2.., "00");
    let (backend, node) = backend(Script {
        parsed_invoice: Some(invoice_with(
            cdk_fiber::wire::Currency::Fibt,
            Some(AMOUNT_BASE),
            vec![serde_json::json!({ "udt_script": packed_other_asset })],
        )),
        ..Script::default()
    });

    assert!(backend
        .get_payment_quote(&rusd(), outgoing(None))
        .await
        .is_err());
    assert!(node.recorded.lock().await.sends.is_empty());
}

#[tokio::test]
async fn malformed_or_duplicate_melt_asset_attributes_are_rejected() {
    for attrs in [
        vec![serde_json::json!({ "udt_script": "0xdeadbeef" })],
        vec![
            serde_json::json!({ "udt_script": PACKED_RUSD_SCRIPT }),
            serde_json::json!({ "udt_script": PACKED_RUSD_SCRIPT }),
        ],
    ] {
        let (backend, node) = backend(Script {
            parsed_invoice: Some(invoice_with(
                cdk_fiber::wire::Currency::Fibt,
                Some(AMOUNT_BASE),
                attrs,
            )),
            ..Script::default()
        });

        assert!(backend
            .get_payment_quote(&rusd(), outgoing(None))
            .await
            .is_err());
        assert!(node.recorded.lock().await.sends.is_empty());
    }
}

#[tokio::test]
async fn an_unroutable_melt_quote_is_rejected() {
    let (backend, _) = backend(Script {
        send_error: true,
        ..Script::default()
    });
    assert!(backend
        .get_payment_quote(&rusd(), outgoing(None))
        .await
        .is_err());
}

#[tokio::test]
async fn a_successful_melt_reports_paid_and_charges_amount_plus_fee() {
    let fee = 2 * SCALE as u128;
    let (backend, _) = backend(Script {
        get_payment: VecDeque::from(vec![
            None,
            Some(payment_with_preimage(PaymentStatus::Success, fee)),
        ]),
        send_payment: Some(payment_with_preimage(PaymentStatus::Success, fee)),
        ..Script::default()
    });

    let result = backend.make_payment(&rusd(), outgoing(None)).await.unwrap();

    assert_eq!(result.status, MeltQuoteState::Paid);
    assert_eq!(result.total_spent.value(), AMOUNT_ECASH + 2);
    assert_eq!(result.payment_proof, Some(format!("0x{}", "42".repeat(32))));
}

#[tokio::test]
async fn a_failed_melt_reports_failed() {
    let (backend, _) = backend(Script {
        get_payment: VecDeque::from(vec![None, Some(payment(PaymentStatus::Failed, 0))]),
        send_payment: Some(payment(PaymentStatus::Failed, 0)),
        ..Script::default()
    });

    let result = backend.make_payment(&rusd(), outgoing(None)).await.unwrap();
    assert_eq!(result.status, MeltQuoteState::Failed);
    assert_eq!(result.total_spent.value(), 0);
}

#[tokio::test]
async fn dispatch_intent_is_durable_before_a_failed_send_rpc_returns() {
    let quote_id = QuoteId::new();
    let journal = Arc::new(SettlementJournal::in_memory().unwrap());
    let node = MockNode::new(Script {
        send_error: true,
        ..Script::default()
    });
    let (backend, _) = backend_with_journal(node, journal.clone());

    assert!(backend
        .make_payment(&rusd(), outgoing_with_quote(None, quote_id.clone()))
        .await
        .is_err());

    let durable = journal
        .by_quote_id(SettlementDirection::Outgoing, &quote_id.to_string())
        .unwrap()
        .unwrap();
    assert_eq!(
        durable.observed_state(),
        ObservedState::OutgoingDispatchPrepared
    );
    assert_eq!(durable.dispatch_count(), 1);
    assert_eq!(
        durable.last_error_class(),
        Some(ReconciliationErrorClass::NodeRejected)
    );
}

#[tokio::test]
async fn a_lost_dispatch_response_is_not_resent_after_restart() {
    let directory = tempdir().unwrap();
    let path = directory.path().join("settlement.sqlite3");
    let quote_id = QuoteId::new();

    let first_node = MockNode::new(Script {
        send_error: true,
        ..Script::default()
    });
    let first_journal = Arc::new(SettlementJournal::open(&path).unwrap());
    let (first_backend, first_node) = backend_with_journal(first_node, first_journal);
    assert!(first_backend
        .make_payment(&rusd(), outgoing_with_quote(None, quote_id.clone()))
        .await
        .is_err());
    assert_eq!(first_node.recorded.lock().await.sends.len(), 1);
    drop(first_backend);

    let restarted_node = MockNode::new(Script::default());
    let restarted_journal = Arc::new(SettlementJournal::open(&path).unwrap());
    let (restarted_backend, restarted_node) =
        backend_with_journal(restarted_node, restarted_journal.clone());
    let result = restarted_backend
        .make_payment(&rusd(), outgoing_with_quote(None, quote_id.clone()))
        .await
        .unwrap();

    assert_eq!(result.status, MeltQuoteState::Unknown);
    assert!(
        restarted_node.recorded.lock().await.sends.is_empty(),
        "an ambiguous prior dispatch must not be repeated"
    );
    let durable = restarted_journal
        .by_quote_id(SettlementDirection::Outgoing, &quote_id.to_string())
        .unwrap()
        .unwrap();
    assert_eq!(durable.dispatch_count(), 1);
    assert_eq!(durable.observed_state(), ObservedState::OutgoingUnknown);
}

#[tokio::test]
async fn concurrent_duplicate_melts_cross_one_dispatch_boundary() {
    let quote_id = QuoteId::new();
    let journal = Arc::new(SettlementJournal::in_memory().unwrap());
    let node = MockNode::new(Script {
        get_payment: VecDeque::from(vec![None]),
        send_payment: Some(payment(PaymentStatus::Inflight, 0)),
        ..Script::default()
    });
    let (backend, node) = backend_with_journal(node, journal.clone());

    let first_unit = rusd();
    let second_unit = rusd();
    let first_options = outgoing_with_quote(None, quote_id.clone());
    let second_options = outgoing_with_quote(None, quote_id.clone());
    let (first, second) = tokio::join!(
        backend.make_payment(&first_unit, first_options),
        backend.make_payment(&second_unit, second_options)
    );

    assert!(first.is_ok() || second.is_ok());
    for response in [first, second].into_iter().flatten() {
        assert!(matches!(
            response.status,
            MeltQuoteState::Pending | MeltQuoteState::Unknown
        ));
    }
    assert_eq!(
        node.recorded.lock().await.sends.len(),
        1,
        "duplicate melt calls must not dispatch two Fiber payments"
    );
    assert_eq!(
        journal
            .by_quote_id(SettlementDirection::Outgoing, &quote_id.to_string())
            .unwrap()
            .unwrap()
            .dispatch_count(),
        1
    );
}

#[tokio::test]
async fn delayed_outgoing_success_is_announced_once_after_restart_with_actual_fee() {
    use futures::StreamExt;

    let directory = tempdir().unwrap();
    let path = directory.path().join("settlement.sqlite3");
    let quote_id = QuoteId::new();
    let fee = 2 * SCALE as u128;

    let first_node = MockNode::new(Script {
        get_payment: VecDeque::from(vec![None]),
        send_payment: Some(payment(PaymentStatus::Inflight, 0)),
        ..Script::default()
    });
    {
        let journal = Arc::new(SettlementJournal::open(&path).unwrap());
        let (backend, first_node) = backend_with_journal(first_node, journal);
        let pending = backend
            .make_payment(&rusd(), outgoing_with_quote(Some(10), quote_id.clone()))
            .await
            .unwrap();
        assert_eq!(pending.status, MeltQuoteState::Pending);
        assert_eq!(first_node.recorded.lock().await.sends.len(), 1);
    }

    let restarted_node = MockNode::new(Script {
        get_payment: VecDeque::from(vec![Some(payment_with_preimage(
            PaymentStatus::Success,
            fee,
        ))]),
        ..Script::default()
    });
    let journal = Arc::new(SettlementJournal::open(&path).unwrap());
    let (backend, restarted_node) = backend_with_journal(restarted_node, journal.clone());
    let mut stream = backend.wait_payment_event().await.unwrap();
    backend.start().await.unwrap();

    let event = tokio::time::timeout(Duration::from_secs(2), stream.next())
        .await
        .expect("the restored outgoing payment must settle")
        .expect("stream must yield");
    match event {
        cdk_common::payment::Event::PaymentSuccessful {
            quote_id: reported_quote,
            details,
        } => {
            assert_eq!(reported_quote, quote_id);
            assert_eq!(details.status, MeltQuoteState::Paid);
            assert_eq!(details.total_spent.value(), AMOUNT_ECASH + 2);
            assert_eq!(
                details.payment_proof,
                Some(format!("0x{}", "42".repeat(32)))
            );
        }
        other => panic!("expected PaymentSuccessful, got {other:?}"),
    }
    assert!(restarted_node.recorded.lock().await.sends.is_empty());
    assert!(
        tokio::time::timeout(Duration::from_millis(30), stream.next())
            .await
            .is_err(),
        "a terminal observation must not emit twice"
    );

    let operation = journal
        .by_quote_id(SettlementDirection::Outgoing, &quote_id.to_string())
        .unwrap()
        .unwrap();
    assert_eq!(operation.observed_state(), ObservedState::OutgoingSucceeded);
    assert_eq!(operation.actual_fee_base(), Some(fee));
    assert_eq!(operation.event_state(), EventState::Delivered);
    assert!(operation.terminal_at().is_some());
    backend.stop().await.unwrap();
}

#[tokio::test]
async fn delayed_outgoing_failure_is_announced_once_after_restart() {
    use futures::StreamExt;

    let directory = tempdir().unwrap();
    let path = directory.path().join("settlement.sqlite3");
    let quote_id = QuoteId::new();

    let first_node = MockNode::new(Script {
        get_payment: VecDeque::from(vec![None]),
        send_payment: Some(payment(PaymentStatus::Created, 0)),
        ..Script::default()
    });
    {
        let journal = Arc::new(SettlementJournal::open(&path).unwrap());
        let (backend, _) = backend_with_journal(first_node, journal);
        let pending = backend
            .make_payment(&rusd(), outgoing_with_quote(None, quote_id.clone()))
            .await
            .unwrap();
        assert_eq!(pending.status, MeltQuoteState::Pending);
    }

    let restarted_node = MockNode::new(Script {
        get_payment: VecDeque::from(vec![Some(payment(PaymentStatus::Failed, 0))]),
        ..Script::default()
    });
    let journal = Arc::new(SettlementJournal::open(&path).unwrap());
    let (backend, restarted_node) = backend_with_journal(restarted_node, journal.clone());
    let mut stream = backend.wait_payment_event().await.unwrap();
    backend.start().await.unwrap();

    let event = tokio::time::timeout(Duration::from_secs(2), stream.next())
        .await
        .expect("the restored outgoing payment must fail authoritatively")
        .expect("stream must yield");
    match event {
        cdk_common::payment::Event::PaymentFailed {
            quote_id: reported_quote,
            reason,
        } => {
            assert_eq!(reported_quote, quote_id);
            assert!(reason.contains("authoritative terminal payment failure"));
        }
        other => panic!("expected PaymentFailed, got {other:?}"),
    }
    assert!(restarted_node.recorded.lock().await.sends.is_empty());

    let operation = journal
        .by_quote_id(SettlementDirection::Outgoing, &quote_id.to_string())
        .unwrap()
        .unwrap();
    assert_eq!(operation.observed_state(), ObservedState::OutgoingFailed);
    assert_eq!(operation.event_state(), EventState::Delivered);
    assert!(operation.terminal_at().is_some());
    backend.stop().await.unwrap();
}

#[tokio::test]
async fn an_outgoing_notification_queued_before_restart_is_handed_off_once() {
    use futures::StreamExt;

    let directory = tempdir().unwrap();
    let path = directory.path().join("settlement.sqlite3");
    let quote_id = QuoteId::new();
    let node = MockNode::new(Script {
        get_payment: VecDeque::from(vec![None]),
        send_payment: Some(payment(PaymentStatus::Inflight, 0)),
        ..Script::default()
    });
    {
        let journal = Arc::new(SettlementJournal::open(&path).unwrap());
        let (backend, node) = backend_with_journal(node.clone(), journal.clone());
        let pending = backend
            .make_payment(&rusd(), outgoing_with_quote(None, quote_id.clone()))
            .await
            .unwrap();
        assert_eq!(pending.status, MeltQuoteState::Pending);
        node.script.lock().await.get_payment =
            VecDeque::from(vec![Some(payment_with_preimage(PaymentStatus::Success, 0))]);

        let stream = backend.wait_payment_event().await.unwrap();
        backend.start().await.unwrap();
        wait_for_outgoing_state(
            &journal,
            ObservedState::OutgoingSucceeded,
            EventState::Pending,
        )
        .await;
        backend.stop().await.unwrap();
        drop(stream);
        tokio::time::sleep(Duration::from_millis(5)).await;
    }

    let restarted_node = MockNode::new(Script {
        get_payment: VecDeque::from(vec![Some(payment_with_preimage(PaymentStatus::Success, 0))]),
        ..Script::default()
    });
    let journal = Arc::new(SettlementJournal::open(&path).unwrap());
    let (backend, restarted_node) = backend_with_journal(restarted_node, journal.clone());
    let mut stream = backend.wait_payment_event().await.unwrap();
    backend.start().await.unwrap();

    let event = tokio::time::timeout(Duration::from_secs(2), stream.next())
        .await
        .expect("the durable outgoing notification must be restored")
        .expect("stream must yield");
    assert!(matches!(
        event,
        cdk_common::payment::Event::PaymentSuccessful {
            quote_id: reported_quote,
            ..
        } if reported_quote == quote_id
    ));
    assert!(restarted_node.recorded.lock().await.sends.is_empty());
    assert!(
        tokio::time::timeout(Duration::from_millis(30), stream.next())
            .await
            .is_err()
    );
    assert_eq!(
        journal
            .by_quote_id(SettlementDirection::Outgoing, &quote_id.to_string())
            .unwrap()
            .unwrap()
            .event_state(),
        EventState::Delivered
    );
    backend.stop().await.unwrap();
}

#[tokio::test]
async fn concurrent_terminal_checks_claim_one_outgoing_delivery_without_redispatch() {
    use futures::StreamExt;

    let quote_id = QuoteId::new();
    let journal = Arc::new(SettlementJournal::in_memory().unwrap());
    let node = MockNode::new(Script {
        get_payment: VecDeque::from(vec![None]),
        send_payment: Some(payment(PaymentStatus::Inflight, 0)),
        ..Script::default()
    });
    let (backend, node) = backend_with_journal(node, journal.clone());
    let pending = backend
        .make_payment(&rusd(), outgoing_with_quote(None, quote_id.clone()))
        .await
        .unwrap();
    assert_eq!(pending.status, MeltQuoteState::Pending);
    node.script.lock().await.get_payment =
        VecDeque::from(vec![Some(payment_with_preimage(PaymentStatus::Success, 0))]);

    let first_id = hash_id();
    let second_id = hash_id();
    let (first, second) = tokio::join!(
        backend.check_outgoing_payment(&first_id),
        backend.check_outgoing_payment(&second_id)
    );
    assert_eq!(first.unwrap().status, MeltQuoteState::Paid);
    assert_eq!(second.unwrap().status, MeltQuoteState::Paid);
    assert_eq!(node.recorded.lock().await.sends.len(), 1);

    let mut stream = backend.wait_payment_event().await.unwrap();
    backend.start().await.unwrap();
    assert!(
        tokio::time::timeout(Duration::from_millis(30), stream.next())
            .await
            .is_err(),
        "a pull reconciliation that claimed delivery must suppress a replayed event"
    );
    let operation = journal
        .by_quote_id(SettlementDirection::Outgoing, &quote_id.to_string())
        .unwrap()
        .unwrap();
    assert_eq!(operation.event_state(), EventState::Delivered);
    backend.stop().await.unwrap();
}

#[tokio::test]
async fn a_melt_that_never_settles_reports_pending_never_failed() {
    // Reporting `Failed` on a timeout would return the wallet's proofs while the TLC may still
    // settle, letting it spend the same money twice.
    let (backend, _) = backend(Script {
        get_payment: VecDeque::from(vec![None, Some(payment(PaymentStatus::Inflight, 0))]),
        send_payment: Some(payment(PaymentStatus::Inflight, 0)),
        ..Script::default()
    });

    let result = backend.make_payment(&rusd(), outgoing(None)).await.unwrap();
    assert_eq!(result.status, MeltQuoteState::Pending);
    assert_eq!(result.total_spent.value(), 0);
}

#[tokio::test]
async fn an_in_flight_melt_is_never_dispatched_twice() {
    // FNN refuses to re-send a payment whose session is not `Failed`; a retried melt must report
    // the existing session instead of dispatching a second TLC.
    let (backend, node) = backend(Script {
        get_payment: VecDeque::from(vec![Some(payment(PaymentStatus::Inflight, 0))]),
        ..Script::default()
    });

    let result = backend.make_payment(&rusd(), outgoing(None)).await.unwrap();

    assert_eq!(result.status, MeltQuoteState::Pending);
    assert!(
        node.recorded.lock().await.sends.is_empty(),
        "a second TLC must not be dispatched"
    );
}

#[tokio::test]
async fn an_already_settled_melt_is_reported_without_re_paying() {
    let fee = SCALE as u128;
    let (backend, node) = backend(Script {
        get_payment: VecDeque::from(vec![Some(payment(PaymentStatus::Success, fee))]),
        ..Script::default()
    });

    let result = backend.make_payment(&rusd(), outgoing(None)).await.unwrap();

    assert_eq!(result.status, MeltQuoteState::Paid);
    assert!(node.recorded.lock().await.sends.is_empty());
}

#[tokio::test]
async fn a_melt_raises_the_fee_rate_when_the_reserve_exceeds_half_a_percent() {
    // 10 ecash units of fee on 100 units is 10%. Left at FNN's default 0.5% rate the ceiling is
    // clamped and the payment fails to route for a fee the mint already quoted.
    let (backend, node) = backend(Script {
        get_payment: VecDeque::from(vec![None, Some(payment(PaymentStatus::Success, 0))]),
        send_payment: Some(payment(PaymentStatus::Success, 0)),
        ..Script::default()
    });

    backend
        .make_payment(&rusd(), outgoing(Some(10)))
        .await
        .unwrap();

    let recorded = node.recorded.lock().await;
    let sent = &recorded.sends[0];
    assert_eq!(sent.dry_run, Some(false));
    assert_eq!(sent.max_fee_amount, Some(10 * SCALE as u128));

    let rate = sent
        .max_fee_rate
        .expect("rate must be raised above the default 5");
    assert!(rate >= 100, "10% of the amount needs 100ppt, got {rate}");
    assert!(AMOUNT_BASE * rate as u128 / 1000 >= 10 * SCALE as u128);
}

#[tokio::test]
async fn a_modest_fee_reserve_leaves_the_default_rate_alone() {
    let (backend, node) = backend(Script {
        get_payment: VecDeque::from(vec![None, Some(payment(PaymentStatus::Success, 0))]),
        send_payment: Some(payment(PaymentStatus::Success, 0)),
        ..Script::default()
    });

    // 0 ecash units of reserve is well under 0.5% of the amount.
    backend
        .make_payment(&rusd(), outgoing(Some(0)))
        .await
        .unwrap();

    assert_eq!(node.recorded.lock().await.sends[0].max_fee_rate, None);
}

#[tokio::test]
async fn an_outgoing_payment_the_node_never_saw_is_unknown_not_failed() {
    // `Failed` would let the mint hand the wallet its proofs back. The node simply has no record.
    let (backend, _) = backend(Script::default());

    let result = backend.check_outgoing_payment(&hash_id()).await.unwrap();
    assert_eq!(result.status, MeltQuoteState::Unknown);
    assert_eq!(result.total_spent.value(), 0);
}

#[tokio::test]
async fn a_known_outgoing_payment_reports_its_state() {
    let (backend, _) = backend(Script {
        get_payment: VecDeque::from(vec![Some(payment_with_preimage(
            PaymentStatus::Inflight,
            0,
        ))]),
        ..Script::default()
    });

    let result = backend.check_outgoing_payment(&hash_id()).await.unwrap();
    assert_eq!(result.status, MeltQuoteState::Pending);
    // Even a malformed/malicious node response cannot expose a proof before terminal success.
    assert!(result.payment_proof.is_none());
}

#[tokio::test]
async fn a_melt_in_a_foreign_unit_is_rejected() {
    let (backend, _) = backend(Script::default());
    assert!(backend
        .get_payment_quote(&CurrencyUnit::Sat, outgoing(None))
        .await
        .is_err());
    assert!(backend
        .make_payment(&CurrencyUnit::Sat, outgoing(None))
        .await
        .is_err());
}

#[tokio::test]
async fn a_concurrent_event_stream_subscription_is_rejected() {
    let (backend, _) = backend(Script::default());

    assert!(!backend.is_payment_event_stream_active());
    let _stream = backend.wait_payment_event().await.unwrap();
    assert!(backend.is_payment_event_stream_active());

    // The receiver is taken; a second subscription must fail rather than silently deadlock.
    assert!(backend.wait_payment_event().await.is_err());
}

#[tokio::test]
async fn dropping_the_stream_clears_the_active_flag() {
    let (backend, _) = backend(Script::default());

    let stream = backend.wait_payment_event().await.unwrap();
    assert!(backend.is_payment_event_stream_active());

    drop(stream);
    assert!(!backend.is_payment_event_stream_active());

    let replacement = backend.wait_payment_event().await.unwrap();
    assert!(backend.is_payment_event_stream_active());
    drop(replacement);
}

#[tokio::test]
async fn a_settled_invoice_is_announced_on_the_event_stream() {
    use futures::StreamExt;

    let (backend, node) = backend(Script::default());

    let mut stream = backend.wait_payment_event().await.unwrap();
    backend
        .create_incoming_payment_request(incoming(AMOUNT_ECASH, rusd()))
        .await
        .unwrap();
    backend.start().await.unwrap();
    node.script.lock().await.invoice_status = Some(CkbInvoiceStatus::Received);
    assert!(
        tokio::time::timeout(Duration::from_millis(20), stream.next())
            .await
            .is_err()
    );
    node.script.lock().await.invoice_status = Some(CkbInvoiceStatus::Paid);

    let event = tokio::time::timeout(Duration::from_secs(2), stream.next())
        .await
        .expect("the sweeper must announce a settled invoice")
        .expect("stream must yield");

    match event {
        cdk_common::payment::Event::PaymentReceived(received) => {
            assert_eq!(received.payment_amount.value(), AMOUNT_ECASH);
            assert_eq!(received.payment_identifier, hash_id());
        }
        other => panic!("expected PaymentReceived, got {other:?}"),
    }

    // The pinned stream API cannot acknowledge CDK's database commit. A pull check must remain a
    // usable, idempotent recovery path after the push notification has been durably claimed.
    let recovered = backend
        .check_incoming_payment_status(&hash_id())
        .await
        .unwrap();
    assert_eq!(recovered.len(), 1);
    assert_eq!(recovered[0].payment_amount.value(), AMOUNT_ECASH);

    backend.stop().await.unwrap();
}

#[tokio::test]
async fn a_buffered_notification_survives_stream_reconnection() {
    use futures::StreamExt;

    let journal = Arc::new(SettlementJournal::in_memory().unwrap());
    let node = MockNode::new(Script {
        invoice_status: Some(CkbInvoiceStatus::Paid),
        ..Script::default()
    });
    let (backend, _) = backend_with_journal(node, journal.clone());
    backend
        .create_incoming_payment_request(incoming(AMOUNT_ECASH, rusd()))
        .await
        .unwrap();

    let first_stream = backend.wait_payment_event().await.unwrap();
    backend.start().await.unwrap();
    wait_for_incoming_state(&journal, ObservedState::IncomingPaid, EventState::Pending).await;
    drop(first_stream);

    let mut replacement = backend.wait_payment_event().await.unwrap();
    let event = tokio::time::timeout(Duration::from_secs(2), replacement.next())
        .await
        .expect("the replacement stream must receive the buffered payment")
        .expect("stream must yield");
    assert!(matches!(
        event,
        cdk_common::payment::Event::PaymentReceived(_)
    ));

    let operation = journal
        .by_payment_hash(SettlementDirection::Incoming, HASH_HEX)
        .unwrap()
        .unwrap();
    assert_eq!(operation.event_state(), EventState::Delivered);
    backend.stop().await.unwrap();
}

#[tokio::test]
async fn an_invoice_paid_while_the_processor_is_down_is_restored_on_start() {
    use futures::StreamExt;

    let directory = tempdir().unwrap();
    let path = directory.path().join("settlement.sqlite3");
    let quote_id = QuoteId::new();
    let node = MockNode::new(Script::default());
    {
        let journal = Arc::new(SettlementJournal::open(&path).unwrap());
        let (backend, _) = backend_with_journal(node.clone(), journal);
        backend
            .create_incoming_payment_request(incoming_with_quote(AMOUNT_ECASH, rusd(), quote_id))
            .await
            .unwrap();
    }

    node.script.lock().await.invoice_status = Some(CkbInvoiceStatus::Paid);
    let journal = Arc::new(SettlementJournal::open(&path).unwrap());
    let (backend, _) = backend_with_journal(node, journal.clone());
    let mut stream = backend.wait_payment_event().await.unwrap();
    backend.start().await.unwrap();

    let event = tokio::time::timeout(Duration::from_secs(2), stream.next())
        .await
        .expect("the restored watch must detect payment")
        .expect("stream must yield");
    assert!(matches!(
        event,
        cdk_common::payment::Event::PaymentReceived(_)
    ));

    let operation = journal
        .by_payment_hash(SettlementDirection::Incoming, HASH_HEX)
        .unwrap()
        .unwrap();
    assert_eq!(operation.observed_state(), ObservedState::IncomingPaid);
    assert_eq!(operation.event_state(), EventState::Delivered);
    assert!(operation.terminal_at().is_some());
    backend.stop().await.unwrap();
}

#[tokio::test]
async fn a_paid_notification_queued_before_restart_is_handed_off_once() {
    use futures::StreamExt;

    let directory = tempdir().unwrap();
    let path = directory.path().join("settlement.sqlite3");
    let quote_id = QuoteId::new();
    let node = MockNode::new(Script {
        invoice_status: Some(CkbInvoiceStatus::Paid),
        ..Script::default()
    });
    {
        let journal = Arc::new(SettlementJournal::open(&path).unwrap());
        let (backend, _) = backend_with_journal(node.clone(), journal.clone());
        backend
            .create_incoming_payment_request(incoming_with_quote(
                AMOUNT_ECASH,
                rusd(),
                quote_id.clone(),
            ))
            .await
            .unwrap();
        backend.start().await.unwrap();
        wait_for_incoming_state(&journal, ObservedState::IncomingPaid, EventState::Pending).await;
        backend.stop().await.unwrap();
        tokio::time::sleep(Duration::from_millis(5)).await;
    }

    let journal = Arc::new(SettlementJournal::open(&path).unwrap());
    let (backend, _) = backend_with_journal(node, journal.clone());
    let mut stream = backend.wait_payment_event().await.unwrap();
    backend.start().await.unwrap();
    backend
        .create_incoming_payment_request(incoming_with_quote(AMOUNT_ECASH, rusd(), quote_id))
        .await
        .unwrap();

    let event = tokio::time::timeout(Duration::from_secs(2), stream.next())
        .await
        .expect("the pending durable notification must be restored")
        .expect("stream must yield");
    assert!(matches!(
        event,
        cdk_common::payment::Event::PaymentReceived(_)
    ));
    assert!(
        tokio::time::timeout(Duration::from_millis(30), stream.next())
            .await
            .is_err()
    );

    let operation = journal
        .by_payment_hash(SettlementDirection::Incoming, HASH_HEX)
        .unwrap()
        .unwrap();
    assert_eq!(operation.event_state(), EventState::Delivered);
    backend.stop().await.unwrap();
}

#[tokio::test]
async fn repeated_paid_status_checks_do_not_requeue_a_credit_event() {
    use futures::StreamExt;

    let journal = Arc::new(SettlementJournal::in_memory().unwrap());
    let node = MockNode::new(Script {
        invoice_status: Some(CkbInvoiceStatus::Paid),
        ..Script::default()
    });
    let (backend, _) = backend_with_journal(node, journal.clone());
    backend
        .create_incoming_payment_request(incoming(AMOUNT_ECASH, rusd()))
        .await
        .unwrap();

    for _ in 0..2 {
        let responses = backend
            .check_incoming_payment_status(&hash_id())
            .await
            .unwrap();
        assert_eq!(responses.len(), 1);
        assert_eq!(responses[0].payment_amount.value(), AMOUNT_ECASH);
    }

    let operation = journal
        .by_payment_hash(SettlementDirection::Incoming, HASH_HEX)
        .unwrap()
        .unwrap();
    assert_eq!(operation.event_state(), EventState::Delivered);

    let mut stream = backend.wait_payment_event().await.unwrap();
    backend.start().await.unwrap();
    assert!(
        tokio::time::timeout(Duration::from_millis(30), stream.next())
            .await
            .is_err()
    );
    backend.stop().await.unwrap();
}

#[tokio::test]
async fn an_expired_watch_becomes_terminal_and_is_not_restored() {
    let directory = tempdir().unwrap();
    let path = directory.path().join("settlement.sqlite3");
    let node = MockNode::new(Script {
        invoice_status: Some(CkbInvoiceStatus::Expired),
        ..Script::default()
    });
    {
        let journal = Arc::new(SettlementJournal::open(&path).unwrap());
        let (backend, _) = backend_with_journal(node.clone(), journal.clone());
        backend
            .create_incoming_payment_request(incoming(AMOUNT_ECASH, rusd()))
            .await
            .unwrap();
        backend.start().await.unwrap();
        wait_for_incoming_state(
            &journal,
            ObservedState::IncomingExpired,
            EventState::Pending,
        )
        .await;
        backend.stop().await.unwrap();
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    assert_eq!(node.recorded.lock().await.invoice_lookups.len(), 1);

    let journal = Arc::new(SettlementJournal::open(&path).unwrap());
    let (backend, _) = backend_with_journal(node.clone(), journal);
    backend.start().await.unwrap();
    tokio::time::sleep(Duration::from_millis(20)).await;
    assert_eq!(node.recorded.lock().await.invoice_lookups.len(), 1);
    backend.stop().await.unwrap();
}

#[tokio::test]
async fn an_old_malformed_watch_is_checked_once_then_left_for_manual_recovery() {
    let mut malformed = invoice(Some(AMOUNT_BASE + SCALE as u128));
    malformed.data.payment_hash = HASH_HEX.to_string();
    let node = MockNode::new(Script {
        invoice_result: Some(GetInvoiceResult {
            invoice: malformed,
            status: CkbInvoiceStatus::Paid,
        }),
        ..Script::default()
    });
    let journal = Arc::new(SettlementJournal::in_memory().unwrap());
    let mut bounded = config();
    bounded.incoming_watch_grace = Duration::ZERO;
    let (backend, _) = backend_with_config(node.clone(), journal.clone(), bounded);
    backend
        .create_incoming_payment_request(incoming_with_quote_and_expiry(
            AMOUNT_ECASH,
            rusd(),
            QuoteId::new(),
            Some(0),
        ))
        .await
        .unwrap();
    backend.start().await.unwrap();
    tokio::time::sleep(Duration::from_millis(30)).await;

    assert_eq!(node.recorded.lock().await.invoice_lookups.len(), 1);
    let operation = journal
        .by_payment_hash(SettlementDirection::Incoming, HASH_HEX)
        .unwrap()
        .unwrap();
    assert_eq!(operation.observed_state(), ObservedState::IncomingOpen);
    assert_eq!(operation.event_state(), EventState::Pending);
    assert_eq!(
        operation.last_error_class(),
        Some(ReconciliationErrorClass::InvalidResponse)
    );
    assert!(backend
        .check_incoming_payment_status(&hash_id())
        .await
        .is_err());
    assert_eq!(node.recorded.lock().await.invoice_lookups.len(), 2);
    backend.stop().await.unwrap();
}

#[tokio::test]
async fn an_old_unavailable_watch_is_checked_once_then_left_for_manual_recovery() {
    let node = MockNode::new(Script {
        invoice_error: true,
        ..Script::default()
    });
    let journal = Arc::new(SettlementJournal::in_memory().unwrap());
    let mut bounded = config();
    bounded.incoming_watch_grace = Duration::ZERO;
    let (backend, _) = backend_with_config(node.clone(), journal.clone(), bounded);
    backend
        .create_incoming_payment_request(incoming_with_quote_and_expiry(
            AMOUNT_ECASH,
            rusd(),
            QuoteId::new(),
            Some(0),
        ))
        .await
        .unwrap();
    backend.start().await.unwrap();
    tokio::time::sleep(Duration::from_millis(30)).await;

    assert_eq!(node.recorded.lock().await.invoice_lookups.len(), 1);
    let operation = journal
        .by_payment_hash(SettlementDirection::Incoming, HASH_HEX)
        .unwrap()
        .unwrap();
    assert_eq!(operation.observed_state(), ObservedState::IncomingOpen);
    assert_eq!(operation.event_state(), EventState::Pending);
    assert_eq!(
        operation.last_error_class(),
        Some(ReconciliationErrorClass::RpcUnavailable)
    );
    assert!(backend
        .check_incoming_payment_status(&hash_id())
        .await
        .is_err());
    assert_eq!(node.recorded.lock().await.invoice_lookups.len(), 2);
    backend.stop().await.unwrap();
}

#[tokio::test]
async fn a_stalled_rpc_reaches_its_deadline_without_blocking_other_reconciliation() {
    use futures::StreamExt;

    let node = IsolatingNode::new();
    let journal = Arc::new(SettlementJournal::in_memory().unwrap());
    let mut bounded = config();
    bounded.rpc_request_timeout = Duration::from_millis(200);
    bounded.reconciliation_concurrency = 2;
    let backend = FiberBackend::new(node.clone(), bounded.clone(), journal.clone()).unwrap();
    for hash in [HASH_HEX, OTHER_HASH_HEX, THIRD_HASH_HEX] {
        insert_incoming_operation(&journal, &bounded, hash);
    }

    let mut stream = backend.wait_payment_event().await.unwrap();
    backend.start().await.unwrap();
    let event = tokio::time::timeout(Duration::from_millis(100), stream.next())
        .await
        .expect("an unrelated invoice must settle before the stalled RPC deadline")
        .expect("the event stream must remain open");
    let reported_hash = match event {
        cdk_common::payment::Event::PaymentReceived(received) => received.payment_identifier,
        other => panic!("expected PaymentReceived, got {other:?}"),
    };
    assert_ne!(reported_hash, hash_id());

    for _ in 0..60 {
        if backend.settlement_metrics().rpc_timeouts_total > 0 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    let metrics = backend.settlement_metrics();
    assert_eq!(metrics.rpc_timeouts_total, 1);
    assert_eq!(metrics.reconciliation_in_flight, 0);
    assert_eq!(node.maximum_active.load(Ordering::SeqCst), 2);
    assert!(
        node.maximum_active.load(Ordering::SeqCst) <= bounded.reconciliation_concurrency,
        "the scheduler must enforce its global concurrency limit"
    );
    backend.stop().await.unwrap();
}

#[tokio::test]
async fn a_slow_status_query_cannot_extend_make_payment_past_its_operation_deadline() {
    let (backend, _) = backend(Script {
        get_payment: VecDeque::from(vec![None, Some(payment(PaymentStatus::Inflight, 0))]),
        get_payment_delays: VecDeque::from(vec![Duration::ZERO, Duration::from_secs(1)]),
        send_payment: Some(payment(PaymentStatus::Inflight, 0)),
        ..Script::default()
    });
    let started = tokio::time::Instant::now();

    let response = backend.make_payment(&rusd(), outgoing(None)).await.unwrap();

    assert_eq!(response.status, MeltQuoteState::Pending);
    assert!(started.elapsed() < Duration::from_millis(500));
    assert_eq!(backend.settlement_metrics().rpc_timeouts_total, 1);
}

#[tokio::test]
async fn a_timed_out_dispatch_is_reconciled_and_never_sent_twice() {
    let journal = Arc::new(SettlementJournal::in_memory().unwrap());
    let node = MockNode::new(Script {
        get_payment: VecDeque::from(vec![None]),
        send_delay: Some(Duration::from_secs(1)),
        ..Script::default()
    });
    let mut bounded = config();
    bounded.rpc_request_timeout = Duration::from_millis(20);
    bounded.payment_timeout = Duration::from_millis(100);
    let (backend, node) = backend_with_config(node, journal.clone(), bounded);
    let quote_id = QuoteId::new();

    assert!(backend
        .make_payment(&rusd(), outgoing_with_quote(None, quote_id.clone()))
        .await
        .is_err());
    let timed_out = journal
        .by_quote_id(SettlementDirection::Outgoing, &quote_id.to_string())
        .unwrap()
        .unwrap();
    assert_eq!(timed_out.dispatch_count(), 1);
    assert_eq!(
        timed_out.last_error_class(),
        Some(ReconciliationErrorClass::Timeout)
    );
    let retry = backend
        .make_payment(&rusd(), outgoing_with_quote(None, quote_id.clone()))
        .await
        .unwrap();

    assert_eq!(retry.status, MeltQuoteState::Unknown);
    assert_eq!(node.recorded.lock().await.sends.len(), 1);
    let operation = journal
        .by_quote_id(SettlementDirection::Outgoing, &quote_id.to_string())
        .unwrap()
        .unwrap();
    assert_eq!(operation.dispatch_count(), 1);
    assert_eq!(operation.last_error_class(), None);
    let metrics = backend.settlement_metrics();
    assert_eq!(metrics.rpc_timeouts_total, 1);
    assert_eq!(metrics.reconciliation_retries_total, 1);
}

#[tokio::test]
async fn a_transport_outage_backs_off_then_recovers_without_losing_the_watch() {
    use futures::StreamExt;

    let node = MockNode::new(Script {
        invoice_status: Some(CkbInvoiceStatus::Paid),
        invoice_errors_remaining: 1,
        ..Script::default()
    });
    let journal = Arc::new(SettlementJournal::in_memory().unwrap());
    let mut bounded = config();
    bounded.reconciliation_max_backoff = Duration::from_secs(1);
    let (backend, _) = backend_with_config(node, journal.clone(), bounded);
    backend
        .create_incoming_payment_request(incoming(AMOUNT_ECASH, rusd()))
        .await
        .unwrap();
    let mut stream = backend.wait_payment_event().await.unwrap();
    backend.start().await.unwrap();

    let event = tokio::time::timeout(Duration::from_secs(3), stream.next())
        .await
        .expect("the retry must observe the recovered endpoint")
        .expect("the event stream must remain open");
    assert!(matches!(
        event,
        cdk_common::payment::Event::PaymentReceived(_)
    ));
    let operation = journal
        .by_payment_hash(SettlementDirection::Incoming, HASH_HEX)
        .unwrap()
        .unwrap();
    assert_eq!(operation.observed_state(), ObservedState::IncomingPaid);
    assert_eq!(operation.last_error_class(), None);
    assert!(operation.reconciliation_count() >= 2);
    let metrics = backend.settlement_metrics();
    assert_eq!(metrics.rpc_transport_failures_total, 1);
    assert_eq!(metrics.reconciliation_retries_total, 1);
    backend.stop().await.unwrap();
}

#[tokio::test]
async fn repeated_transport_errors_use_bounded_jittered_backoff() {
    let node = MockNode::new(Script {
        invoice_error: true,
        ..Script::default()
    });
    let journal = Arc::new(SettlementJournal::in_memory().unwrap());
    let mut bounded = config();
    bounded.poll_interval = Duration::from_secs(1);
    bounded.reconciliation_max_backoff = Duration::from_secs(4);
    let (backend, _) = backend_with_config(node, journal.clone(), bounded);
    backend
        .create_incoming_payment_request(incoming(AMOUNT_ECASH, rusd()))
        .await
        .unwrap();

    let mut delays = Vec::new();
    for _ in 0..6 {
        assert!(backend
            .check_incoming_payment_status(&hash_id())
            .await
            .is_err());
        let operation = journal
            .by_payment_hash(SettlementDirection::Incoming, HASH_HEX)
            .unwrap()
            .unwrap();
        delays.push(
            operation
                .next_reconcile_at()
                .saturating_sub(operation.last_reconciled_at().unwrap()),
        );
    }

    assert!(delays.iter().all(|delay| (1..=4).contains(delay)));
    assert!(
        delays.iter().any(|delay| *delay > 1),
        "repeated errors must grow beyond the base poll interval"
    );
    assert_eq!(backend.settlement_metrics().reconciliation_retries_total, 6);
}
