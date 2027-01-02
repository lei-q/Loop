"""Ground meeting findings and individual observations in actual utterances."""
import re
from collections import defaultdict


def _array(fields, description):
    props = {field: {"type": "string"} for field in fields}
    props["evidence"] = {
        "type": "array", "description": "1 到 3 条证据，name 照抄发言人名，text 逐字摘录原语言的一句中的连续片段，start 是该段 t 秒数",
        "items": {"type": "object", "properties": {
            "name": {"type": "string"}, "text": {"type": "string"}, "start": {"type": "integer"}},
            "required": ["name", "text", "start"], "additionalProperties": False}}
    return {"type": "array", "description": description, "items": {
        "type": "object", "properties": props, "required": list(props), "additionalProperties": False}}


FIELDS = {
    "findings": _array(("title", "insight", "impact", "verify"), "对下一步判断有价值的发现，0 至 5 条"),
    "speaker_insights": _array(("name", "stance", "style", "follow_up"), "每位发言人的本场观察，name 必须与文字稿一致"),
}
SCHEMA = {"type": "object", "properties": FIELDS, "required": list(FIELDS), "additionalProperties": False}
PROMPT = """
另请用中文提炼以下两类内容，证据只取自本场文字稿，不用外部信息：
- findings：优先寻找出乎意料的事实、矛盾、隐含前提、潜在机会、需要追问的信号。不是决定或待办的复述。
  title 是简短发现；insight 说明观察到什么，严格区分事实与假设；impact 具体影响哪个判断；
  verify 给出一个能证实或推翻猜测的具体办法。没有足够依据就返回空数组，不为凑数编造。
- speaker_insights：逐一覆盖有实质发言的人，包括未命名的说话人。用同事之间说话的方式，每栏只写一个重点，不写标签或评价。
  stance 直接写此人想做什么、担心什么或改变了什么看法，保留关键条件和否定词。
  style 用具体的发言过程说明此人怎么表达或回应，例如“先问样本有多少，再建议多试一周”，不要写“数据驱动、注重逻辑”等抽象判断。
  follow_up 写一句下次见面时可以直接问此人的话，针对本场尚未解决的具体问题，不要写“建议进一步沟通”。
  只引用本人原话，不能将提问当作赞同；不推断性格、动机、身份、健康、能力或可信度，不评分，不做心理诊断。
  只有寒暄或附和就跳过。每项只写一两句。引用的 text 需原样连续复制至少六个字，不截取跨句拼接的片段，不引用译文。
"""


def _clean(value):
    return value.strip() if isinstance(value, str) else ""


def _compact(value):
    return re.sub(r"\s+", "", value)


def verified(raw, result):
    """Never trust a model-provided timestamp or attribute someone else's quote."""
    speakers = defaultdict(list)
    for s in result["sentences"]:
        name = result["speakers"].get(s["spk"], {}).get("label", s["spk"])
        speakers[name].append((s["start"], _compact(s["text"]), s["text"].strip()))

    output = {}
    for field, spec in FIELDS.items():
        if not isinstance(raw.get(field), list):
            continue
        seen = set()
        rows = output[field] = []
        for row in raw[field]:
            if not isinstance(row, dict) or not isinstance(row.get("evidence"), list):
                continue
            entry = {k: _clean(row.get(k)) for k in spec["items"]["required"] if k != "evidence"}
            key = entry.get("name") or entry.get("title")
            if not all(entry.values()) or key in seen:
                continue
            evidence = []
            for ref in row["evidence"]:
                if not isinstance(ref, dict):
                    continue
                who = _clean(ref.get("name")) or entry.get("name")
                if who not in speakers or who != entry.get("name", who):
                    continue
                text = _clean(ref.get("text"))
                quote = _compact(text)
                if len(quote) < 6:
                    continue
                hits = [(t, original) for t, sentence, original in speakers[who] if quote in sentence]
                if not hits:
                    continue
                guess = ref.get("start")
                start, original = min(hits, key=lambda h: abs(h[0]-guess)) if isinstance(guess, (int, float)) else hits[0]
                # Keep surrounding conditions and negations, even for a partial model quote.
                item = dict(name=who, text=original, start=start)
                if item not in evidence:
                    evidence.append(item)
                if len(evidence) == 3:
                    break
            if evidence:
                rows.append(dict(entry, evidence=evidence))
                seen.add(key)
            if field == "findings" and len(rows) >= 5:
                break
    return output
