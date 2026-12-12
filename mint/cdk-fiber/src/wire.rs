//! JSON-RPC wire types for the Fiber Network Node (FNN).
//!
//! These mirror `fiber-json-types` but are re-declared here so the crate does not pull the broad
//! `ckb-*` type, Molecule, and schema dependency tree for what amounts to a handful of structs.
//!
//! FNN encodes every integer as a `0x`-prefixed, minimal-form lowercase hex string: zero is
//! `"0x0"`, never `"0x00"`. Its deserializers reject redundant leading zeros, so the encoders
//! here must emit minimal form. Hashes are `0x`-prefixed 32-byte hex; note that FNN's *pubkeys*
//! are hex *without* a `0x` prefix — a different convention in the same payload.

use serde::{Deserialize, Serialize};

use crate::error::Error;

/// Parses one of FNN's `0x`-prefixed hex integers. Leading zeros are tolerated on the way in;
/// only the encoder has to emit minimal form.
fn parse_hex_u128(raw: &str) -> Result<u128, String> {
    let body = raw
        .strip_prefix("0x")
        .ok_or_else(|| format!("expected a 0x-prefixed hex integer, got `{raw}`"))?;
    u128::from_str_radix(body, 16).map_err(|e| format!("bad hex integer `{raw}`: {e}"))
}

/// Encodes an optional `u64` the way FNN reads it. Serialize-only: no response field the mint
/// consumes carries one.
fn serialize_opt_hex_u64<S: serde::Serializer>(v: &Option<u64>, s: S) -> Result<S::Ok, S::Error> {
    match v {
        Some(v) => s.serialize_str(&format!("0x{v:x}")),
        None => s.serialize_none(),
    }
}

/// A `#[serde(with = ...)]` codec for a required `0x`-hex integer.
macro_rules! hex_codec {
    ($m:ident, $t:ty, $parse:path) => {
        pub(crate) mod $m {
            use serde::{de::Error as _, Deserialize, Deserializer, Serializer};

            pub fn serialize<S: Serializer>(v: &$t, s: S) -> Result<S::Ok, S::Error> {
                s.serialize_str(&format!("0x{:x}", v))
            }

            pub fn deserialize<'de, D: Deserializer<'de>>(d: D) -> Result<$t, D::Error> {
                let raw = String::deserialize(d)?;
                $parse(&raw).map_err(D::Error::custom)
            }
        }
    };
}

/// The same, for an optional field: absent decodes to `None`, `None` encodes to `null`.
macro_rules! hex_codec_opt {
    ($m:ident, $t:ty, $parse:path) => {
        pub(crate) mod $m {
            use serde::{de::Error as _, Deserialize, Deserializer, Serializer};

            pub fn serialize<S: Serializer>(v: &Option<$t>, s: S) -> Result<S::Ok, S::Error> {
                match v {
                    Some(v) => s.serialize_str(&format!("0x{:x}", v)),
                    None => s.serialize_none(),
                }
            }

            pub fn deserialize<'de, D: Deserializer<'de>>(d: D) -> Result<Option<$t>, D::Error> {
                match Option::<String>::deserialize(d)? {
                    Some(raw) => $parse(&raw).map(Some).map_err(D::Error::custom),
                    None => Ok(None),
                }
            }
        }
    };
}

hex_codec!(hex_u128, u128, super::parse_hex_u128);
hex_codec_opt!(opt_hex_u128, u128, super::parse_hex_u128);

/// Renders a 32-byte hash the way FNN expects it: `0x` followed by 64 lowercase hex chars.
pub fn hash_to_hex(bytes: &[u8; 32]) -> String {
    let mut s = String::with_capacity(66);
    s.push_str("0x");
    for b in bytes {
        s.push_str(&format!("{b:02x}"));
    }
    s
}

/// Parses a 32-byte hash. FNN emits the `0x` prefix; it is tolerated as absent on input.
pub fn hash_from_hex(raw: &str) -> Result<[u8; 32], Error> {
    let body = raw.strip_prefix("0x").unwrap_or(raw);
    if body.len() != 64 {
        return Err(Error::InvalidHash(raw.to_string()));
    }
    let mut out = [0u8; 32];
    for (i, byte) in out.iter_mut().enumerate() {
        *byte = u8::from_str_radix(&body[i * 2..i * 2 + 2], 16)
            .map_err(|_| Error::InvalidHash(raw.to_string()))?;
    }
    Ok(out)
}

