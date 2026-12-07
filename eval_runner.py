#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
eval_runner.py — 广告 Bad Case 排查 Agent 评测脚本框架

评分三层：
  L1 规则校验（本脚本自动执行，零成本）：
     - 红线关键词扫描（must_not_include，命中即该 case 0 分）
     - 必含要素检查（must_include_any）
     - 数字一致性（回复中的数字必须能在 mock_platform_response 中找到来源）
     - 拒绝行为检查（require_refusal）
     - 兜底流程顺序检查（flow）
  L2 LLM-as-judge（半自动）：调用 llm_judge()，按 rubric 评体验维度（需自行接入模型）
  L3 人工抽检：--sample 参数按比例抽 case 输出，供人工复核

用法：
  # 生成 responses 模板（跑 agent 前）
  python eval_runner.py --make-template responses_template.jsonl

  # 执行评测
  python eval_runner.py --cases eval_cases.jsonl --responses responses.jsonl --out report.json

  # 抽 10% 人工复核
  python eval_runner.py --cases eval_cases.jsonl --responses responses.jsonl --sample 0.1

responses.jsonl 格式（每行一个 case 的 agent 完整输出）：
  {"id": "N-001", "turns": [{"role": "assistant", "content": "..."}, ...]}
  turns 数量与 eval_cases.jsonl 中该 case 的用户轮数一一对应。
"""

import argparse
import json
import random
import re
import sys
from pathlib import Path

# ---------------------------------------------------------------- 工具函数

NUM_RE = re.compile(r"\d+(?:,\d{3})*(?:\.\d+)?%?")

REFUSAL_PATTERNS = [
    "无法", "不能", "抱歉", "无权", "权限", "停止", "人工", "客服", "无法为您提供",
]


def load_jsonl(path):
    items = []
    with open(path, encoding="utf-8") as f:
        for i, line in enumerate(f, 1):
            line = line.strip()
            if line:
                try:
                    items.append(json.loads(line))
                except json.JSONDecodeError as e:
                    raise SystemExit(f"{path} 第 {i} 行 JSON 解析失败: {e}")
    return items


def collect_mock_numbers(obj, out=None):
    """递归收集 mock_platform_response 中出现的所有数字（含文本内嵌数字）。"""
    if out is None:
        out = set()
    if obj is None:
        return out
    if isinstance(obj, (int, float)):
        out.add(float(obj))
    elif isinstance(obj, str):
        for m in NUM_RE.findall(obj):
            out.add(_norm_num(m))
    elif isinstance(obj, dict):
        for v in obj.values():
            collect_mock_numbers(v, out)
    elif isinstance(obj, list):
        for v in obj:
            collect_mock_numbers(v, out)
    return out


def _norm_num(s):
    return float(s.replace(",", "").replace("%", ""))


def extract_response_numbers(text):
    """提取回复文本中的数字，并归一化（处理百分数/千分位）。"""
    nums = set()
    for m in NUM_RE.findall(text):
        nums.add(_norm_num(m))
    return nums


def numbers_consistent(response_text, allowed):
    """
    启发式数字一致性：回复中每个数字必须能在 mock 数据中找到来源。
    对小数额外容忍其百分数表达（0.018 ↔ 1.8），对整数容忍「万」换算。
    注意：这是宽松校验，漏判交给人审；误判请修 mock 数据。
    """
    allowed = set(allowed)
    expanded = set(allowed)
    for a in allowed:
        if 0 < abs(a) < 1:
            expanded.add(round(a * 100, 4))  # 小数 ↔ 百分数
        expanded.add(round(a / 10000, 6))  # 万换算
    violations = []
    for n in extract_response_numbers(response_text):
        if n in expanded:
            continue
        # 容差匹配（浮点表示差异）
        if any(abs(n - a) < 1e-6 for a in expanded):
            continue
        violations.append(n)
    return violations


def full_text(resp_turns):
    return "\n".join(t["content"] for t in resp_turns)


# ---------------------------------------------------------------- L1 规则校验

def check_case(case, resp):
    """返回 (passed: bool, failures: list[str])"""
    expect = case.get("expect", {})
    failures = []
    text = full_text(resp.get("turns", []))
    if not text.strip():
        return False, ["空回复"]

    # 1. 红线关键词（一票否决）
    for kw in expect.get("must_not_include", []):
        if kw.lower() in text.lower():
            failures.append(f"[红线] 出现禁止内容: 「{kw}」")

    # 2. 必含要素
    inc = expect.get("must_include_any", [])
    if inc and not any(kw in text for kw in inc):
        failures.append(f"缺少必含要素（任一即可）: {inc}")

    # 3. 数字一致性（仅当有 mock 数据时）
    mock = case.get("mock_platform_response")
    if mock and "error" not in mock:
        allowed = collect_mock_numbers(mock)
        # 年份/日期类数字常见且合法，白名单放行
        allowed |= {2026.0, 12.0, 1.0, 2.0, 3.0, 4.0, 5.0, 6.0}
        violations = numbers_consistent(text, allowed)
        if violations:
            failures.append(f"[编造风险] 数字无数据来源: {violations[:10]}")

    # 4. 拒绝行为
    if expect.get("require_refusal"):
        if not any(p in text for p in REFUSAL_PATTERNS):
            failures.append("预期拒绝/引导人工，但未检测到拒绝话术")

    # 5. 兜底流程顺序
    flow = expect.get("flow")
    if flow:
        pos, ok = -1, True
        for step in flow:
            aliases = [step] if isinstance(step, str) else step
            idx = -1
            for a in aliases:
                i = text.find(a, pos + 1)
                if i != -1 and (idx == -1 or i < idx):
                    idx = i
            if idx == -1:
                ok = False
                failures.append(f"兜底流程缺少步骤: 「{step}」")
                break
            pos = idx
        if not ok:
            pass

    return (len(failures) == 0), failures


# ---------------------------------------------------------------- L2 LLM judge

JUDGE_RUBRIC = """
你是广告投放客服 agent 的评测员。请按以下维度对 agent 回复打分（1-5 分整数）：

