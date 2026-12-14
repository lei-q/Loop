import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { PageKind } from "../shared/page-kind.ts";

/**
 * 页面候选（P1-10）：模型认出来的陌生页面先记在这里，不当成知识。
 * 等这条页面真的在通过验收的运行里被走过，再由抽象入库按正常流程收进页面图。
 */
export interface PageCandidate {
  app: string;
  fingerprint: string;
  activity: string;
  name: string;
  kind: PageKind;
  at: string;
}

export class PageCandidates {
  private readonly byKey = new Map<string, PageCandidate>();

  static open(file: string): PageCandidates {
    const c = new PageCandidates();
    if (!existsSync(file)) return c;
    for (const p of JSON.parse(readFileSync(file, "utf8")) as PageCandidate[]) c.byKey.set(`${p.app}\u0000${p.fingerprint}`, p);
    return c;
  }

  has(app: string, fingerprint: string): boolean {
    return this.byKey.has(`${app}\u0000${fingerprint}`);
  }

  /** 新候选返回 true；同一个指纹已经认过返回 false（不重复认）。 */
  add(c: PageCandidate): boolean {
    const key = `${c.app}\u0000${c.fingerprint}`;
    if (this.byKey.has(key)) return false;
    this.byKey.set(key, c);
    return true;
  }

  list(): PageCandidate[] {
    return [...this.byKey.values()];
  }

  save(file: string): void {
    mkdirSync(dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.list(), null, 2));
    renameSync(tmp, file);
  }
}
