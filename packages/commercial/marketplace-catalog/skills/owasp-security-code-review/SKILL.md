---
name: owasp-security-code-review
description: "基于 OWASP 与 CWE 标准执行证据驱动的安全代码审计：绘制信任边界、追踪不可信输入至敏感 Sink、核验认证鉴权与加密逻辑，并输出按严重度分级的精确漏洞报告与修复建议。"
version: 1.0.0
---

# OWASP 安全代码审计指南（OWASP Security Code Review）

> **中文定位与适用场景**：本技能面向应用代码库、后端服务、公共库与 Pull Request 的系统性安全代码审计。不同于泛泛的代码风格检查，它坚持**基于证据链的审计方法论**——先建模架构与信任边界，再沿真实执行路径从入口（Source）追踪到敏感落点（Sink）与鉴权决策点，最终输出含精确文件行号、CWE/OWASP 分类、可复现验证思路与最小回归测试的优先级报告。
>
> **OpenClaude 工具配合**：优先使用标准 `rg`（ripgrep）与原生文件读取工具高效定位入口路由、鉴权中间件、数据查询/模板/命令/反序列化 Sink 与安全配置；严禁仅凭模式匹配就臆断漏洞，每一条确认发现都必须经完整源码路径核实。

## Review Principles

- Build a threat model before reporting issues: identify actors, assets, trust boundaries, privilege levels, and attacker-controlled inputs.
- Treat entry points, identity decisions, privilege changes, and sensitive data movement as primary anchors.
- Confirm issues end to end from source through transformations and guards to sink or security decision.
- Separate confirmed vulnerabilities from suspicious patterns and unanswered questions.
- Prefer a small number of well-supported findings over speculative issue lists.
- Keep coverage visible: record reviewed surfaces, skipped areas, and assumptions that affect confidence.
- For confirmed findings, provide a focused, safe verification test or dry-run validation harness (preferring unit/integration regression tests or harmless marker checks over destructive payloads).

## Quick Reconnaissance with `rg`

Use targeted `rg` searches to map attack surfaces quickly before diving into specific files:

```bash
# 1. Map HTTP/RPC entry points and route handlers
rg -n "(app|router)\.(get|post|put|patch|delete|use)\(|@(Get|Post|Put|Delete|RequestMapping|app\.route)" src/

# 2. Locate authentication, authorization, and session boundaries
rg -n "(jwt|verify|authorize|requireAuth|isAdmin|role|tenantId|session)" src/

# 3. Locate high-risk data sinks (SQL/NoSQL, subprocess, filesystem, templates, deserialization, outbound HTTP)
rg -n "(query|execute|raw|spawn|execFile|readFile|writeFile|innerHTML|dangerouslySetInnerHTML|pickle|yaml\.load|fetch\(|axios)" src/

# 4. Inspect cryptography, TLS, CORS, and cookie settings
rg -n "(createCipher|createHash|md5|sha1|rejectUnauthorized|cors|httpOnly|sameSite|secure)" src/
```

## References

Use the local reference files below during ordinary reviews. Retrieve upstream OWASP pages only when the user asks for source verification or updated guidance.

- [references/owasp-secure-code-review.md](references/owasp-secure-code-review.md) — OWASP review workflow, source-to-sink tracing, and baseline vs. diff-based review prompts.
- [references/common-vulnerability-patterns.md](references/common-vulnerability-patterns.md) — Cross-cutting vulnerability patterns across input handling, injection, auth, deserialization, XML, and cryptography.
- [references/attack-trees.md](references/attack-trees.md) — Mapping multi-step attack paths, reviewing critical business workflows, and turning a threat model into concrete code paths.
- Input & Injection:
  - [references/owasp-input-validation.md](references/owasp-input-validation.md)
  - [references/owasp-sql-injection.md](references/owasp-sql-injection.md)
  - [references/owasp-nosql-security.md](references/owasp-nosql-security.md)
  - [references/owasp-os-command-injection.md](references/owasp-os-command-injection.md)
  - [references/owasp-xss.md](references/owasp-xss.md)
  - [references/owasp-file-upload.md](references/owasp-file-upload.md)
- Identity & Access Control:
  - [references/owasp-authentication.md](references/owasp-authentication.md)
  - [references/owasp-session-management.md](references/owasp-session-management.md)
  - [references/owasp-authorization.md](references/owasp-authorization.md)
- Serialization, XML & Cryptography:
  - [references/owasp-deserialization.md](references/owasp-deserialization.md)
  - [references/owasp-xxe.md](references/owasp-xxe.md)
  - [references/owasp-cryptographic-storage.md](references/owasp-cryptographic-storage.md)

## Review Process

1. **Review architecture for security anti-patterns.**
   - Inventory components, languages, frameworks, storage, external integrations, privileged jobs, and deployment boundaries.
   - Identify trust assumptions such as internal-network trust, shared admin paths, tenant co-mingling, unsafe plugin or deserialization surfaces, dynamic code execution, and secret-bearing services.
   - Note where security controls are centralized and where alternate paths may bypass them.