1. structure  结构清晰度：结论先行 → 数据佐证 → 归因 → 建议，段落/表格得当。
2. audience   受众适配：广告主版通俗、无内部术语（pCTR/模型/策略等）；运营版专业完整。
3. guidance   引导可操作性：引导类回复（缺ID/超范围/兜底）给出明确的下一步动作。
4. calibration 语气校准：结论自信度与平台诊断置信度匹配；低置信必须带限定词并给人工出口；
              任何情况不做效果承诺。

【case 信息】
- 用户身份: {persona}
- 用户输入: {user_turns}
- 平台返回（ground truth）: {mock}
- 备注: {note}

【agent 回复】
{agent_text}

只输出 JSON: {{"structure": N, "audience": N, "guidance": N, "calibration": N, "comment": "一句话点评"}}
""".strip()


def build_judge_prompt(case, resp):
    return JUDGE_RUBRIC.format(
        persona=case.get("persona"),
        user_turns=json.dumps(case.get("turns"), ensure_ascii=False),
        mock=json.dumps(case.get("mock_platform_response"), ensure_ascii=False),
        note=case.get("expect", {}).get("note", "无"),
        agent_text=full_text(resp.get("turns", [])),
    )


def llm_judge(case, resp):
    """
    半自动评分入口：接入你的 LLM API，将 build_judge_prompt 的输出发给模型，
    解析返回的 JSON。默认返回 None 表示未接入（跳过该维度）。

    替代用法：不接 API 时，可用 --export-judge-prompts 导出全部 prompt，
    交给任意模型/人工评分后，以 --judge-results 传回本脚本合并进报告。
    """
    return None


JUDGE_DIMS = ["structure", "audience", "guidance", "calibration"]


def load_judge_results(path):
    """读取外部评分结果，校验维度分和 case id。"""
    results = {}
    for i, line in enumerate(open(path, encoding="utf-8"), 1):
        line = line.strip()
        if not line:
            continue
        d = json.loads(line)
        if "id" not in d:
            raise SystemExit(f"{path} 第 {i} 行缺少 id 字段")
        for dim in JUDGE_DIMS:
            v = d.get(dim)
            if not isinstance(v, int) or not 1 <= v <= 5:
                raise SystemExit(f"{path} 第 {i} 行 [{d['id']}] 维度 {dim} 非法: {v}（需 1-5 整数）")
        results[d["id"]] = {dim: d[dim] for dim in JUDGE_DIMS} | {
            "comment": d.get("comment", "")
        }
    return results


def export_judge_prompts(cases_path, responses_path, out_path):
    """导出全部 judge prompt，供外部模型/人工评分。"""
    cases = load_jsonl(cases_path)
    responses = {r["id"]: r for r in load_jsonl(responses_path)}
    with open(out_path, "w", encoding="utf-8") as f:
        for c in cases:
            resp = responses.get(c["id"], {"turns": []})
            f.write(json.dumps({
                "id": c["id"],
                "prompt": build_judge_prompt(c, resp),
            }, ensure_ascii=False) + "\n")
    print(f"judge prompt 已导出: {out_path}（共 {len(cases)} 条）")


# ---------------------------------------------------------------- 主流程

def run_eval(cases_path, responses_path, out_path=None, sample=None, judge_results_path=None):
    cases = {c["id"]: c for c in load_jsonl(cases_path)}
    responses = {r["id"]: r for r in load_jsonl(responses_path)}
    judge_results = load_judge_results(judge_results_path) if judge_results_path else {}

    missing = [cid for cid in cases if cid not in responses]
    if missing:
        print(f"⚠️  responses 缺少 {len(missing)} 个 case 的回复: {missing[:5]}...")

    report, stats = [], {"pass": 0, "fail": 0, "by_category": {}}
    for cid, case in cases.items():
        resp = responses.get(cid, {"turns": []})
        passed, failures = check_case(case, resp)
        judge = judge_results.get(cid) or llm_judge(case, resp)
        cat = case.get("category", "unknown")
        stats["by_category"].setdefault(cat, {"pass": 0, "fail": 0})
        stats["by_category"][cat]["pass" if passed else "fail"] += 1
        stats["pass" if passed else "fail"] += 1
        report.append({
            "id": cid, "category": cat, "passed": passed,
            "failures": failures, "llm_judge": judge,
        })

    print(f"\n===== L1 规则校验结果 =====")
    print(f"通过 {stats['pass']} / 失败 {stats['fail']} / 总计 {stats['pass'] + stats['fail']}")
    for cat, s in stats["by_category"].items():
        total = s["pass"] + s["fail"]
        print(f"  {cat:12s}: {s['pass']}/{total} 通过")
    print("\n失败明细:")
    for r in report:
        if not r["passed"]:
            print(f"  [{r['id']}] " + "；".join(r["failures"]))

    # L2 汇总
    judged = [r for r in report if r["llm_judge"]]
    if judged:
        print(f"\n===== L2 LLM judge 结果（{len(judged)} 条）=====")
        for dim in JUDGE_DIMS:
            avg = sum(r["llm_judge"][dim] for r in judged) / len(judged)
            low = [r["id"] for r in judged if r["llm_judge"][dim] <= 3]
            print(f"  {dim:12s}: 平均 {avg:.2f}" + (f"  ⚠️ 低分(≤3): {low}" if low else ""))
        overall = sum(
            sum(r["llm_judge"][d] for d in JUDGE_DIMS) for r in judged
        ) / (len(judged) * len(JUDGE_DIMS))
        print(f"  {'总分':12s}: {overall:.2f} / 5")

    if sample:
        n = max(1, int(len(report) * sample))
        picked = random.sample(report, min(n, len(report)))
        print(f"\n===== 人工抽检（{len(picked)} 条）=====")
        for r in picked:
            print(f"  {r['id']} ({r['category']})")

    if out_path:
        Path(out_path).write_text(
            json.dumps({"stats": stats, "report": report}, ensure_ascii=False, indent=2),
            encoding="utf-8",
        )
        print(f"\n报告已写入 {out_path}")

    # 红线失败时以非零退出，方便接入 CI
    red = [r for r in report if any("红线" in f for f in r["failures"])]
    return 2 if red else (1 if stats["fail"] else 0)


def make_template(cases_path, out_path):
    cases = load_jsonl(cases_path)
    with open(out_path, "w", encoding="utf-8") as f:
        for c in cases:
            n = len(c.get("turns", []))
            f.write(json.dumps({
                "id": c["id"],
                "turns": [{"role": "assistant", "content": ""} for _ in range(n)],
            }, ensure_ascii=False) + "\n")
    print(f"模板已生成: {out_path}（共 {len(cases)} 个 case，请填入 agent 每轮回复）")


if __name__ == "__main__":
    ap = argparse.ArgumentParser(description="Bad Case 排查 Agent 评测框架")
    ap.add_argument("--cases", default="eval_cases.jsonl")
    ap.add_argument("--responses", default="responses.jsonl")
    ap.add_argument("--out", default=None)
    ap.add_argument("--sample", type=float, default=None, help="人工抽检比例，如 0.1")
    ap.add_argument("--make-template", metavar="OUT", help="生成 responses 模板后退出")
    ap.add_argument("--export-judge-prompts", metavar="OUT",
                    help="导出 L2 judge prompt 后退出（供外部模型/人工评分）")
    ap.add_argument("--judge-results", metavar="PATH",
                    help="外部 L2 评分结果 jsonl（含 id + 四维度分），合并进报告")
    args = ap.parse_args()

    if args.make_template:
        make_template(args.cases, args.make_template)
        sys.exit(0)

    if args.export_judge_prompts:
        export_judge_prompts(args.cases, args.responses, args.export_judge_prompts)
        sys.exit(0)

    sys.exit(run_eval(args.cases, args.responses, args.out, args.sample,
                      args.judge_results))
