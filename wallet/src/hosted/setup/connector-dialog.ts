import type { ccc } from "@ckb-ccc/connector-react";

// CCC 2.2.2 renders the picker in open shadow roots. The header icons have
// click handlers only, and the wallet buttons suppress browser focus rings.
export function enableDialogKeys(modal: ccc.WebComponentConnector) {
  const container = modal.shadowRoot?.querySelector<HTMLElement>(".main");
  if (container) container.style.transition = matchMedia("(prefers-reduced-motion: reduce)").matches ? "none" : "";
  const scene = modal.shadowRoot?.querySelector("ccc-selecting-scene")?.shadowRoot;
  const header = scene?.querySelector("ccc-dialog")?.shadowRoot;
  const close = header?.querySelector<HTMLElement>(".close");
  const back = header?.querySelector<HTMLElement>(".back");
  function label(icon: HTMLElement | null | undefined, name: string) {
    if (!icon) return;
    icon.setAttribute("role", "button");
    icon.setAttribute("aria-label", name);
    icon.tabIndex = 0;
    Object.assign(icon.style, { display: "grid", placeItems: "center", boxSizing: "border-box", width: "40px", height: "40px" });
  }
  label(close, "Close wallet picker");
  label(back, "Back to wallets");
  // Never send a URL containing a wallet callback to a download service.
  const installs = document.createElement("section");
  installs.setAttribute("aria-label", "Install a wallet");
  installs.style.cssText = "margin-top:16px;font:14px/1.5 system-ui";
  installs.textContent = "Install a wallet";
  const list = document.createElement("div");
  list.style.cssText = "display:flex;flex-wrap:wrap;gap:0 16px";
  installs.append(list);
  scene?.querySelector("ccc-dialog")?.append(installs);
  const links = [
    ["MetaMask", "https://metamask.io/download/"],
    ["OKX Wallet", "https://www.okx.com/download"],
    ["UTXO Global Wallet", "https://chromewebstore.google.com/detail/lnamkkidoonpeknminiadpgjiofpdmle"],
    ["UniSat", "https://unisat.io/download"],
  ].map(([name, href]) => {
    const link = document.createElement("a");
    link.textContent = name;
    link.href = href;
    link.target = "_blank";
    link.rel = "noreferrer noopener";
    link.style.cssText = "display:inline-flex;align-items:center;min-height:44px;color:inherit;text-decoration:underline";
    list.append(link);
    return link;
  });
  const update = () => {
    if (back) back.style.visibility = back.classList.contains("active") ? "visible" : "hidden";
    const names = Array.from(scene?.querySelectorAll("ccc-button") ?? [], el => el.textContent ?? "");
    for (const link of links) link.style.display = names.some(name => name.includes(link.textContent!)) ? "none" : "inline-flex";
    installs.hidden = !!back?.classList.contains("active") || links.every(link => link.style.display === "none");
    const retry = scene?.querySelector("ccc-connecting")?.shadowRoot?.querySelector("ccc-button-pill");
    const button = retry?.shadowRoot?.querySelector("button");
    if (button) button.style.minHeight = "40px";
  };
  let frame = 0;
  const observer = new MutationObserver(() => {
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(update);
  });
  if (back) observer.observe(back, { attributes: true, attributeFilter: ["class"] });
  if (scene) observer.observe(scene, { childList: true, subtree: true });
  update();

  const keyboard = (event: KeyboardEvent) => {
    if (event.key === "Escape") return modal.close();
    const active = event.composedPath()[0];
    if ((event.key === " " || event.key === "Enter") && active instanceof HTMLElement && (active === close || active === back)) {
      event.preventDefault();
      active.click();
    }
    if (event.key !== "Tab" || !scene) return;
    const options = Array.from(scene.querySelectorAll("ccc-button"), item => item.shadowRoot?.querySelector("button"));
    const retry = scene.querySelector("ccc-connecting")?.shadowRoot?.querySelector("ccc-button-pill");
    const buttons = [...options, ...links, retry?.shadowRoot?.querySelector("button"), back, close]
      .filter((item): item is HTMLElement => !!item && item.getBoundingClientRect().height > 0 && getComputedStyle(item).visibility === "visible");
    if (!buttons.length) return;
    event.preventDefault();
    const index = buttons.findIndex(item => item === active);
    const next = event.shiftKey ? (index <= 0 ? buttons.length - 1 : index - 1) : (index + 1) % buttons.length;
    const target = buttons[next];
    target.style.outline = "2px solid var(--primary)";
    target.addEventListener("blur", () => target.style.removeProperty("outline"), { once: true });
    target.focus();
  };
  window.addEventListener("keydown", keyboard);
  return () => {
    cancelAnimationFrame(frame);
    observer.disconnect();
    installs.remove();
    window.removeEventListener("keydown", keyboard);
  };
}
