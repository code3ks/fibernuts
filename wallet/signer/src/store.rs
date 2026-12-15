use async_trait::async_trait;
use fiber_lsp_sdk::SignerStore;
use serde::{Deserialize, Serialize};
use std::{
    collections::BTreeMap,
    sync::{Arc, Mutex},
};
use zeroize::Zeroize;

// SDK mutations belong to a single browser transaction. The outer vault compares the
// encrypted record and revision before committing the session and the entire write set.
#[derive(Default, Serialize, Deserialize)]
pub(crate) struct Records(BTreeMap<String, String>);

impl Drop for Records {
    fn drop(&mut self) {
        for v in self.0.values_mut() {
            v.zeroize();
        }
    }
}

#[derive(Clone, Default)]
pub(crate) struct Transaction(Arc<Mutex<Records>>);

impl Transaction {
    pub fn start(records: Records) -> Self {
        Self(Arc::new(Mutex::new(records)))
    }

    pub fn finish(self) -> Result<Records, &'static str> {
        Arc::try_unwrap(self.0)
            .map_err(|_| "busy")?
            .into_inner()
            .map_err(|_| "storage")
    }
}

#[cfg_attr(target_arch = "wasm32", async_trait(?Send))]
#[cfg_attr(not(target_arch = "wasm32"), async_trait)]
impl SignerStore for Transaction {
    type Error = &'static str;

    async fn get(&self, key: &[u8]) -> Result<Option<Vec<u8>>, Self::Error> {
        self.0
            .lock()
            .map_err(|_| "storage")?
            .0
            .get(&hex::encode(key))
            .map(hex::decode)
            .transpose()
            .map_err(|_| "storage")
    }

    async fn insert_if_absent(&self, key: &[u8], value: &[u8]) -> Result<bool, Self::Error> {
        self.compare_and_swap(key, None, value).await
    }

    async fn compare_and_swap(
        &self,
        key: &[u8],
        expected: Option<&[u8]>,
        replacement: &[u8],
    ) -> Result<bool, Self::Error> {
        let mut records = self.0.lock().map_err(|_| "storage")?;
        let name = hex::encode(key);
        if records.0.get(&name) != expected.map(hex::encode).as_ref() {
            return Ok(false);
        }
        records.0.insert(name, hex::encode(replacement));
        Ok(true)
    }

    async fn put(&self, key: &[u8], value: &[u8]) -> Result<(), Self::Error> {
        self.0
            .lock()
            .map_err(|_| "storage")?
            .0
            .insert(hex::encode(key), hex::encode(value));
        Ok(())
    }

    async fn delete(&self, key: &[u8]) -> Result<(), Self::Error> {
        self.0
            .lock()
            .map_err(|_| "storage")?
            .0
            .remove(&hex::encode(key));
        Ok(())
    }
}
