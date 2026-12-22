---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-12-22-superagent-source

[English](2026-12-22-superagent-source.md) | 中文

## 概述

新增 `superagent` 消息来源类型。可选的超级智能体组合包在主对话与其执行 Session 之间的每条 `user/message` 上写入它。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

```yaml persistence-change
schemaVersion: 1
id: 2026-12-22-superagent-source
baseline: false
changes:
  - root: "event:agent/inbox/spliced"
    previous: "2026-11-25-latest-reminder-source"
    after: "88abb38d91344d948165ca40ce0af78fcfef9165b3eb25e220c8908cd677b0a0"
    decision: same-version
  - root: "event:developer/message"
    previous: "2026-11-25-latest-reminder-source"
    after: "9bf689daefeaa8cb8831a942a29d55bab8c30046420dc31c3a41f443955cf533"
    decision: same-version
  - root: "event:session/title-llm-request"
    previous: "2026-11-25-latest-reminder-source"
    after: "1c589c4b2a12c6dc6c8526abe34dd882410e795030158b67a603be57778671cc"
    decision: same-version
  - root: "event:user/message"
    previous: "2026-11-25-latest-reminder-source"
    after: "b1aeeee6e7a181576ff4665acb503f20f84f57c201bd38ed59690dfed5a68e9d"
    decision: same-version
```

<a id="compatibility"></a>
## 兼容性

已有记录仍然有效；没有改变任何现有变体。MessageSource 可通过合并扩展，且消息带有共用的 `notice` 形式与摘要。不认识该类型的读取方在重建模型请求时把消息保留为用户输入，并在对话中显示通用行。新读取方读取所有旧日志的行为不变。任务状态保存在 Session 日志之外。

<a id="verification"></a>
## 验证

pnpm exec vitest run packages/experimental/superagent packages/session/session-format-v3-to-v4/tests/message-sources.spec.ts：组合测试通过生产 Agent 循环投递指令与汇报，并检查所记录消息的来源类型；格式测试接纳未知的生产者类型。

<a id="dev-note"></a>
## 开发备注

无。
