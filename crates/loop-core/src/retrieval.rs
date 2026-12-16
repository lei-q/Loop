//! 取用记忆时的相关度：一句话（要办的事、评论、搜索词）和一批记忆，谁和它有关、有关到什么程度。
//!
//! 候选先由 SQL 按范围、对象、状态筛出来（几十到几百条），再在这里排序，所以不走 FTS 索引：
//! 3 字切词的索引匹配不了「奶茶」这样的 2 字词，整句查询还要求连续出现。
//!
//! - **相关度**：把字母数字按相邻两个字切成字对（不切词，中文也能用；标点和空格断开，不跨过去），
//!   对查询里出现的每个字对做 BM25（词频饱和、长度归一，罕见的字对权重高）。结果除以最高分，落在 0..=1，
//!   一个字对也没对上是 0。
//! - **同义问法**：记忆带的 `meta.aliases`（写入时让模型顺手写的、「别人会怎么问到它」）和话题 `meta.topic` 一起算进去，
//!   所以原文里没有的说法（「奶茶」对「喜茶」）也找得到。
//! - **先验**：来源是用户亲口说的、最近改过、办事时有效果，加一点分。它是乘在相关度上的权重，不是门槛：
//!   不相关的不会因为它排上来，同样相关的先看它。

use crate::memory::Mem;
use std::collections::{HashMap, HashSet};

const K1: f64 = 1.2;
const B: f64 = 0.75;
const DAY_MS: f64 = 86_400_000.0;

type Pair = (char, char);

/// 一条记忆被找到所凭的文字，一段一段给出（字对不跨段）。
pub trait Doc {
    fn fields(&self, f: &mut dyn FnMut(&str));
}

impl Doc for String {
    fn fields(&self, f: &mut dyn FnMut(&str)) {
        f(self);
    }
}

impl Doc for Mem {
    fn fields(&self, f: &mut dyn FnMut(&str)) {
        f(&self.text);
        if let Some(t) = self.meta["topic"].as_str() {
            f(t);
        }
        for a in aliases(self) {
            f(a);
        }
    }
}

/// The questions a memory was written to answer (`meta.aliases`).
pub fn aliases(m: &Mem) -> impl Iterator<Item = &str> {
    m.meta["aliases"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|a| a.as_str())
}

/// Neighbouring pairs of letters / digits / characters, lower case; anything else (space, punctuation) breaks the run.
fn pairs(text: &str, mut f: impl FnMut(Pair)) {
    let mut prev: Option<char> = None;
    for ch in text.chars() {
        if !ch.is_alphanumeric() {
            prev = None;
            continue;
        }
        for c in ch.to_lowercase() {
            if let Some(p) = prev {
                f((p, c));
            }
            prev = Some(c);
        }
    }
}

/// Whether the query has anything to match by: at least two letters or characters next to each other.
pub fn has_terms(query: &str) -> bool {
    let mut any = false;
    pairs(query, |_| any = true);
    any
}

/// How much each doc has to do with the query: 0 (nothing in common) to 1 (the best of these docs).
pub fn relevance<D: Doc>(query: &str, docs: &[D]) -> Vec<f64> {
    let mut terms: HashMap<Pair, usize> = HashMap::new();
    pairs(query, |p| {
        let next = terms.len();
        terms.entry(p).or_insert(next);
    });
    let (t, n) = (terms.len(), docs.len());
    if t == 0 || n == 0 {
        return vec![0.0; n];
    }
    // tf[i * t + j]: how often term j is in doc i; len[i]: how many pairs doc i has.
    let mut tf = vec![0u32; n * t];
    let mut len = vec![0u32; n];
    for (i, d) in docs.iter().enumerate() {
        d.fields(&mut |text| {
            pairs(text, |p| {
                len[i] += 1;
                if let Some(&j) = terms.get(&p) {
                    tf[i * t + j] += 1;
                }
            })
        });
    }
    let avg = (len.iter().map(|l| *l as f64).sum::<f64>() / n as f64).max(1.0);
    let mut score = vec![0.0f64; n];
    for j in 0..t {
        let df = (0..n).filter(|i| tf[i * t + j] > 0).count() as f64;
        if df == 0.0 {
            continue;
        }
        let idf = (1.0 + (n as f64 - df + 0.5) / (df + 0.5)).ln();
        for i in 0..n {
            let f = tf[i * t + j] as f64;
            if f > 0.0 {
                score[i] += idf * f * (K1 + 1.0) / (f + K1 * (1.0 - B + B * len[i] as f64 / avg));
            }
        }
    }
    let best = score.iter().cloned().fold(0.0, f64::max);
    if best > 0.0 {
        for s in &mut score {
            *s /= best;
        }
    }
    score
}

/// How alike two sentences are: the share of their character pairs they have in common (Dice), 0 to 1. For telling that a
/// goal is the same kind of thing as an earlier one, which a relevance within one set of docs cannot say.
pub fn similarity(a: &str, b: &str) -> f64 {
    let collect = |t: &str| {
        let mut set: HashSet<Pair> = HashSet::new();
        pairs(t, |p| {
            set.insert(p);
        });
        set
    };
    let (pa, pb) = (collect(a), collect(b));
    if pa.is_empty() || pb.is_empty() {
        return 0.0;
    }
    2.0 * pa.intersection(&pb).count() as f64 / (pa.len() + pb.len()) as f64
}

/// What counts for a memory besides how well it fits: the user said it themselves, it changed lately, it worked when used.
fn prior(m: &Mem, now: i64) -> f64 {
    let age_days = (now - m.updated_at).max(0) as f64 / DAY_MS;
    let results = (m.meta["ok"].as_i64().unwrap_or(0) - m.meta["fail"].as_i64().unwrap_or(0))
        .clamp(-3, 3) as f64;
    (if m.source == "you" { 0.3 } else { 0.0 }) + 0.2 * (-age_days / 90.0).exp() + 0.05 * results
}

/// The memories best first as `(index, relevance)`: by relevance weighted with the prior; what fits equally well (or not
/// at all) by the prior alone, then in the order given.
pub fn rank(query: &str, mems: &[Mem], now: i64) -> Vec<(usize, f64)> {
    let rel = relevance(query, mems);
    let prior: Vec<f64> = mems.iter().map(|m| prior(m, now)).collect();
    let score = |i: usize| rel[i] * (1.0 + prior[i]);
    let mut order: Vec<usize> = (0..mems.len()).collect();
    order.sort_by(|&a, &b| {
        score(b)
            .total_cmp(&score(a))
            .then(prior[b].total_cmp(&prior[a]))
    });
    order.into_iter().map(|i| (i, rel[i])).collect()
}

#[cfg(test)]
mod tests;
