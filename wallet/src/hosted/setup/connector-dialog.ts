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
  const update = () => {
    if (back) back.style.visibility = back.classList.contains("active") ? "visible" : "hidden";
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
    const buttons = [...options, retry?.shadowRoot?.querySelector("button"), back, close]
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
    window.removeEventListener("keydown", keyboard);
  };
}
