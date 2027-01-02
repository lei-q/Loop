"""Transcript terms for the local word cloud and export."""
import re
from collections import Counter

_STOP = frozenset("""
我们 你们 他们 大家 什么 这个 那个 这些 那些 一些 这样 那样 那种 这种 其中
一个 一次 一点 一下 一样 一块 一起 一定 一直 一般 然后 然而 所以 因为 如果
就是 其实 确实 还是 但是 以及 而且 或者 只是 另外 包括 还有 没有 不是 可能
可以 应该 需要 能够 进行 觉得 感觉 知道 看看 看到 认为 好像 好的 那么 嗯嗯
现在 今天 明天 昨天 时候 以后 之前 之后 目前 这里 那里 里面 比较 非常 已经
怎么 怎么样 是不是 有没有 不会 不用 不能 这样子 对对 对对对 对吧 我说 比如
的话 对于 方面 关于 问题 东西 情况 事情 大概 那边 这边 来说 自己 是否 相关
先看 先点 先补 先说 大家好 差不多 没什么 之类 之后 之前 主要 具体 这么 那么
上周 这周 下周 今年 今年 明年 曾经 反正 比较满意 放在 不要 暂时 开始 不改
有些 哪些 之前 之后 第一 第二 第三 但是 那样 对对对对 明白 也是 本身
the and for from this with that those there these not you your was our are but of a an
in on is have has will had at as it he she be was were so to or by we ok yeah just um
""".split())
_TOKEN = re.compile(r"[\u3400-\u9fff]{2,}|[a-zA-Z][a-zA-Z0-9_-]+")
_NUMERAL = re.compile(r"(?:百分之)?[一二三四五六七八九十百万零两]+[个次位点天年分钟周月人套级]?")


def word_counts(sentences, limit=48):
    # Delay loading the tokenizer until a cloud is actually requested.
    import jieba

    counts, labels, positions = Counter(), {}, {}
    for s in sentences:
        for token in jieba.cut(s.get("text") or ""):
            word = token.strip("-_")
            key = word.casefold()
            if (key in _STOP or len(key) > 30 or not _TOKEN.fullmatch(word)
                    or _NUMERAL.fullmatch(key)):
                continue
            counts[key] += 1
            labels.setdefault(key, word)
            starts = positions.setdefault(key, [])
            at = s.get("start", 0)
            if not starts or starts[-1] != at:
                starts.append(at)
    return [{"word": labels[k], "count": n, "starts": positions[k]}
            for k, n in counts.most_common(limit)]