fn deserialize_opt_hash<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<String>, D::Error> {
    use serde::de::Error as _;

    Option::<String>::deserialize(deserializer)?
        .map(|raw| {
            hash_from_hex(&raw)
                .map(|bytes| hash_to_hex(&bytes))
                .map_err(D::Error::custom)
        })
        .transpose()
}

/// A CKB script, as FNN's JSON-RPC encodes it. Identifies the UDT (e.g. RUSD).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Script {
    /// `0x`-prefixed 32-byte code hash.
    pub code_hash: String,
    /// One of `type`, `data`, `data1`, `data2`.
    pub hash_type: String,
    /// `0x`-prefixed script args.
    pub args: String,
}

impl Script {
    pub(crate) fn matches(&self, other: &Self) -> bool {
        self.code_hash.eq_ignore_ascii_case(&other.code_hash)
            && self.hash_type.eq_ignore_ascii_case(&other.hash_type)
            && self.args.eq_ignore_ascii_case(&other.args)
    }
}

/// The invoice's network. Serialized as the bare PascalCase variant name.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum Currency {
    /// Mainnet.
    Fibb,
    /// Testnet.
    Fibt,
    /// Devnet.
    Fibd,
}

/// Lifecycle of an invoice held by the node.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum CkbInvoiceStatus {
    /// Created, unpaid.
    Open,
    /// Cancelled by the payee.
    Cancelled,
    /// Past its expiry.
    Expired,
    /// A TLC arrived but has not settled. Only reachable for hold invoices.
    Received,
    /// Settled. The only status that means the mint holds the funds.
    Paid,
}

/// Parameters for `new_invoice`.
///
/// `payment_preimage` and `payment_hash` are deliberately absent. FNN treats *both* being
/// omitted as a request for a standard invoice: it generates a random preimage, stores it, and
/// auto-settles an arriving TLC. Supplying only `payment_hash` would instead create a *hold*
/// invoice, whose TLC stalls in `Received` until `settle_invoice` is called. A mint must never
/// hold, so both fields stay off the wire.
#[derive(Clone, Serialize)]
pub struct NewInvoiceParams {
    /// Amount in the UDT's base units (RUSD has 8 decimals).
    #[serde(with = "hex_u128")]
    pub amount: u128,
    /// Human-readable memo.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    /// Must match the node's network or FNN rejects the call.
    pub currency: Currency,
    /// Seconds until the invoice expires.
    #[serde(
        skip_serializing_if = "Option::is_none",
        serialize_with = "serialize_opt_hex_u64"
    )]
    pub expiry: Option<u64>,
    /// The UDT this invoice is denominated in. Absent means native CKB.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub udt_type_script: Option<Script>,
}

impl std::fmt::Debug for NewInvoiceParams {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("NewInvoiceParams")
            .field("amount", &self.amount)
            .field(
                "description",
                &self.description.as_ref().map(|_| "[REDACTED]"),
            )
            .field("currency", &self.currency)
            .field("expiry", &self.expiry)
            .field("udt_type_script", &self.udt_type_script)
            .finish()
    }
}

/// The body of a decoded invoice.
#[derive(Clone, Deserialize)]
pub struct InvoiceData {
    /// `0x`-prefixed payment hash.
    pub payment_hash: String,
    /// Invoice attributes. FNN represents each enum variant as a one-key JSON object.
    #[serde(default)]
    pub attrs: Vec<serde_json::Value>,
}

impl std::fmt::Debug for InvoiceData {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("InvoiceData")
            .field("payment_hash", &"[REDACTED]")
            .field("attribute_count", &self.attrs.len())
            .finish()
    }
}

fn read_u32_le(bytes: &[u8], offset: usize) -> Result<usize, Error> {
    let value = bytes
        .get(offset..offset + 4)
        .ok_or(Error::InvalidInvoiceAsset)?;
    Ok(u32::from_le_bytes(value.try_into().map_err(|_| Error::InvalidInvoiceAsset)?) as usize)
}

