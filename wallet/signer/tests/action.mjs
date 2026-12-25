import { expect } from "@playwright/test";

// Sample painted frames, including the gaps between promises. Only record
// assertions about controls, never page text or any payment data.
export async function watchAction(page, label, next) {
  const watch = await page.evaluateHandle(({ label, next }) => {
    const button = name => [...document.querySelectorAll("main button")].find(b => b.innerText === name);
    const original = button(label);
    const width = original.offsetWidth;
    const errors = new Set();
    let frame, busy = false;
    function sample() {
      if (button(next) || document.querySelector("main h2")?.textContent === next) return;
      const current = button(label);
      if (current !== original) errors.add("button replaced");
      if (document.activeElement !== original) errors.add("focus moved");
      if (current?.offsetWidth !== width) errors.add("width changed");
      if (current?.ariaBusy === "true" && current.querySelector(".button__spinner") &&
          (current.disabled || current.ariaDisabled === "true")) busy = true;
      else errors.add("idle gap");
      frame = requestAnimationFrame(sample);
    }
    original.addEventListener("click", () => { frame = requestAnimationFrame(sample); }, { once: true });
    return () => {
      cancelAnimationFrame(frame);
      return { busy, errors: [...errors] };
    };
  }, { label, next });
  return async () => {
    expect(await watch.evaluate(finish => finish()), label).toEqual({ busy: true, errors: [] });
    await watch.dispose();
  };
}
