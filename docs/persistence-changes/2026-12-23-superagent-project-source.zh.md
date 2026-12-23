---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-12-23-superagent-project-source

[English](2026-12-23-superagent-project-source.md) | 中文

## 概述

新增 `superagent-project` 消息来源类型。可选的超级智能体组合包在向主对话或执行 Session 提供项目笔记与早先任务的 `user/message` 上写入它。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

```yaml persistence-change
schemaVersion: 1
id: 2026-12-23-superagent-project-source
baseline: false
changes:
  - root: "event:agent/inbox/spliced"
    previous: "2026-12-22-superagent-source"
    after: "954fd8de35e4dcce68ccbe4f3df7ed1190206d5686d5584d03afae44dd95b25d"
    decision: same-version
  - root: "event:developer/message"
    previous: "2026-12-22-superagent-source"
    after: "9501408cb1f435d213bc328cecabf4ab7a846de20ddebc0a4d322297d7a64467"
    decision: same-version
  - root: "event:session/title-llm-request"
    previous: "2026-12-22-superagent-source"
    after: "6785600e23877d807888aab6165fadf3c9ae37a21702c0062a3dd047f1d0141c"
    decision: same-version
  - root: "event:user/message"
    previous: "2026-12-22-superagent-source"
    after: "b0e710a14a52fe402026502a3864402ec5682013c5c7b5879179edb914cb3946"
    decision: same-version
```

<a id="compatibility"></a>
## 兼容性

已有记录仍然有效；没有已有变体发生变化。MessageSource 可通过合并扩展，该消息使用共享的 `snapshot` 形式并带有各部分内容。不认识该类型的读取方在重建模型请求时仍把消息当作用户输入，并在对话中显示通用行。较新的读取方可原样读取所有旧日志；这类 Session 会在下次压缩后，或其他对话修改笔记后得到项目背景。笔记存储在 Session 日志之外。

<a id="verification"></a>
## 验证

pnpm exec vitest run packages/experimental/superagent packages/session/session-format-v3-to-v4/tests/message-sources.spec.ts：项目测试通过生产 Agent 循环发送项目背景、重启 Host，并检查日志消息中的来源类型；格式测试接受未知的生产方类型。

<a id="dev-note"></a>
## 开发备注

无。