fn decode_hex_bytes(raw: &str) -> Result<Vec<u8>, Error> {
    let body = raw.strip_prefix("0x").ok_or(Error::InvalidInvoiceAsset)?;
    if body.is_empty() || body.len() % 2 != 0 || !body.bytes().all(|byte| byte.is_ascii_hexdigit())
    {
        return Err(Error::InvalidInvoiceAsset);
    }
    (0..body.len())
        .step_by(2)
        .map(|offset| {
            u8::from_str_radix(&body[offset..offset + 2], 16)
                .map_err(|_| Error::InvalidInvoiceAsset)
        })
        .collect()
}

fn hex_bytes(bytes: &[u8]) -> String {
    let mut encoded = String::with_capacity(2 + bytes.len() * 2);
    encoded.push_str("0x");
    for byte in bytes {
        encoded.push_str(&format!("{byte:02x}"));
    }
    encoded
}

fn decode_packed_script(raw: &str) -> Result<Script, Error> {
    let bytes = decode_hex_bytes(raw)?;
    let total = read_u32_le(&bytes, 0)?;
    let code_hash_offset = read_u32_le(&bytes, 4)?;
    let hash_type_offset = read_u32_le(&bytes, 8)?;
    let args_offset = read_u32_le(&bytes, 12)?;
    if total != bytes.len()
        || code_hash_offset != 16
        || hash_type_offset.checked_sub(code_hash_offset) != Some(32)
        || args_offset.checked_sub(hash_type_offset) != Some(1)
    {
        return Err(Error::InvalidInvoiceAsset);
    }

    let hash_type = match bytes.get(hash_type_offset) {
        Some(0) => "data",
        Some(1) => "type",
        Some(2) => "data1",
        Some(4) => "data2",
        _ => return Err(Error::InvalidInvoiceAsset),
    };
    let args_len = read_u32_le(&bytes, args_offset)?;
    let args_start = args_offset
        .checked_add(4)
        .ok_or(Error::InvalidInvoiceAsset)?;
    let args_end = args_start
        .checked_add(args_len)
        .ok_or(Error::InvalidInvoiceAsset)?;
    if args_end != bytes.len() {
        return Err(Error::InvalidInvoiceAsset);
    }

    Ok(Script {
        code_hash: hex_bytes(
            bytes
                .get(code_hash_offset..hash_type_offset)
                .ok_or(Error::InvalidInvoiceAsset)?,
        ),
        hash_type: hash_type.to_string(),
        args: hex_bytes(
            bytes
                .get(args_start..args_end)
                .ok_or(Error::InvalidInvoiceAsset)?,
        ),
    })
}

impl InvoiceData {
    pub(crate) fn udt_type_script(&self) -> Result<Option<Script>, Error> {
        let mut encoded: Option<&str> = None;
        for attribute in &self.attrs {
            let Some(value) = attribute
                .as_object()
                .and_then(|object| object.get("udt_script"))
            else {
                continue;
            };
            let script = value.as_str().ok_or(Error::InvalidInvoiceAsset)?;
            if encoded.replace(script).is_some() {
                return Err(Error::InvalidInvoiceAsset);
            }
        }
        encoded.map(decode_packed_script).transpose()
    }
}

/// A decoded Fiber invoice.
#[derive(Debug, Clone, Deserialize)]
pub struct CkbInvoice {
    /// The invoice's network.
    pub currency: Currency,
    /// Amount in the UDT's base units. Absent for amountless invoices.
    #[serde(default, with = "opt_hex_u128")]
    pub amount: Option<u128>,
    /// Payload carrying the payment hash.
    pub data: InvoiceData,
}

/// Result of `new_invoice`.
#[derive(Clone, Deserialize)]
pub struct InvoiceResult {
    /// The bech32m-encoded invoice the payer scans.
    pub invoice_address: String,
    /// The decoded invoice.
    pub invoice: CkbInvoice,
}

impl std::fmt::Debug for InvoiceResult {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("InvoiceResult")
            .field("invoice_address", &"[REDACTED]")
            .field("invoice", &self.invoice)
            .finish()
    }
}

/// Result of `get_invoice`.
#[derive(Debug, Clone, Deserialize)]
pub struct GetInvoiceResult {
    /// The decoded invoice.
    pub invoice: CkbInvoice,
    /// Current lifecycle status.
    pub status: CkbInvoiceStatus,
}

