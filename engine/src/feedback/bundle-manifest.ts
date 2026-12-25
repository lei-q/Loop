import type { NavigationSample } from "./navigation-sample.ts";

/** 签名清单仅引用本包的页面、候选和样本，撤回无需解析外部依赖。 */
export interface BundleManifest {
  appHash: string;
  profiles: { version: string; language: string; layout: string; pages: string[] }[];
  dependencies: { candidateId: string; fixtures: number[]; profile?: number; from?: string; to?: string }[];
}

export function bundleManifest(
  appHash: string,
  candidates: readonly { id: string; navigation?: NavigationSample }[],
  fixtures: readonly unknown[],
): BundleManifest {
  const profiles: BundleManifest["profiles"] = [];
  const dependencies = candidates.map(({ id, navigation }) => {
    const indices = fixtures.flatMap((f, i) => ((f as { candidateId?: string })?.candidateId === id ? [i] : []));
    const base = { candidateId: id, fixtures: indices };
    if (!navigation) return base;
    const { version, language, from, to } = navigation;
    let profile = profiles.find(p => p.version === version && p.language === language && p.layout === from.layout);
    if (!profile) {
      profile = { version, language, layout: from.layout, pages: [] };
      profiles.push(profile);
    }
    for (const page of [from, to]) {
      if (!profile.pages.includes(page.skeleton)) profile.pages.push(page.skeleton);
    }
    return { ...base, profile: profiles.indexOf(profile), from: from.skeleton, to: to.skeleton };
  });
  return { appHash, profiles, dependencies };
}
