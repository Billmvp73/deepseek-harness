# Agent Note：一个主对话管理多个独立执行 Session

Status: implemented

[English](2026-12-22-superagent-main-conversation.md) | 中文

## Problem

一个人为同一个项目运行多个 Session 时，必须逐个打开它们来下达指令、阅读结果，并发现哪个已经停下。他们想要一个对话来接收所有请求，把每件事交给一个执行 Session，再把结果带回来。

## Decision

可选的 [superagent 组合包](../../../../packages/experimental/superagent/README.zh.md)新增主对话预设与执行预设。它由四项决定构成：

- **执行者是独立的根 Session。**它有自己的权限、审批、历史与生命周期，人可以打开它并直接对话。
- **Host 拥有任务记录与 Turn 结束时的汇报。**模型可能忘记汇报。因此由 Host 向执行 Session 引用人的原话、记录每次状态变化，并在执行 Session 的 Turn 未汇报就结束时通知主对话。
- **主对话可以查资料，但不能亲自做事。**它的清单包含只读工具，因此小问题不需要任务。Host 拒绝其他所有工具。如果只靠提示词，它会在看似更快时自己运行命令，上下文随之被单个任务的输出占满。
- **需要长期保留的内容属于项目，而不是某个对话。**笔记按 Workspace 存储，由 Host 放入每个新的主对话与执行 Session 的历史。如果让模型自己去查，它会跳过。笔记不放在项目目录中，否则可能被提交并公开。任务可以移到另一个主对话，因此完成工作从不需要回到旧对话。

主对话是使用某个预设的普通 Session，而不是新的 Session 类型，因此不需要改动 Session 格式或循环。在侧边栏中，执行 Session 归属于它的主对话：如果并列显示，人又要逐个跟踪执行 Session。本包发布哪个 Session 为哪个对话工作；Workspace 浏览器会嵌套任何由插件放到另一个 Session 之下的 Session，而不了解任务。归属关系不写入 Session，因此停用组合包后，执行 Session 恢复为普通行。

## Alternatives considered

**子 Agent。**它们随父级工作结束，从不请求审批，也不是人之后可以继续的对话。

**Agent Teams。**它的任务板协调同一 Session 树内的子 Agent。成员共享父级的生命周期与权限，而这正是本功能必须避免的。

**`session_send_message` 工具。**它可以向任意 Session 投递消息，但不创建 Session、不拥有状态，也不会在接收方停下时通知。

**带事件订阅的独立路由进程。**对话本身可用之后，响应仓库或聊天事件才有价值。它会先引入凭据、投递保证与第二个进程。

## Consequences

每个任务都要承担一个完整 Session 的提示与历史开销。在接入工作树隔离之前，执行 Session 共用一个目录。审批仍只出现在执行 Session 中。[包 README](../../../../packages/experimental/superagent/README.zh.md#known-limitations-and-deferred-work) 列出其余限制。

包测试通过 Loader 与生产 Agent 循环运行随包发布的预设。它们检查：一条包含两个请求的消息会创建两个 Session 且两个结果都返回；未汇报的结束会送达主对话；主对话的 shell 调用会被拒绝。