/// Result of `parse_invoice`.
#[derive(Debug, Clone, Deserialize)]
pub struct ParseInvoiceResult {
    /// The decoded invoice.
    pub invoice: CkbInvoice,
}

/// Terminal and in-flight states of an outgoing payment.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum PaymentStatus {
    /// Session created; no TLC dispatched yet.
    Created,
    /// A TLC is in flight.
    Inflight,
    /// Settled.
    Success,
    /// Terminally failed.
    Failed,
}

/// Parameters for `send_payment`.
///
/// Only `invoice` identifies the payment: FNN merges the amount and `udt_type_script` out of the
/// invoice itself, and rejects the call if a field passed here disagrees with it. Passing them
/// redundantly buys nothing and risks a `does not match the invoice` error.
#[derive(Clone, Serialize)]
pub struct SendPaymentParams {
    /// The bech32m invoice to pay.
    pub invoice: String,
    /// Absolute fee ceiling in the UDT's base units.
    #[serde(skip_serializing_if = "Option::is_none", with = "opt_hex_u128")]
    pub max_fee_amount: Option<u128>,
    /// Fee ceiling as parts-per-thousand of the amount. FNN clamps the effective ceiling to
    /// `min(max_fee_amount, amount * max_fee_rate / 1000)`, defaulting the rate to 5 (0.5%),
    /// so a reserve above 0.5% is silently cut unless this is raised to match.
    #[serde(
        skip_serializing_if = "Option::is_none",
        serialize_with = "serialize_opt_hex_u64"
    )]
    pub max_fee_rate: Option<u64>,
    /// Compute a route and its fee without dispatching a TLC.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dry_run: Option<bool>,
}

impl std::fmt::Debug for SendPaymentParams {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SendPaymentParams")
            .field("invoice", &"[REDACTED]")
            .field("max_fee_amount", &self.max_fee_amount)
            .field("max_fee_rate", &self.max_fee_rate)
            .field("dry_run", &self.dry_run)
            .finish()
    }
}

/// Result of both `send_payment` and `get_payment`.
///
#[derive(Clone, Deserialize)]
pub struct PaymentResult {
    /// `0x`-prefixed payment hash.
    pub payment_hash: String,
    /// Preimage learned from a successful payment attempt. This is bearer-sensitive data.
    #[serde(default, deserialize_with = "deserialize_opt_hash")]
    pub payment_preimage: Option<String>,
    /// Current status.
    pub status: PaymentStatus,
    /// Routing fee actually paid, in the UDT's base units. Populated on a `dry_run` too.
    #[serde(with = "hex_u128")]
    pub fee: u128,
    /// Free-form failure reason when `status` is `Failed`.
    #[serde(default)]
    pub failed_error: Option<String>,
}

impl std::fmt::Debug for PaymentResult {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("PaymentResult")
            .field("payment_hash", &"[REDACTED]")
            .field(
                "payment_preimage",
                &self.payment_preimage.as_ref().map(|_| "[REDACTED]"),
            )
            .field("status", &self.status)
            .field("fee", &self.fee)
            .field(
                "failed_error",
                &self.failed_error.as_ref().map(|_| "[REDACTED]"),
            )
            .finish()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const RUSD_CODE_HASH: &str = "1142755a044bf2ee358cba9f2da187ce928c91cd4dc8692ded0337efa677d21a";
    const RUSD_ARGS: &str = "878fcc6f1f08d48e87bb1c3b3d5083f23f8a39c5d5c764f253b55b998526439b";
    const PACKED_RUSD_SCRIPT: &str = concat!(
        "0x55000000100000003000000031000000",
        "1142755a044bf2ee358cba9f2da187ce928c91cd4dc8692ded0337efa677d21a",
        "0120000000",
        "878fcc6f1f08d48e87bb1c3b3d5083f23f8a39c5d5c764f253b55b998526439b"
    );

    #[derive(Debug, Serialize, Deserialize, PartialEq)]
    struct Req {
        #[serde(with = "hex_u128")]
        a: u128,
        #[serde(default, with = "opt_hex_u128")]
        b: Option<u128>,
    }

