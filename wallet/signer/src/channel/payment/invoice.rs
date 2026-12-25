use super::*;
use crate::asset_script;
use fiber_json_types::{GetInvoiceResult, GetPaymentCommandResult, InvoiceResult, PaymentStatus};
use fiber_types::{CkbInvoice, Currency, HashAlgorithm};

// The stock mint's custom unit is one hundredth of an eight-decimal RUSD.
const CENT: u128 = 1_000_000;
const DAY: u64 = 86_400_000;
const INVOICE_SECONDS: u64 = 900;
const ADD_AUTHORIZATION_MS: u64 = 30 * 60_000;
const CASH_OUT_AUTHORIZATION_MS: u64 = INVOICE_SECONDS * 1000;
const FEE_RATE: u128 = 5; // per thousand, also capped by the exact reviewed debit

#[derive(Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub(crate) struct Quote {
    pub id: String,
    pub invoice: String,
    pub amount: u64,
    pub mint: String,
    pub unit: String,
    pub expires: u64,
}

impl Quote {
    pub(super) fn check(&self, amount: u64, now: u64) -> Result<()> {
        if self.id.is_empty()
            || self.id.len() > 256
            || self.mint != "https://mint.fibernuts.xyz"
            || self.unit != "rusd"
            || self.amount != amount
            || self.expires <= now
            || self.expires > MAX_REVISION
        {
            return Err(INVALID);
        }
        Ok(())
    }
}

fn verify(
    encoded: &str,
    amount: u128,
    payee: Pubkey,
    hint: Option<Pubkey>,
) -> Result<(CkbInvoice, u64)> {
    // Bound the signed bech32 data before entering the pinned decoder.
    if !encoded.starts_with("fibt")
        || encoded.len() > 8192
        || encoded
            .rsplit_once('1')
            .is_none_or(|(_, data)| data.len() <= 111)
    {
        return Err(INVALID);
    }
    let invoice = encoded.parse::<CkbInvoice>().map_err(|_| INVALID)?;
    let attrs = &invoice.data.attrs;
    if invoice.currency != Currency::Fibt
        || invoice.amount != Some(amount)
        || invoice.allow_mpp()
        || invoice.payment_secret().is_some()
        || invoice.to_string() != encoded
        || attrs.iter().enumerate().any(|(n, a)| {
            attrs[..n]
                .iter()
                .any(|b| std::mem::discriminant(a) == std::mem::discriminant(b))
        })
        || invoice.payee_pub_key().copied().map(Pubkey::from) != Some(payee)
        || invoice.recover_payee_pub_key().map(Pubkey::from).ok() != Some(payee)
        || invoice.trampoline_route_hint().copied().map(Pubkey::from) != hint
        || invoice
            .udt_type_script()
            .map(|s| json!(ckb_jsonrpc_types::Script::from(s.clone())))
            != Some(asset_script())
        || !(9_600_000..=DAY * 14).contains(&invoice.final_tlc_minimum_expiry_delta_or_default())
    {
        return Err(INVALID);
    }
    let expiry = invoice.expiry_time().ok_or(INVALID)?;
    let deadline = invoice
        .data
        .timestamp
        .checked_add(expiry.as_millis())
        .and_then(|time| u64::try_from(time).ok())
        .filter(|time| *time <= MAX_REVISION)
        .ok_or(INVALID)?;
    if expiry.is_zero() {
        return Err(INVALID);
    }
    Ok((invoice, deadline))
}

impl Transfer {
    pub(super) fn draft(
        state: &State,
        amount: u64,
        mint_key: Pubkey,
        quote: Option<Quote>,
        now: u64,
    ) -> Result<Self> {
        let tenant = state.invoice.ok_or(CONFLICT)?;
        if mint_key == tenant || mint_key == state.provider || amount == 0 || amount > MAX_REVISION
        {
            return Err(INVALID);
        }
        let units = u128::from(amount) * CENT;
        let mut secret = None;
        let inbound = quote.is_none();
        let (payment_hash, hash_algorithm, expires_at_ms) = if let Some(q) = &quote {
            q.check(amount, now)?;
            let (invoice, end) = verify(&q.invoice, units, mint_key, None)?;
            if invoice.data.timestamp > u128::from(now) + 30_000 || end <= now {
                return Err(INVALID);
            }
            (
                *invoice.payment_hash(),
                invoice.hash_algorithm().copied().unwrap_or_default(),
                end.min(q.expires),
            )
        } else {
            let mut bytes = [0; 32];
            getrandom::fill(&mut bytes).map_err(|_| CONFLICT)?;
            secret = Some(bytes);
            let hash = HashAlgorithm::CkbHash.hash(bytes).into();
            (
                hash,
                HashAlgorithm::CkbHash,
                now.checked_add(INVOICE_SECONDS * 1000).ok_or(INVALID)?,
            )
        };
        // An authorization can shorten the issuer's deadline, never extend it.
        let limit = if inbound {
            CASH_OUT_AUTHORIZATION_MS
        } else {
            ADD_AUTHORIZATION_MS
        };
        let expires_at_ms = expires_at_ms.min(now.checked_add(limit).ok_or(INVALID)?);
        let terms = PaymentAuthorization {
            payment_hash,
            hash_algorithm,
            inbound,
            amount: units,
            expires_at_ms,
            min_tlc_expiry_delta_ms: if inbound { DAY / 2 } else { 7_200_000 },
            max_tlc_expiry_ms: expires_at_ms.checked_add(14 * DAY).ok_or(INVALID)?,
        };
        Ok(Self {
            id: id::<16>()?,
            mint_key,
            amount,
            quote,
            terms,
            secret,
            invoice: None,
            prepared: None,
            melt: None,
            accepted: None,
            refunds: Vec::new(),
            status: Status::Preparing,
            released: false,
            balanced: false,
            finished: false,
            signatures: Vec::new(),
            envelope: None,
        })
    }

