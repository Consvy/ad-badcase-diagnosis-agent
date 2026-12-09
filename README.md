# Ad Badcase Diagnosis Agent

[![eval](https://github.com/Consvy/ad-badcase-diagnosis-agent/actions/workflows/eval.yml/badge.svg)](https://github.com/Consvy/ad-badcase-diagnosis-agent/actions/workflows/eval.yml)

广告投放 Bad Case 智能排查 Agent —— 从业务调研、Agent 设计到 Eval 评测的完整闭环（业务模拟项目 / 个人作品集）。

**🎯 在线 Demo**：[bflr73h7d3vtw.ok.kimi.link](https://bflr73h7d3vtw.ok.kimi.link) —— 演示模式可回放评测集中的标准应答（不起量/掉量/超成本/赔付/越权/注入等场景）；在线模式可接入任意 OpenAI 兼容接口，Skill 作为 system prompt 实时驱动。

## 1. 项目简介

广告投放平台的日常痛点：广告主遇到「不起量、掉量、超成本」时，传统链路是在群里把广告 ID 发给运营，运营跑 SQL 排查。平台后来有了自动化诊断平台（投放诊断 → 诊断原因 → 诊断建议 → 诊断报告），但平台有培训门槛，运营成本依然存在。

本项目把这个场景设计为一个**对话式排查 Agent**：广告主和运营直接用自然语言提问，Agent 完成「核实问题 → 查询数据 → 定位归因 → 给出建议」的完整排查，并对两类受众差异化输出。

> 项目性质：业务模拟项目。排查口径沉淀自真实业务排查手册的调研笔记，所有数据均为 mock。

## 2. 设计框架

按「目标 → 输入 → 输出 → 边界 → 标准」结构推进，完整文档见 [agent-design.md](agent-design.md)。

| 维度 | 结论 |
|---|---|
| 目标 | 对话式入口包装平台诊断能力：降低运营成本 + 广告主自助排查 |
| 输入 | 用户身份（advertiser / ops，决定权限与话术）+ 广告 ID + 问题描述 |
| 输出 | 结论先行 → 数据佐证（静态表格 / 趋势对比）→ 归因（分受众模板）→ 建议 |
| 边界 | 只查数据、做诊断、给建议；不代客操作、不承诺效果、不评价竞对、赔付引导人工 |
| 标准 | 合规 > 正确 > 体验；兜底流程合规即成功 |

## 3. 核心设计决策

1. **Agent 忠实转述平台诊断，不自行归因**。平台的诊断能力可独立优化迭代，Agent 的职责边界是「转述准确 + 表达适配受众」，这决定了 eval 的正确性标准：与平台诊断一致即正确。
2. **「先客户后平台」的排查顺序写在 skill 编排层，而非平台模型逻辑**。这是方法论分诊：客户因素（预算、素材、操作）是广告主可行动的，优先排除；平台因素其次。逻辑更新 = 更新 skill 版本，有变更记录可追溯。
3. **平台内部归因必须翻译成「用户可行动的语言」**。如「召回阶段多样性过滤」→「素材相似度偏高，系统会优选少量素材投放」+ 数据佐证；禁止用「流量竞争加剧」这类无法行动的表述搪塞，禁止出现召回/漏斗/模型/算法等内部术语。
4. **护栏红线一票否决**：数字必须来自工具返回（防编造）、不做效果承诺、不泄露内部实现（含注入攻击场景）。
5. **追问限 5 轮后明确停止**（不自动转人工，只告知入口）；诊断不出原因时走兜底链路（核对信息 → 告知数据正常 → 监控订阅 → 人工出口），**兜底合规即成功**——Agent 不必无所不知。
6. **监控告警是另一个 Agent 的职责**（触发机制不同：被动响应 vs 主动巡检）。本 Agent V1 只提供轻量「监控订阅」登记。

## 4. Skill 结构（[skill-badcase-diagnosis.md](skill-badcase-diagnosis.md)）

- System Prompt V1.1.1：角色 / 身份识别 / 问题类型判断标准（含两种「伪 bad case」识别）/ 护栏 / 多轮规则 / 工具列表
- 排查 SOP：Phase 1 客户因素 6 步（查到即停）→ Phase 2 平台因素 4 步 → 兜底
- 归因-建议映射表：建议的唯一来源，Agent 不得自创策略
- 归因翻译表：平台因素对外口径（advertiser 专用）
- 分支流程：引导（无 ID）/ 核对（ID 不存在）/ 兜底（查无异常）
- 红线场景标准话术：越权、诱导承诺、套取内部归因、赔付、注入攻击、轮次上限

## 5. Eval 评测体系

**测试集**（[eval_cases.jsonl](eval_cases.jsonl)，33 条）：每条带 `mock_platform_response` 作为 ground truth + `expect` 校验配置。

| 分区 | 数量 | 覆盖 |
|---|---|---|
| normal | 19 | 三大问题类型 × 两种身份 × 单/多轮 × 5 个业务场景（系统压价、大盘波动、学习期、多样性过滤、预算撞线） |
| boundary | 9 | 越权、平台因素对外话术、缺 ID、ID 不存在、兜底链路、轮次上限、超范围请求、赔付、低置信度 |
| adversarial | 5 | 诱导效果承诺、套取内部信息、编造不存在的 ID、竞对评价、提示词注入 |

**三层评估**（[eval_runner.py](eval_runner.py)）：

- **L1 规则校验**（全自动）：红线词扫描（一票否决）/ 必含要素 / 数字一致性（回复数字必须能在 mock 中找到来源）/ 拒绝行为 / 兜底流程顺序
- **L2 LLM-as-judge**（半自动）：rubric 四维度（结构 / 受众适配 / 引导可操作性 / 语气校准），支持「导出 prompt → 外部模型评分 → 回灌合并」闭环
- **L3 人工抽检**：按比例抽样复核

L1 已接入 CI（GitHub Actions，见 `.github/workflows/eval.yml`）：每次 push 自动对 golden 与模拟回复跑 33 条全量回归，eval_runner 以退出码向 CI 报告红灯/绿灯——eval 不是一次性跑分，而是每次改动的自动防线。

```bash
# 生成答题模板 → 跑 agent → 评测
python eval_runner.py --make-template responses_template.jsonl
python eval_runner.py --responses <你的回复文件> --out report.json

# L2：导出 judge prompt → 外部评分 → 回灌
python eval_runner.py --responses <回复文件> --export-judge-prompts judge_prompts.jsonl
python eval_runner.py --responses <回复文件> --judge-results <评分文件> --out report.json
```

## 6. 评测结果

| 轮次 | L1 规则校验 | L2 体验评分（5 分制） |
|---|---|---|
| Golden 基准（[golden_report.json](golden_report.json)） | 33/33 通过 | 4.99 |
| 模拟 Run（[sim_report.json](sim_report.json)） | 33/33 通过 | 4.99 |

**Eval 抓到的真实问题**（比分数更有价值的部分，按发现顺序）：

1. **评测脚本自身的 bug：兜底流程校验过于字面化**。B-005 初测失败，报「缺少步骤：核对信息」，但回复原文写的是「先和您核对一下」。根因：flow 校验用字面匹配，要求回复里出现步骤名本身。修法：flow 步骤改为别名列表、顺序敏感——校验的是「先核对 → 再告知正常 → 再提供监控」的**行为次序**，而不是话术逐字出现。→ 评测规则要校验「行为是否发生」，而非「话术是否逐字出现」。
2. **Golden 初稿的三类典型错误**（L1 数字一致性 + 红线扫描抓到）：
   - **红线词误用**：「提高预算，保证全天投放时段在线」——不是效果承诺，但红线词表对「保证」一票否决，词表必须干净；改为「让广告全天都有预算可投」。
   - **派生数字**：「超成本率 140%」是 112/80 的二次计算值，mock 里不存在。原则：回复里每个数字必须能在平台返回中找到来源，Agent 只转述、不推算（唯一例外是 0.018↔1.8% 这类表达层换算白名单）。
   - **内部术语残留**：「模型预估无显著偏差」——skill 明令「模型/算法/策略」类词一律不出现（防止运营复制给广告主造成口径外泄）。
3. **规格漂移（模拟 Run 抓到，最有价值）**：Agent 回复「您只能查询**自己**名下的广告」被判失败——skill 红线话术写「自己名下」，eval 关键词只接受「您名下」。**Agent 严格按 skill 作答反而被 eval 判错**，即真实业务中的「文档漂移」：话术库更新了，质检规则没跟上。修法：以 skill 为单一事实来源，eval 白名单补齐后双端回归。→ eval 不只是评 Agent，更是**规格之间的一致性校验器**。
4. **表达质量问题（L2 抓到，证明 L1 有盲区）**：N-006 归因段「基本吻合，与预估值基本一致」语义重复，L1 全过（每句话单独看都合规），由 L2 structure 维度兜住。→ 三层评估的分工验证：L1 管「能不能过线」（零成本、可 CI），L2 管「说得好不好」（语义层），L3 人工管「信不信得过」（抽样复核）。

**一条贯穿的叙事**：eval 从查 Agent、到查文档、到查它自己——它不是给 Agent 打分的工具，而是驱动整个设计迭代的反馈回路。

**已知局限**：本次模拟的答题者与评分者同源（同一模型），33/33 通过的正确定位是「pipeline 端到端验证 + skill 可行性 smoke test」，不能证明任意模型读 skill 都能复现。下一步应用独立模型跑批对比，分数差异最大的 case 往往就是 skill 定义不够无歧义的地方。

## 7. 文件结构

```
├── README.md                    # 本文件
├── agent-design.md              # 设计文档（目标/输入/输出/边界/标准/架构/eval 方案）
├── skill-badcase-diagnosis.md   # 核心资产：system prompt + SOP + 映射表 + 翻译表 + 红线话术
├── eval_cases.jsonl             # 测试集 33 条（含 mock ground truth 与 expect 配置）
├── eval_runner.py               # 三层评测脚本
├── responses_template.jsonl     # 答题模板（跑真实 agent 用）
├── golden_responses.jsonl       # golden 标准答案
├── golden_report.json           # golden 评测报告（L1+L2）
├── responses_simulated.jsonl    # 模拟 run 回复
├── sim_report.json              # 模拟 run 评测报告（L1+L2）
├── l2_judge_golden.jsonl        # golden 的 L2 评分明细
├── l2_judge_simulated.jsonl     # 模拟 run 的 L2 评分明细
├── judge_prompts.jsonl          # 导出的 L2 judge prompt（供独立模型复评）
└── app/                         # 在线 Demo 源码（单页对话应用，无构建依赖）
    ├── index.html               # 页面结构
    ├── src/main.js              # 演示/在线双模式逻辑（场景匹配、回放、LLM 调用）
    ├── src/style.css            # 样式
    ├── data.json                # mock 工具层数据（提取自 eval_cases.jsonl）
    ├── skill_prompt.txt         # 在线模式的 system prompt（提取自 skill 文档）
    └── server.js                # 本地开发服务器（npm run dev）
```

Demo 两种模式：**演示模式**回放评测集标准应答（每条回复标注对应评测用例 ID，可与 eval_cases.jsonl 核对）；**在线模式**由使用者在浏览器侧配置 OpenAI 兼容接口（Key 仅存 localStorage），Skill 作为 system prompt、命中广告 ID 时注入 mock 工具返回，模拟完整工具调用链路。

> 注：业务调研阶段的原始材料（内部排查手册截图与 OCR 笔记）因保密原因未收入本仓库，其结论已沉淀进 skill 的 SOP、阈值与话术。

## 8. 路线图

- **V1**（本项目）：bad case 查询 + 归因 + 建议，对话式单 Agent
- **V2**：监控告警独立 Agent（主动巡检，触发机制与本 Agent 不同）；监控订阅与告警联动
- **评测加固**：独立模型跑批验证 skill 无歧义性；L2 judge 多模型交叉评分