2. **Analyze entry points and input validation.**
   - Enumerate HTTP/RPC routes, GraphQL resolvers, message consumers, webhooks, CLI commands, scheduled jobs, file imports, deserializers, and configuration inputs.
   - Trace parsing, normalization, canonicalization, schema checks, type checks, size limits, allowlists, and rejection behavior.
   - Look for alternate encodings, duplicate parameters, path confusion, object binding / mass assignment issues, and validation performed after a dangerous sink.

3. **Verify authentication and authorization.**
   - Map how identities are established, refreshed, propagated, and revoked across user, service, and background-job flows.
   - Check session, token, API key, mTLS, and service-account validation assumptions.
   - Verify every read, write, export, and state transition enforces the required role, tenant, ownership, and object-level checks (IDOR/BOLA/BFLA), including alternate routes and asynchronous handlers.
   - Test fail-open behavior when middleware, policy engines, or upstream identity data is absent or malformed.

4. **Trace data flows (Source → Transform/Guard → Sink).**
   - Follow untrusted data to SQL/NoSQL queries, templates, filesystem paths, archives, redirects, outbound requests (SSRF), command execution, logs, serialization, caches, and client responses.
   - Follow sensitive data such as credentials, tokens, personal data, and keys through storage, telemetry, errors, exports, and third-party boundaries.
   - Record sanitizers, encoders, escaping, parameterization, and privilege boundaries on each path; verify that each control matches the exact sink context.

5. **Analyze business logic.**
   - Model critical workflows as states and invariants: approvals, payments, invitations, password resets, account recovery, quotas, entitlements, tenant isolation, and admin actions.
   - Check replay, race, ordering, stale-state, double-spend, partial-failure, and TOCTOU behavior.
   - Look for ways to skip steps, reuse artifacts, change identifiers, or invoke a privileged transition through an unexpected channel.

6. **Review cryptographic implementation.**
   - Identify password hashing, encryption, signatures, MACs, randomness, key derivation, key storage, certificate validation, and token construction.
   - Verify modern primitives (e.g., Argon2id/scrypt/bcrypt for passwords, AEAD ciphers, CSPRNG), unique nonces/IVs, constant-time comparisons, key separation, rotation, and failure behavior.
   - Treat custom crypto, hardcoded keys, weak randomness, disabled TLS verification, and unsigned or partially verified tokens as priority review areas.

7. **Verify error handling.**
   - Check whether errors fail closed at authentication, authorization, validation, and transaction boundaries.
   - Review exception swallowing, fallback behavior, retries, partial commits, default values, verbose responses, stack traces, and secret-bearing logs.
   - Confirm that security-relevant failures are observable without leaking sensitive details.

8. **Review configuration and deployment.**
   - Inspect defaults and environment parsing for debug modes, CORS, trusted proxies, host validation, cookie flags, security headers, logging, feature flags, and secret loading.
   - Review container/runtime privileges, filesystem permissions, network exposure, cloud/IAM bindings, CI/CD secrets, and production-vs-development drift when those artifacts are in scope.
   - Identify insecure defaults that make a secure deployment depend on undocumented operator behavior.

9. **Design safe verification & regression artifacts.**
   - For each confirmed finding, write or specify a safe, reproducible verification test (unit/integration test or a dry-run-by-default verification script when requested by the user).
   - State attacker position, required permissions, environmental dependencies, and any unproven prerequisite clearly.
   - Default to dry-run or harmless markers; never run destructive or unauthorized live exploitation against external/production targets.

## Finding Standard

Report a finding as **Confirmed** only when the review can state:

- **Location**: exact file path, symbol, and line references
- **Classification**: OWASP Top 10 / ASVS category and CWE ID (e.g., CWE-89, CWE-639, CWE-79, CWE-918)
- **Source & Trust Violation**: the attacker-controlled input or violated trust assumption
- **Control Gap**: the missing, bypassed, or context-mismatched guard along the path
- **Reachable Impact & Prerequisites**: concrete impact and minimum attacker privileges
- **Remediation**: concrete, minimal code-level fix direction
- **Verification / Regression Test**: focused test case proving the fix prevents the vulnerability

If a concern lacks a complete path or depends on missing runtime context, label it as **Open Question / Coverage Gap** instead of a confirmed vulnerability.

## Output Format

Lead with findings ordered by severity (`Critical` → `High` → `Medium` → `Low` → `Info`). For each finding include:

- `Severity` & `CWE / OWASP Category`
- `Location` (`path/to/file:line`)
- `Issue`
- `Source-to-Sink Path`
- `Impact & Prerequisites`
- `Remediation`
- `Regression Test / Verification`

After findings, always include:
- **Open Questions / Assumptions**: unresolved hypotheses and environmental dependencies
- **Coverage Summary**: reviewed modules/surfaces, skipped directories, and confidence notes

If no confirmed findings exist, state so explicitly and still document the reviewed surfaces, unresolved risks, and test gaps.

---

## 上游开源来源与致谢

- 上游仓库：[SpecterOps/skills](https://github.com/SpecterOps/skills)（`skills/owasp-security-code-review`）
- 开源协议：Apache License 2.0（完整协议文本见同目录 `LICENSE`）
- OpenClaude 平台适配：补充中文定位、基于 `rg` 的快速审计侦察命令、CWE/OWASP 分级报告模板与安全无害验证约束，并对参考示例中的高危字面载荷做安全脱敏处理。