    #[test]
    fn integers_serialize_in_minimal_hex_form() {
        let json = serde_json::to_string(&Req { a: 0, b: Some(100) }).unwrap();
        assert_eq!(json, r#"{"a":"0x0","b":"0x64"}"#);
    }

    #[test]
    fn zero_is_0x0_never_0x00() {
        // FNN's deserializer rejects redundant leading zeros, so this is load-bearing.
        let json = serde_json::to_string(&Req { a: 0, b: None }).unwrap();
        assert!(json.contains(r#""a":"0x0""#), "{json}");
    }

    #[test]
    fn integers_round_trip() {
        let v = Req {
            a: u128::MAX,
            b: Some(u128::MAX),
        };
        let json = serde_json::to_string(&v).unwrap();
        assert_eq!(serde_json::from_str::<Req>(&json).unwrap(), v);
    }

    #[test]
    fn hex_integers_require_the_0x_prefix() {
        assert!(serde_json::from_str::<Req>(r#"{"a":"64"}"#).is_err());
    }

    #[test]
    fn absent_optional_integer_decodes_as_none() {
        assert_eq!(
            serde_json::from_str::<Req>(r#"{"a":"0x1"}"#).unwrap().b,
            None
        );
    }

    #[test]
    fn payment_result_accepts_responses_without_a_preimage() {
        let payment: PaymentResult = serde_json::from_str(&format!(
            r#"{{"payment_hash":"0x{}","status":"Success","fee":"0x0"}}"#,
            "11".repeat(32)
        ))
        .unwrap();

        assert!(payment.payment_preimage.is_none());
    }

    #[test]
    fn payment_result_debug_redacts_sensitive_response_details() {
        // Synthetic fixture: never use or record a real payment preimage in tests.
        let preimage = format!("0x{}", "22".repeat(32));
        let failure_detail = "synthetic invoice-linked failure detail".to_string();
        let payment_hash = format!("0x{}", "11".repeat(32));
        let payment = PaymentResult {
            payment_hash: payment_hash.clone(),
            payment_preimage: Some(preimage.clone()),
            status: PaymentStatus::Success,
            fee: 0,
            failed_error: Some(failure_detail.clone()),
        };

        let debug = format!("{payment:?}");
        assert!(!debug.contains(&payment_hash));
        assert!(!debug.contains(&preimage));
        assert!(!debug.contains(&failure_detail));
        assert!(debug.contains("[REDACTED]"));
    }

    #[test]
    fn invoice_and_payment_request_debug_output_redacts_user_linked_values() {
        let invoice = "fibt1synthetic-user-linked-invoice".to_string();
        let payment_hash = format!("0x{}", "44".repeat(32));
        let description = "synthetic user identifier".to_string();
        let invoice_result = InvoiceResult {
            invoice_address: invoice.clone(),
            invoice: CkbInvoice {
                currency: Currency::Fibt,
                amount: Some(100),
                data: InvoiceData {
                    payment_hash: payment_hash.clone(),
                    attrs: vec![serde_json::json!({ "private": description })],
                },
            },
        };
        let new_invoice = NewInvoiceParams {
            amount: 100,
            description: Some(description.clone()),
            currency: Currency::Fibt,
            expiry: Some(60),
            udt_type_script: None,
        };
        let send = SendPaymentParams {
            invoice: invoice.clone(),
            max_fee_amount: Some(1),
            max_fee_rate: Some(10),
            dry_run: Some(false),
        };

        let debug = format!("{invoice_result:?} {new_invoice:?} {send:?}");
        for canary in [&invoice, &payment_hash, &description] {
            assert!(!debug.contains(canary));
        }
    }

    #[test]
    fn payment_result_rejects_a_malformed_preimage() {
        let result = serde_json::from_str::<PaymentResult>(&format!(
            r#"{{"payment_hash":"0x{}","payment_preimage":"0x01","status":"Success","fee":"0x0"}}"#,
            "11".repeat(32)
        ));

        assert!(result.is_err());
    }

    #[test]
    fn hashes_round_trip_through_hex() {
        let bytes = [0xabu8; 32];
        let hex = hash_to_hex(&bytes);
        assert_eq!(hex.len(), 66);
        assert!(hex.starts_with("0xab"));
        assert_eq!(hash_from_hex(&hex).unwrap(), bytes);
    }

    #[test]
    fn hashes_parse_with_or_without_the_prefix() {
        let bare = "5e51a85b7382b235440249867bc49e43fb30afb21bcf4663cb2ebf4f97c60078";
        assert_eq!(
            hash_from_hex(bare).unwrap(),
            hash_from_hex(&format!("0x{bare}")).unwrap()
        );
    }

    #[test]
    fn wrong_length_hashes_are_rejected() {
        assert!(hash_from_hex("0xdead").is_err());
        assert!(hash_from_hex("0xzz").is_err());
    }

    #[test]
    fn trampoline_route_hint_preserves_the_invoice_asset() {
        // Synthetic RC2 parse_invoice attributes. The route hint carries no asset identity.
        let hint = serde_json::json!({
            "trampoline_route_hint": "0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798"
        });
        let mut data = InvoiceData {
            payment_hash: hash_to_hex(&[1; 32]),
            attrs: vec![hint],
        };
        assert_eq!(data.udt_type_script().unwrap(), None);
        data.attrs
            .push(serde_json::json!({ "udt_script": PACKED_RUSD_SCRIPT }));
        assert_eq!(
            data.udt_type_script().unwrap(),
            Some(crate::config::rusd_testnet_script())
        );
    }

    #[test]
    fn packed_invoice_udt_script_decodes_to_the_exact_ckb_script() {
        let data = InvoiceData {
            payment_hash: "unused".to_string(),
            attrs: vec![serde_json::json!({ "udt_script": PACKED_RUSD_SCRIPT })],
        };
        assert_eq!(
            data.udt_type_script().unwrap(),
            Some(Script {
                code_hash: format!("0x{RUSD_CODE_HASH}"),
                hash_type: "type".to_string(),
                args: format!("0x{RUSD_ARGS}"),
            })
        );
    }

    #[test]
    fn invoice_asset_script_must_be_unique_and_well_formed() {
        let duplicate = InvoiceData {
            payment_hash: "unused".to_string(),
            attrs: vec![
                serde_json::json!({ "udt_script": PACKED_RUSD_SCRIPT }),
                serde_json::json!({ "udt_script": PACKED_RUSD_SCRIPT }),
            ],
        };
        assert!(matches!(
            duplicate.udt_type_script(),
            Err(Error::InvalidInvoiceAsset)
        ));

        let malformed = InvoiceData {
            payment_hash: "unused".to_string(),
            attrs: vec![serde_json::json!({ "udt_script": "0xdeadbeef" })],
        };
        assert!(matches!(
            malformed.udt_type_script(),
            Err(Error::InvalidInvoiceAsset)
        ));

        let non_ascii = InvoiceData {
            payment_hash: "unused".to_string(),
            attrs: vec![serde_json::json!({ "udt_script": "0xeeee\u{e9}" })],
        };
        assert!(matches!(
            non_ascii.udt_type_script(),
            Err(Error::InvalidInvoiceAsset)
        ));
    }

    #[test]
    fn new_invoice_params_omit_preimage_and_hash() {
        // Both absent is what makes FNN mint a standard, auto-settling invoice.
        let json = serde_json::to_value(NewInvoiceParams {
            amount: 100,
            description: None,
            currency: Currency::Fibt,
            expiry: None,
            udt_type_script: None,
        })
        .unwrap();
        let obj = json.as_object().unwrap();
        assert!(!obj.contains_key("payment_preimage"));
        assert!(!obj.contains_key("payment_hash"));
        assert_eq!(obj.get("currency").unwrap(), "Fibt");
    }

    #[test]
    fn invoice_status_uses_bare_pascal_case() {
        assert_eq!(
            serde_json::to_string(&CkbInvoiceStatus::Paid).unwrap(),
            r#""Paid""#
        );
        assert_eq!(
            serde_json::from_str::<CkbInvoiceStatus>(r#""Received""#).unwrap(),
            CkbInvoiceStatus::Received
        );
    }

    #[test]
    fn payment_result_tolerates_the_debug_only_routers_field() {
        // `routers` is #[cfg(debug_assertions)] on the node; a release node omits it entirely.
        let with_routers =
            r#"{"payment_hash":"0x00","status":"Success","fee":"0x2a","routers":[]}"#;
        let r: PaymentResult = serde_json::from_str(with_routers).unwrap();
        assert_eq!(r.status, PaymentStatus::Success);
        assert_eq!(r.fee, 42);
        assert!(r.failed_error.is_none());
    }
}
