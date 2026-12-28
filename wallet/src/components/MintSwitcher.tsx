import { Check } from "lucide-react";

import type { MintChoice } from "../lib/mint-profiles";
import { Notice } from "./Primitives";

export function MintSwitcher({ choices, error, mintUrl, busy, checking, onSelect }: {
  choices: MintChoice[];
  error?: string;
  mintUrl: string;
  busy: boolean;
  checking: boolean;
  onSelect: (url: string) => void;
}) {
  if (error) return <Notice tone="recoverable">{error}</Notice>;
  if (!choices.length) return null;
  const current = choices.find((choice) => choice.mintUrl === mintUrl);
  return (
    <div className="mint-switcher">
      <div className="mint-switcher__choices" role="group" aria-label="Choose a mint">
        {choices.map((choice) => {
          const selected = choice === current;
          const label = choice.unit === "susd" ? "SUSD · Testnet" : "RUSD";
          return (
            <button
              key={choice.mintUrl}
              type="button"
              aria-label={`${label} ${choice.mintUrl}`}
              aria-pressed={selected}
              disabled={busy && !checking}
              aria-disabled={checking || undefined}
              title={checking ? "Checking a saved transfer. Wait before switching mints." : undefined}
              onClick={() => { if (!busy && !selected) onSelect(choice.mintUrl); }}
            >
              <strong>
                {label}
                {selected && <Check size={16} aria-hidden="true" />}
              </strong>
              <span>{choice.mintUrl.replace(/^https?:\/\//, "")}</span>
            </button>
          );
        })}
      </div>
      <p className="field__hint" role="status">
        {busy && !checking ? "Finish the current operation before switching mints."
          : current?.unit === "susd" ? "Sapa USD is experimental testnet cash with no mainnet value."
          : "Each mint has its own balance. Switching keeps your cash where it is."}
      </p>
    </div>
  );
}
