import type { PageCandidates } from "../knowledge/page-candidates.ts";
import type { PageGuess } from "../models/page-recognizer.ts";

/**
 * 陌生页面的识别时机（P1-10）：**只在页面图匹配不上时**才问模型。
 * 正常路径（指纹或相似度命中）一次模型调用都不增加——这是这条功能最重要的约束：
 * 页面识别是补漏，不是常态。
 */

export interface UnknownPageDeps {
  /** 页面图查询：命中返回节点，未命中返回 null。 */
  lookup: (app: string, fingerprint: string, sketch: number[] | undefined, activity: string) => { nodeId: string } | null;
  recognizer: { recognize(input: { package: string; activity: string; texts: readonly string[] }): Promise<PageGuess | null> };
  candidates: PageCandidates;
}

export async function guessUnknownPage(
  deps: UnknownPageDeps,
  obs: { app: string; fingerprint: string | null; sketch?: number[]; activity: string; texts: readonly string[]; now: number },
): Promise<PageGuess | null> {
  // 1. 页面图认识它：不调用模型，也不记候选
  if (obs.fingerprint && deps.lookup(obs.app, obs.fingerprint, obs.sketch, obs.activity)) return null;
  // 2. 没有指纹的页面记不住，认了也没用
  if (!obs.fingerprint) return null;
  // 3. 已经认过：不重复问
  if (deps.candidates.has(obs.app, obs.fingerprint)) return null;

  const guess = await deps.recognizer.recognize({ package: obs.app, activity: obs.activity, texts: obs.texts });
  if (!guess) return null;
  deps.candidates.add({
    app: obs.app,
    fingerprint: obs.fingerprint,
    activity: obs.activity,
    name: guess.name,
    kind: guess.kind,
    at: new Date(obs.now).toISOString(),
  });
  return guess;
}
