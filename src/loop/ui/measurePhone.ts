import type { PhoneFit } from "../desktop/layout";

// Measure only fixed UI. Reading the current picture height here would make
// a shortened window unable to grow again on rotation or takeover.
export function observePhone(panel: HTMLElement, update: (fit: PhoneFit) => void) {
  const header = panel.querySelector<HTMLElement>(".hd")!;
  const picture = panel.querySelector<HTMLElement>(".phone-fit")!;
  const footer = panel.querySelector<HTMLElement>(".ft")!;
  const measure = () => {
    if (!panel.clientWidth) return; // folded into an edge handle
    const box = getComputedStyle(panel);
    const hd = getComputedStyle(header);
    const ft = getComputedStyle(footer);
    const screen = getComputedStyle(picture);
    const [width, height = 1] = screen.aspectRatio.split("/").map(Number);
    const aspect = width / height;
    if (!(aspect > 0 && Number.isFinite(aspect))) return;
    update({
      aspect,
      insetX: parseFloat(box.paddingLeft) + parseFloat(box.paddingRight)
        + parseFloat(screen.paddingLeft) + parseFloat(screen.paddingRight),
      insetY: parseFloat(box.paddingTop) + parseFloat(box.paddingBottom)
        + parseFloat(hd.height) + parseFloat(hd.marginBottom)
        + parseFloat(ft.height) + parseFloat(ft.marginTop)
        + parseFloat(screen.paddingTop) + parseFloat(screen.paddingBottom),
    });
  };
  const resize = new ResizeObserver(measure);
  for (const el of [panel, header, footer]) resize.observe(el);
  // Both cloud and local streams publish their ratio here via applyShape.
  const shape = new MutationObserver(measure);
  shape.observe(picture, { attributes: true, attributeFilter: ["style"] });
  measure();
  return () => {
    resize.disconnect();
    shape.disconnect();
  };
}
