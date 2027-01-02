"""会议库的本地分类。读取时合并已有信息，浏览旧会议不写盘。"""
import re

from errors import MeetingError




TYPES = {
    "评审": r"评审|审查会|验收会|review\b",
    "面试": r"面试|初试|复试|interview\b",
    "培训分享": r"培训|分享会|研讨课|讲座",
    "头脑风暴": r"头脑风暴|脑暴|brainstorm",
    "一对一": r"一对一|1\s*(?:[:：]|on|v)\s*1",
    "客户沟通": r"客户(?:沟通|拜访|交流|访谈|回访)|客访",
    "商务洽谈": r"商务|洽谈|谈判",
    "复盘": r"复盘|回顾会",
    "例会": r"例会|晨会|周会|月会|早会|站会|同步会|周报|weekly\b|standup\b",
    "项目讨论": r"项目|需求讨论|方案讨论|启动会|排期会",
}
PROJECT = re.compile(r"([\w.-]{1,24}?)项目(?!经理|组长|总监|管理者)")
PROJECT_PREFIX = re.compile(r"讨论了?|推进|关于|跟进|负责|启动|同步|评审|介绍|聚焦|围绕|确认|涉及|来看")
GENERIC_NAMES = {"这个", "那个", "我们", "本次", "当前", "重点", "所有", "各个", "多个", "整个", "今天",
                 "一个", "几个", "一个新", "这些", "相关", "其他", "最近", "公司", "新的", "本", "该", "此", "新"}


def calendar_index():
    return {}


def project_names(values):
    if not isinstance(values, list):
        return []
    return list(dict.fromkeys(v.strip() for v in values
                              if isinstance(v, str) and 0 < len(v.strip()) <= 40))[:10]


def infer_projects(sources, *, prose=False):
    names = []
    for text in sources:
        # 口语里的「我们今天讨论星河项目」只取专名。长句里没有明确边界时留空。
        for name in PROJECT.findall(text):
            name = PROJECT_PREFIX.split(name)[-1].strip("_.-")
            if (not name or name in GENERIC_NAMES or name.endswith(("的", "个", "些", "这", "那", "我们"))
                    or (prose and len(name) > 8 and not name.isascii())):
                continue
            names.append(name)
        for name in re.findall(r"(?:项目(?:名|名称)?[：:]\s*|【项目[· ])([\w.-]{1,40})", text):
            names.append(name.split("项目")[0])
        names.extend(re.findall(r"项目\s*([A-Za-z][A-Za-z0-9_.-]{0,23})", text))
    return project_names(names)


def classify(meta, result, events=None):
    event = {}
    sentences = (result or {}).get("sentences", [])
    speakers = (result or {}).get("speakers", {})
    names = list(event.get("attendees") or [])
    for spk in dict.fromkeys(s["spk"] for s in sentences):
        info = speakers.get(spk, {})
        if info.get("named") or info.get("matched"):
            names.append(info["label"])
    titles = [meta["title"], meta.get("title_before") or "", event.get("title") or ""]
    tags = meta.get("tags") or []
    excerpt = "\n".join(s.get("text", "")[:150] for s in sentences[:30])
    auto = meta.get("auto_category", meta.get("category", ""))
    if not auto or auto == "其他":
        auto = next((kind for source in (" ".join(titles), " ".join(tags), excerpt[:300])
                     for kind, pattern in TYPES.items() if re.search(pattern, source, re.I)), auto)
    projects = meta.get("auto_projects") or infer_projects(titles + tags) or infer_projects(
        [(meta.get("summary") or "").replace("**", ""), excerpt], prose=True)
    manual = meta.get("category_by") == "user"
    return dict(participants=list(dict.fromkeys(n.strip() for n in names if n.strip())),
                category=meta["category"] if manual else auto, auto_category=auto,
                category_manual=manual, projects=meta.get("projects", projects),
                auto_projects=projects, projects_manual="projects" in meta,
                important=bool(meta.get("important")), annotation=meta.get("annotation", ""))


def edits(body, meta):
    changes = {}
    if "important" in body:
        if not isinstance(body["important"], bool):
            raise MeetingError(400, "关键会议标记无效")
        changes["important"] = body["important"]
    if "annotation" in body:
        note = body["annotation"]
        if not isinstance(note, str) or len(note) > 2000:
            raise MeetingError(400, "标注最多 2000 字")
        changes["annotation"] = note.strip()
    if "projects" in body:
        projects = body["projects"]
        if projects is not None:
            if not isinstance(projects, list) or len(projects) > 10 or not all(
                    isinstance(p, str) and 0 < len(p.strip()) <= 40 for p in projects):
                raise MeetingError(400, "最多填写 10 个项目，每个项目名 1 至 40 字")
            projects = project_names(projects)
        changes["projects"] = projects  # None 恢复自动，空列表明确表示无项目
    if "category" in body:
        category = body["category"]
        if not isinstance(category, str) or len(category.strip()) > 24:
            raise MeetingError(400, "会议类型最多 24 字")
        auto = meta.get("auto_category", meta.get("category", ""))
        changes.update(category=category.strip() or auto, auto_category=auto,
                       category_by="user" if category.strip() else "auto")
    if body.get("archive") is True:
        changes["archived"] = True
    return changes
