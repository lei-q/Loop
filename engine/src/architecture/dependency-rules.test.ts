import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { checkFile, checkTree, extractSpecifiers } from "./dependency-rules.ts";

// 拼接出包名，避免本测试文件自己被全仓库扫描判为违规
const PI = "@earendil" + "-works/pi-ai";
const PI_OLD = "@mariozechner" + "/pi-ai";

describe("提取模块引用", () => {
  test("覆盖静态、类型、re-export、副作用、动态 import 与 require", () => {
    const src = [
      `import { a } from "${PI}";`,
      `import type { B } from '${PI}';`,
      `export { c } from "${PI}";`,
      `import "${PI}";`,
      `const d = await import("${PI}");`,
      `const e = require('${PI}');`,
      `import {`,
      `  f,`,
      `} from "${PI}";`,
    ].join("\n");
    const specs = extractSpecifiers(src);
    assert.equal(specs.length, 7);
    assert.ok(specs.every((s) => s.specifier === PI));
    assert.deepEqual(specs.map((s) => s.line), [1, 2, 3, 4, 5, 6, 9]);
  });

  test("注释和普通字符串里提到包名不算引用", () => {
    const src = `// 参见 ${PI}\nconst note = "${PI}";\n`;
    assert.deepEqual(extractSpecifiers(src), []);
  });
});

describe("kernel-no-pi 规则", () => {
  test("内核中引用 pi 报违规，并给出行号", () => {
    const v = checkFile("knowledge/page-graph.ts", `import x from "fs";\nimport { m } from "${PI}";`);
    assert.equal(v.length, 1);
    assert.equal(v[0]!.rule, "kernel-no-pi");
    assert.equal(v[0]!.line, 2);
  });

  test("改名前的旧作用域同样禁止", () => {
    assert.equal(checkFile("execution/run.ts", `import { m } from "${PI_OLD}";`).length, 1);
  });

  test("模型接入上下文可以引用 pi", () => {
    assert.deepEqual(checkFile("models/pi-adapter.ts", `import { m } from "${PI}";`), []);
  });

  test("其他包与相对路径不受影响", () => {
    const src = `import { x } from "./events.ts";\nimport { y } from "node:fs";\nimport z from "typebox";`;
    assert.deepEqual(checkFile("trajectory/writer.ts", src), []);
  });
});

describe("全仓库检查", () => {
  test("src/ 下没有违反依赖规则的引用", () => {
    const srcDir = join(dirname(fileURLToPath(import.meta.url)), "..");
    const violations = checkTree(srcDir);
    assert.deepEqual(
      violations,
      [],
      violations.map((v) => `${v.file}:${v.line} 引用了 ${v.specifier}（${v.reason}）`).join("\n"),
    );
  });
});

describe("上下文方向规则", () => {
  // 拼接出模块路径，避免本测试文件自己被全仓库扫描判为违规
  const up = (ctx: string, file: string) => ".." + "/" + ctx + "/" + file;
  const rules = (file: string, src: string) => checkFile(file, src).map((v) => v.rule);

  test("安全治理不能直接使用知识上下文；任务执行可以", () => {
    assert.deepEqual(rules("governance/guard.ts", `import { KnowledgeStore } from "${up("knowledge", "store.ts")}";`), ["knowledge-readers"]);
    assert.deepEqual(rules("execution/loop.ts", `import type { KnowledgeStore } from "${up("knowledge", "store.ts")}";`), []);
  });

  test("知识不能依赖下游；共享内核不能依赖任何上下文", () => {
    assert.deepEqual(rules("knowledge/store.ts", `import { runTask } from "${up("execution", "loop.ts")}";`), ["knowledge-is-upstream"]);
    assert.deepEqual(rules("knowledge/store.ts", `import type { PageKind } from "${up("shared", "page-kind.ts")}";`), []);
    assert.ok(rules("shared/confidence.ts", `import x from "${up("knowledge", "page-graph.ts")}";`).includes("shared-kernel-standalone"));
  });
});