    pub(super) fn invoice_request(&self) -> Value {
        json!({"amount":format!("0x{:x}", self.terms.amount),"currency":"Fibt",
            "payment_hash":self.terms.payment_hash,"expiry":format!("0x{INVOICE_SECONDS:x}"),
            "final_expiry_delta":format!("0x{DAY:x}"), "allow_mpp":false,
            "udt_type_script":asset_script(),"hash_algorithm":"ckb_hash"})
    }

    pub(super) fn send_request(&self, provider: Pubkey, probe: bool) -> Result<Value> {
        let amount = u128::from(self.amount) * CENT;
        let fee = if probe {
            amount * FEE_RATE / 1000
        } else {
            self.terms.amount.checked_sub(amount).ok_or(CONFLICT)?
        };
        let rate = (fee * 1000).div_ceil(amount);
        // A hosted tenant sees only its private edge. RC2 needs the approved
        // public node as its trampoline for a mint invoice without a route hint.
        Ok(json!({
            "invoice": self.quote.as_ref().ok_or(CONFLICT)?.invoice, "payment_hash": self.terms.payment_hash,
            "amount":format!("0x{amount:x}"),"udt_type_script":asset_script(),"target_pubkey":self.mint_key,
            "trampoline_hops":[provider],
            "max_parts":"0x1","max_fee_amount":format!("0x{fee:x}"),"max_fee_rate":format!("0x{rate:x}"),
            "tlc_expiry_limit":format!("0x{:x}", 14*DAY), "dry_run":probe, "keysend":false, "allow_self_payment":false
        }))
    }

    pub(super) fn fee(&self) -> u128 {
        self.terms.amount - u128::from(self.amount) * CENT
    }

    pub(super) fn receive(
        &mut self,
        state: &State,
        raw: &str,
        created: bool,
        now: u64,
    ) -> Result<Status> {
        use fiber_json_types::CkbInvoiceStatus::*;
        let (address, data, status) = if created {
            let r: InvoiceResult = decode_rpc(raw)?;
            (r.invoice_address, r.invoice, Open)
        } else {
            let r: GetInvoiceResult = decode_rpc(raw)?;
            (r.invoice_address, r.invoice, r.status)
        };
        let (invoice, expires) = verify(
            &address,
            self.terms.amount,
            state.invoice.ok_or(CONFLICT)?,
            Some(state.provider),
        )?;
        if !self.terms.inbound
            || *invoice.payment_hash() != self.terms.payment_hash
            || invoice.hash_algorithm() != Some(&self.terms.hash_algorithm)
            || invoice.final_tlc_minimum_expiry_delta() != Some(&DAY)
            || invoice.expiry_time().map(|t| t.as_secs()) != Some(INVOICE_SECONDS)
            || invoice.data.timestamp > u128::from(now) + 30_000
            || data != invoice.into()
            || self.invoice.as_ref().is_some_and(|s| *s != address)
        {
            return Err(INVALID);
        }
        if self.invoice.is_none() {
            if status != Open || expires < self.terms.expires_at_ms {
                return Err(INVALID);
            }
            self.invoice = Some(address);
        }
        Ok(match status {
            Open => Status::Open,
            Received => Status::Received,
            Paid if self.released => Status::Paid,
            Cancelled | Expired if !self.released => Status::Failed,
            _ => return Err(CONFLICT),
        })
    }

    pub(super) fn result(&self, raw: &str) -> Result<GetPaymentCommandResult> {
        // A release node omits the debug-only route field, even in native test builds.
        #[cfg(debug_assertions)]
        let augmented = {
            let mut v: Value = serde_json::from_str(raw).map_err(|_| INVALID)?;
            if !v.is_object() || v.get("routers").is_some() {
                return Err(INVALID);
            }
            v["routers"] = json!([]);
            v.to_string()
        };
        #[cfg(debug_assertions)]
        let raw = &augmented;
        let r: GetPaymentCommandResult = decode_rpc(raw)?;
        if self.terms.inbound
            || r.payment_hash != self.terms.payment_hash.into()
            || r.custom_records.is_some()
            || r.last_updated_at < r.created_at
            || r.payment_preimage.is_some() != (r.status == PaymentStatus::Success)
            || r.fee > u128::from(self.amount) * CENT * FEE_RATE / 1000
        {
            return Err(INVALID);
        }
        Ok(r)
    }

    pub(super) fn probe(&mut self, raw: &str) -> Result<()> {
        let r = self.result(raw)?;
        if r.status != PaymentStatus::Created || r.failed_error.is_some() {
            return Err(INVALID);
        }
        self.terms.amount = self.terms.amount.checked_add(r.fee).ok_or(INVALID)?;
        Ok(())
    }
}
