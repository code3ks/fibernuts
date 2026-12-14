//! Generate the web bindings from the same lockfile as the signer.
fn main() -> Result<(), Box<dyn std::error::Error>> {
    wasm_bindgen_cli_support::Bindgen::new()
        .input_path("target/wasm32-unknown-unknown/release/fibernuts_signer.wasm")
        .web(true)?
        .typescript(true)
        .omit_default_module_path(false)
        .remove_name_section(true)
        .remove_producers_section(true)
        .generate("target/browser")?;
    Ok(())
}
