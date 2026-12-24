// Build an offline, developer-only page. No server, model, account or device required.
import { resolve } from "node:path";

const bundle = await Bun.build({
  entrypoints: [resolve(import.meta.dir, "../operations/xhs-data.ts")],
  target: "browser",
  format: "esm",
  minify: { whitespace: true },
});
if (!bundle.success) throw new AggregateError(bundle.logs, "预览构建失败");
const template = await Bun.file(resolve(import.meta.dir, "xhs-preview.html")).text();
const code = await bundle.outputs[0].text();
const output = resolve(import.meta.dir, "../../output/xhs-preview.html");
await Bun.write(output, template.replace("/* bundled advice */", () => code.replaceAll("</script", "<\\/script")));
console.log(output);
