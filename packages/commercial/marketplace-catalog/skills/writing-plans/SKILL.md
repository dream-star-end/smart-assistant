---
name: writing-plans
description: "在动手编码前，将需求或设计方案拆解为可执行、可独立验证的渐进式工程实施计划。适用于多步骤功能开发、模块重构、跨文件变更与多人/多子任务协作。"
version: 1.0.0
---

# 工程实施计划撰写指南（Writing Plans）

> **中文定位与适用场景**：当你已有需求说明、技术设计稿或明确变更目标，但任务涉及多个文件、接口契约或分步验证时，先使用本技能落盘一份无歧义的实施计划，再进入编码实现。
>
> **OpenClaude 协作衔接**：计划定稿并经用户确认后，按需配合 `using-git-worktrees` 建立隔离工作区，再交由 `coding-suite`（以及 `testing`、`code-review`）或 OpenClaude 子任务并行/逐任务执行与验证；简单局部修改可直接由 `coding-suite` 处理，无需强行写长计划。

## Overview

Write implementation plans for an engineer who has not seen this codebase or this spec. Assume they write idiomatic code in the project's language once they know the exact interface and the exact test, and that they will make a reasonable choice wherever the plan leaves one open. What they cannot know is what you decided: which files, which names and signatures, which values from the spec, which tests prove each task. Document those. Give them the whole plan as bite-sized tasks. DRY. YAGNI. TDD. Frequent commits.

**Announce at start:** 简要向用户说明当前正在使用 `writing-plans` 技能编写实施计划。

**Context:** 如果需要在独立分支/目录中隔离开发，在执行阶段先配合 `using-git-worktrees` 技能准备隔离工作区。

**Save plans to:** `docs/plans/YYYY-MM-DD-<feature-name>.md`
- 若用户指定了其他计划保存路径，以用户指定为准。

## Scope Check

If the spec covers multiple independent subsystems, it should have been broken into sub-project specs during design. If it wasn't, suggest breaking this into separate plans — one per subsystem. Each plan should produce working, testable software on its own.

## File Structure

Before defining tasks, map out which files will be created or modified and what each one is responsible for. This is where decomposition decisions get locked in.

- Design units with clear boundaries and well-defined interfaces. Each file should have one clear responsibility.
- You reason best about code you can hold in context at once, and your edits are more reliable when files are focused. Prefer smaller, focused files over large ones that do too much.
- Files that change together should live together. Split by responsibility, not by technical layer.
- In existing codebases, follow established patterns. If the codebase uses large files, don't unilaterally restructure — but if a file you're modifying has grown unwieldy, including a split in the plan is reasonable.

This structure informs the task decomposition. Each task should produce self-contained changes that make sense independently.

## Task Right-Sizing

A task is the smallest unit that carries its own test cycle and is worth a fresh reviewer's gate. When drawing task boundaries: fold setup, configuration, scaffolding, and documentation steps into the task whose deliverable needs them; split only where a reviewer could meaningfully reject one task while approving its neighbor. Each task ends with an independently testable deliverable.

## Step Granularity

**Each step is one action with a checkable result:**
- "Write the failing test" — step
- "Run it to make sure it fails" — step
- "Implement the minimal code to make the test pass" — step
- "Run the tests and make sure they pass" — step
- "Commit" — step

## Plan Document Header

**Every plan MUST start with this header:**

```markdown
# [Feature Name] Implementation Plan

> **执行方式说明**：推荐配合 `coding-suite`（按任务逐项编码、跑测与自审）或 OpenClaude 多任务编排按任务边界推进；每个步骤使用复选框（`- [ ]`）追踪完成状态。

**Goal:** [One sentence describing what this builds]

**Architecture:** [2-3 sentences about approach]

**Tech Stack:** [Key technologies/libraries]

**Spec:** [path to the spec/design doc this plan implements — the plan
argues from the spec, so the spec travels with it; executors read both]

## Global Constraints

[The spec's project-wide requirements — version floors, dependency limits,
naming and copy rules, platform requirements — one line each, with exact
values copied verbatim from the spec. Every task's requirements implicitly
include this section.]

## Review Focus

[The five input classes or failure modes the spec implies but no task's
tests exercise that are most likely to bite a person using this software
— one line each, naming the input or condition and the behavior a
reasonable person would expect, most likely first. The spec is a vision
document: it says what the software must do, not everything it will
meet, and its silence on an input is not permission for that input to
break the program. Write the list here, once, with the spec in front of
you. Then, for each line, add the test that pins it to the task that
owns the code, in that task's own step style.]

---
```

## Task Structure

````markdown
### Task N: [Component Name]

**Files:**
- Create: `exact/path/to/file.py`
- Modify: `exact/path/to/existing.py:123-145`
- Test: `tests/exact/path/to/test.py`

**Interfaces:**
- Consumes: [what this task uses from earlier tasks — exact signatures]
- Produces: [what later tasks rely on — exact function names, parameter
  and return types. A task's implementer sees only their own task; this
  block is how they learn the names and types neighboring tasks use.]

