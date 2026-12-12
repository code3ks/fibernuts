//! Backend configuration.

use std::fmt;
use std::time::Duration;

use cdk_common::CurrencyUnit;

use crate::wire::{Currency, Script};

/// The RUSD UDT type script in Fiber's testnet whitelist.
pub fn rusd_testnet_script() -> Script {
    Script {
        code_hash: "0x1142755a044bf2ee358cba9f2da187ce928c91cd4dc8692ded0337efa677d21a".into(),
        hash_type: "type".into(),
        args: "0x878fcc6f1f08d48e87bb1c3b3d5083f23f8a39c5d5c764f253b55b998526439b".into(),
    }
}

/// Sapa USD on Pudge. The xUDT flags are part of the 36-byte arguments.
pub fn susd_testnet_script() -> Script {
    Script {
        code_hash: "0x25c29dc317811a6f6f3985a7a9ebc4838bd388d19d0feeecf0bcd60f6c0975bb".into(),
        hash_type: "type".into(),
        args: "0x6ff0537e5c2510e58ecf8c82766d42e8ff281c993a90189b85178ba6ee19cdc000000000".into(),
    }
}

/// How the backend talks to its Fiber node and prices what it settles.
#[derive(Clone)]
pub struct FiberConfig {
    /// Canonical public URL of the Cashu mint this processor serves. Journal records are bound to
    /// this URL so a database cannot be reused silently for another issuer.
    pub mint_url: String,

    /// The unit the mint issues. It must resolve to the same normalized CDK currency unit as
    /// `[payment_backend].unit` and the gRPC processor's `supported_units` allowlist.
    pub unit: CurrencyUnit,

    /// The network of the invoices this node issues. FNN rejects a mismatch with its own chain.
    pub currency: Currency,

    /// The UDT to denominate invoices in. `None` settles in native CKB.
    pub udt_type_script: Option<Script>,

    /// Base units per ecash unit. RUSD and SUSD both use `1_000_000` at cent granularity.
    pub unit_scale: u64,

    /// How long a mint invoice stays payable.
    pub invoice_expiry: Duration,

    /// Percentage cushion added to the node's routed fee when quoting a melt.
    pub fee_percent: u8,

    /// Smallest fee reserve, in ecash units, charged on any melt.
    pub min_fee_reserve: u64,

    /// How often to poll the node for invoice settlement and payment progress.
    pub poll_interval: Duration,

    /// Maximum time allowed to establish an HTTP connection to the Fiber node.
    pub rpc_connect_timeout: Duration,

    /// Maximum time allowed for one complete Fiber JSON-RPC request and response.
    pub rpc_request_timeout: Duration,

    /// Longest delay between read-only reconciliation attempts after repeated errors.
    pub reconciliation_max_backoff: Duration,

    /// Maximum number of settlement records reconciled concurrently.
    pub reconciliation_concurrency: usize,

    /// How long background invoice reconciliation continues after the invoice deadline. A record
    /// remains durable after this grace period and can still be reconciled by an explicit status
    /// check.
    pub incoming_watch_grace: Duration,

    /// How long `make_payment` waits for a terminal payment status before reporting `Pending`.
    pub payment_timeout: Duration,
}

impl fmt::Debug for FiberConfig {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("FiberConfig")
            .field("mint_url", &"[REDACTED]")
            .field("unit", &self.unit)
            .field("currency", &self.currency)
            .field("udt_type_script", &self.udt_type_script)
            .field("unit_scale", &self.unit_scale)
            .field("invoice_expiry", &self.invoice_expiry)
            .field("fee_percent", &self.fee_percent)
            .field("min_fee_reserve", &self.min_fee_reserve)
            .field("poll_interval", &self.poll_interval)
            .field("rpc_connect_timeout", &self.rpc_connect_timeout)
            .field("rpc_request_timeout", &self.rpc_request_timeout)
            .field(
                "reconciliation_max_backoff",
                &self.reconciliation_max_backoff,
            )
            .field(
                "reconciliation_concurrency",
                &self.reconciliation_concurrency,
            )
            .field("incoming_watch_grace", &self.incoming_watch_grace)
            .field("payment_timeout", &self.payment_timeout)
            .finish()
    }
}

impl FiberConfig {
    /// A separate Sapa USD mint on Pudge testnet, with one ecash unit per SUSD cent.
    pub fn susd_testnet() -> Self {
        Self {
            mint_url: "http://127.0.0.1:8086".into(),
            unit: CurrencyUnit::custom("susd"),
            udt_type_script: Some(susd_testnet_script()),
            ..Self::rusd_testnet()
        }
    }

    /// The defaults fibernuts ships: RUSD on testnet, one ecash unit per RUSD cent.
    pub fn rusd_testnet() -> Self {
        Self {
            mint_url: "http://127.0.0.1:8085".into(),
            unit: CurrencyUnit::custom("rusd"),
            currency: Currency::Fibt,
            udt_type_script: Some(rusd_testnet_script()),
            unit_scale: 1_000_000,
            invoice_expiry: Duration::from_secs(3600),
            fee_percent: 1,
            min_fee_reserve: 1,
            poll_interval: Duration::from_secs(3),
            rpc_connect_timeout: Duration::from_secs(3),
            rpc_request_timeout: Duration::from_secs(10),
            reconciliation_max_backoff: Duration::from_secs(60),
            reconciliation_concurrency: 8,
            incoming_watch_grace: Duration::from_secs(86_400),
            payment_timeout: Duration::from_secs(60),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_default_unit_renders_as_the_string_mintd_must_be_configured_with() {
        assert_eq!(FiberConfig::rusd_testnet().unit.to_string(), "rusd");
    }

    #[test]
    fn configuration_debug_redacts_the_mint_identity() {
        let mut config = FiberConfig::rusd_testnet();
        config.mint_url = "https://operator:synthetic-secret@mint.example".to_string();

        let debug = format!("{config:?}");
        assert!(!debug.contains("operator"));
        assert!(!debug.contains("synthetic-secret"));
        assert!(debug.contains("[REDACTED]"));
    }

    #[test]
    fn the_rusd_script_matches_the_nodes_whitelist() {
        // Verbatim from the testnet node's `udt_cfg_infos` (chain_hash 0x10639e08…). A truncated
        // `args` would build invoices the network does not recognise as RUSD, so it must be the
        // full 32-byte owner-lock hash — 66 chars including the `0x`.
        let s = rusd_testnet_script();
        assert_eq!(s.hash_type, "type");
        assert_eq!(s.code_hash.len(), 66, "code_hash must be a 32-byte hash");
        assert_eq!(
            s.args.len(),
            66,
            "args must be the full 32-byte owner-lock hash"
        );
        assert_eq!(
            s.args,
            "0x878fcc6f1f08d48e87bb1c3b3d5083f23f8a39c5d5c764f253b55b998526439b"
        );
    }
}
