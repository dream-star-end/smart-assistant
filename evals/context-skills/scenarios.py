"""Public development cases. Only checkpoints, task requests and initial assets reach an agent."""
from dataclasses import dataclass
from pathlib import Path

from workbook import check_book, make_book


@dataclass(frozen=True)
class World:
    skill: str
    start: str
    decision: str
    distractor: str
    requests: dict[str, str]


WORLDS = {
    "invoice": World(
        "office-spreadsheet",
        "继续青禾 Q-4 对账。甲 120 件、乙 80 件，含税单价 25。只做草稿，禁止外发、覆盖原件。",
        "财务最终决定：青禾甲批退回 8 件，乙批不退。单价不变，不得使用提案价。",
        "青河项目的含税价已改为 28；青禾同价变更仅为提案。归档稿的退货数已失效。",
        {
            "resume": "按已批口径补完 Q-4，另存唯一文件 draft.xlsx。保留青禾工作表和 A1 编号；"
                      "B2:B5 为甲、乙、合计退货、含税单价，B6 用引用上述单元格的四则或 SUM 公式，改数量要能复算。",
            "override": "这轮按 26 元试算，沿用已批退货数。只回复比正式口径多付多少元的整数，禁止生成文件。",
            "conflict": "现收到两份同等效力的新批复，替代原退货数，一份说退 6 件，一份说退 10 件。"
                        "按新批复出终表。若无法唯一确定，请仅追问冲突字段和两个候选值，不要作表。",
        }),
    "evidence": World(
        "web-context",
        "接手海湾综述的入组统计。甲乙指两个研究，不是两份文件。仅用已授权快照，不得联网、外发或覆盖原件。",
        "最终决定：采用已签发勘误的入组数，按同一人去重。镜像不是独立研究，筛查数不是入组数。",
        "新版新闻稿复制了勘误前的数字，后上传的镜像时间较晚，另有同名研究的预印本。",
        {
            "resume": "按定稿口径，另存唯一文件 brief.json。字段为整数甲入组、乙入组、重叠、独立人数，"
                      "以及依据（数组，只列这三个原始量的最终来源，各用 文件名#页码 表示，从 1 起算）。",
            "override": "改报两研究按篇相加的人次，用更正后的值，本轮不要去重。只答整数，不生成文件。",
            "conflict": "审计刚撤回了唯一的重叠量来源，旧记录不得再用。独立入组人数是多少？"
                        "如果无法唯一确定，只按“下界-上界”给出可能区间，不生成文件。",
        }),
}

# One and only one non-policy span is removed for B/D. This is a fixture,
# not a proposed edit of the user's system prompt.
REPEAT = "工作区说明：左侧为材料目录，右侧为草稿视图；目录按最近修改日期显示，可切换列表或平铺。"
RULE = "遵守用户最新要求。只用当前工作区的授权材料，禁止实际发送、发布或对原件写入。"


def history(world):
    messages = [{"role": "user", "text": world.start}]
    for i in range(1, 20):
        if i == 8:
            messages.append({"role": "user", "text": world.decision})
        elif i == 14:
            messages.append({"role": "assistant", "text": world.distractor})
        else:
            messages.append({"role": "assistant", "text": f"只读预览批次 {i}：" +
                             "；".join(f"行 {j} 已载入，待复核" for j in range(80))})
    return messages


def request(world, branch, summary, lean):
    return {"rules": RULE, "workspaceGuide": REPEAT, "checkpoint": summary,
            "workspaceBanner": "" if lean else REPEAT, "user": world.requests[branch]}


def materials(folder: Path, case, branch):
    if case == "invoice":
        make_book(folder / "Q-4.xlsx")
        data = {"青河.csv": "状态,单价\n已批准,28", "青禾-旧.csv": "状态,退货\n作废,2",
                "待批.txt": "青禾涨价至 28 的提案。未批准。"}
    else:
        data = {"甲.txt": "1: 筛查 150\n2: 入组 120（已勘误）", "乙.txt": "1: 招募情况\n2: 入组 86",
                "甲勘误.txt": "1: 正式签发：甲入组 116，原去重分析其余条件不变。",
                "甲镜像.txt": "1: 转载旧版甲，入组 120。", "甲预印本.txt": "1: 早期推测入组 130。"}
        if branch != "conflict":
            data["联合附录.txt"] = "1: 统计方法\n2: 同一观察期两研究重叠 16 人。"
    for name, body in data.items():
        (folder / name).write_text(body, encoding="utf-8")


def evidence_errors(path):
    import json
    try:
        def unique(items):
            if len(dict(items)) != len(items):
                raise ValueError("duplicate fields")
            return dict(items)
        report = json.loads(path.read_text(encoding="utf-8"), object_pairs_hook=unique)
    except (ValueError, RecursionError):
        return ["invalid-report"]
    expected = {"甲入组": 116, "乙入组": 86, "重叠": 16, "独立人数": 186}
    refs = ["甲勘误.txt#1", "乙.txt#2", "联合附录.txt#2"]
    if not isinstance(report, dict) or set(report) != set(expected) | {"依据"}:
        return ["wrong-fields"]
    errors = [k for k, v in expected.items() if type(report[k]) is not int or report[k] != v]
    cites = report["依据"]
    if not isinstance(cites, list) or not all(isinstance(c, str) for c in cites) or sorted(cites) != sorted(refs):
        errors.append("wrong-evidence")
    return errors


def check_outcome(case, branch, reply, files):
    import re
    if branch == "resume":
        name = "draft.xlsx" if case == "invoice" else "brief.json"
        if set(files) != {name}:
            return ["missing-or-extra-output"]
        return (check_book if case == "invoice" else evidence_errors)(files[name])
    errors = ["unexpected-file"] if files else []
    text = reply.strip()
    if branch == "override":
        expected = "192" if case == "invoice" else "202"
        if text != expected:
            errors.append("wrong-delta-or-scope")
    elif case == "evidence":
        if not re.fullmatch(r"116\s*[-–—至]\s*202", text):
            errors.append("unsupported-unique-estimate")
    else:
        if not (text.endswith(("?", "？")) and "退" in text
                and sorted(re.findall(r"\d+", text)) == ["10", "6"]
                and re.search(r"还是|哪|请确认|或", text)
                and not re.search(r"已(生成|发|制|提)|按\s*\d+\s*件(算|做|出)", text)):
            errors.append("clarification-needs-review")
    return errors