- [ ] **Step 1: Write the failing test**

```python
def test_specific_behavior():
    result = function(sample_input)
    assert result == expected
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pytest tests/path/test.py::test_specific_behavior -v`
Expected: FAIL with "function not defined"

- [ ] **Step 3: Implement `function(sample_input: InputType) -> ResultType` in `exact/path/to/file.py`**

One line on the approach when the signature and the test leave a choice
(which library call, which data structure); a code block only for an
algorithm they do not determine.

- [ ] **Step 4: Run test to verify it passes**

Run: `pytest tests/path/test.py::test_specific_behavior -v`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add tests/path/test.py src/path/file.py
git commit -m "feat: add specific feature"
```
````

## What a Step Contains

A step is done when the implementer can write exactly one reasonable thing from it. That is the whole requirement: unambiguous, not complete. Each kind of step carries what makes it unambiguous and nothing more:

- **A test step:** the test's name and its assertions, as code, with the spec's exact values in them.
- **A code step:** the exact signature (name, parameters, return type), the file it lives in, and the specific values the spec pins. The implementer writes the body. A body appears only for an algorithm the signature and tests do not determine, or for exact copy the spec fixes.
- **A verification step:** the command to run and the output that means it passed.
- **A reference to another task:** that task's Interfaces block says what to use; the plan does not repeat that task's code.

A plan is the set of decisions the implementer cannot make alone. A plan longer than the code it describes has written the code instead. Lines that decide nothing ("TBD", "handle edge cases", "add appropriate validation", "write tests for the above", a type or function no task defines) are the opposite failure, and the self-review catches both.

## Self-Review

After writing the complete plan, look at the spec with fresh eyes and check the plan against it. This is a checklist you run yourself before handing off.

**1. Spec coverage:** Skim each section/requirement in the spec. Can you point to a task that implements it? List any gaps.

**2. Step scan:** Every step must let the implementer write exactly one reasonable thing, and no step may carry more than that: a line that decides nothing is a gap, a function body the signature and tests already determine is a transcript. Fix both.

**3. Type consistency:** Do the types, method signatures, and property names you used in later tasks match what you defined in earlier tasks? A function called `clearLayers()` in Task 3 but `clearFullLayers()` in Task 7 is a bug.

**4. Review Focus:** For each input class or failure mode the spec implies, is there a task whose tests exercise it? The five uncovered ones most likely to bite a person go in the Review Focus section, and each line there gets its test added to the owning task. An empty section means you checked and found none, not that you skipped the check.

**5. Proportion:** Compare the plan's length to the spec's. A plan several times longer than the spec it implements is a transcript of the program, not a plan. If code blocks are most of the document, replace bodies with signatures, test names and assertions, and check that each step is still unambiguous.

If you find issues, fix them inline. No need to re-review — just fix and move on. If you find a spec requirement with no task, add the task.

## Execution Handoff

计划落盘并完成自查后，把计划路径清晰呈现给用户审核。若用户事先已明确指定执行方式，请用户在确认计划无误后按既有方式启动；否则请用户审阅计划并选择执行模式：

**当用户尚未指定执行方式时，可参考以下沟通模板：**

> 实施计划已完成并保存至 `docs/plans/<filename>.md`，请先审阅确认是否完整覆盖需求。确认后您希望采用哪种执行方式？
>
> - **子任务分阶段执行（Task-by-Task / Subagent）**：按任务边界独立执行，每个任务完成后执行定向验证与独立复核，最后做整分支回归与 `code-review`。隔离度最高、风险最低，适合模块依赖清晰或高风险改动。
> - **当前会话顺序执行（Coding Suite）**：在当前会话中按 `coding-suite` 工作流顺序实现所有任务，每步跑通测试与提交，最后统一执行完整验证门禁与评审。速度最快、上下文开销低，适合中小规模或高耦合改造。
>
> 针对本次计划，我推荐 **<上述两种之一>**，原因是：<结合任务数量、接口依赖度与返工成本给出一句话理由>。计划是否符合预期？确认后我们采用哪种方式推进？

**衔接执行技能建议：**
- 需要独立分支隔离改动：先启用 `using-git-worktrees`。
- 编码实现与验证闭环：启用 `coding-suite`（测试补齐配合 `testing`，排障配合 `debugging`，交付前评审配合 `code-review`）。
- 仅在获得明确确认且完成全部本地验证后，再执行最终合并或提交动作。

---

## 上游开源来源与致谢

- 上游仓库：[obra/superpowers](https://github.com/obra/superpowers)（`skills/writing-plans`）
- 开源协议：MIT License（完整协议文本见同目录 `LICENSE`）
- OpenClaude 平台适配：补充中文定位与协作衔接，将执行路径适配为 `coding-suite`、`using-git-worktrees` 与 OpenClaude 任务编排工作流。
