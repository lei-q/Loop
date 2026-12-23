import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const css = readFileSync(new URL("../src/loop/reply-colors.css", import.meta.url), "utf8");

function luminance(hex) {
  const [r, g, b] = hex.match(/../g).map(pair => {
    const x = parseInt(pair, 16) / 255;
    return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

for (const theme of ["dark", "light"]) {
  test(`Chat colours meet UI_SPEC §17 in ${theme} mode`, () => {
    const block = css.split(`[data-widget-theme="${theme}"]`)[1].split("}")[0];
    const colors = Object.fromEntries([...block.matchAll(/--reply-([\w-]+):\s*#([\da-f]{6});/gi)]
      .map(([, name, hex]) => [name, luminance(hex)]));
    const check = (fg, bg, minimum) => {
      const a = colors[fg], b = colors[bg];
      const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
      assert.ok(ratio >= minimum, `${fg} on ${bg}: ${ratio.toFixed(2)} < ${minimum}`);
    };
    for (const bg of ["card", "inset", "field"]) {
      assert.ok(colors[bg] < 1, `${bg} must not be pure white`);
      for (const fg of ["text", "muted", "link", "success", "warning", "danger"]) check(fg, bg, 4.5);
      for (const fg of ["control-line", "focus"]) check(fg, bg, 3);
    }
    assert.notEqual(colors.card, colors.inset);
    assert.ok(theme === "dark" ? colors.field < colors.card : colors.field > colors.card);
  });
}
