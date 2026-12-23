---
description: "可选的主对话：把任务分派给独立 Session，并收回结果。"
kind: "package-bundle"
---

# @deepseek-ai/dsh-superagent

[English](README.md) | 中文

## 概述

让一个项目只有一个对话入口。主对话把请求拆成任务，为每个任务启动一个独立 Session，再把各自的结果带回来，人不必逐个打开 Session 就能跟进整个项目。Host 记录每个任务，并在执行 Session 未汇报就停下时通知主对话。

## 目录

- [使用本包](#use-this-package)
- [了解实现](#understand-the-implementation)
- [深入探索](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与待办工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

在 Web 或 Desktop 的插件页启用**超级智能体**，然后用**主对话**预设新建 Session 并描述工作。profile 也可以在 `dsh.profile.bundles` 中选择 `@deepseek-ai/dsh-superagent`。组合包会挂载任务服务与两个 Agent 预设：

| 预设 | 角色 | 工具 |
|---|---|---|
| `superagent` | 主对话 | `task_create`、`task_send`、`task_list`、`task_read`、`task_stop`、`ask_user_question`，以及只读查询：`read`、`read_image`、`grep`、`glob`、`web_search`、`web_fetch` |
| `superagent-worker` | 完成一个任务 | shell、文件、搜索、后台作业、技能、待办清单、网页，以及 `task_report` |

主对话可以读取文件、搜索项目与网页，自行解决小问题。它不能运行命令或编辑文件：Host 会拒绝清单以外的所有工具，包括其他全局插件添加的工具。执行 Session 是同一 Workspace 中的普通根 Session；它以主对话的模型和权限预设启动，人也可以直接给它发消息。

在 Web 与 Desktop 中，侧边栏把执行 Session 显示在其主对话下面，而不是与它并列。有任务未完成或正在查看该对话时，列表展开，需要人处理的任务排在最前。主对话所在行显示任务数量，以及有多少任务需要处理，其中包括等待工具审批的执行 Session。选择任务会打开它的 Session。停用组合包后，执行 Session 是列表中的普通 Session。

任务处于五种状态之一：`working`、`waiting`（需要答复，或未汇报就停下）、`ready`（已有结果）、`failed` 或 `stopped`。给 `waiting`、`ready` 或 `failed` 的任务发消息会让它回到 `working`；`stopped` 的任务不再接收消息。

服务接受两项设置：

```yaml
- id: superagent
  config:
    workerPreset: superagent-worker
    maxQuotedChars: 4000
```

`workerPreset` 指定新执行 Session 的 Agent 预设。该预设必须以 `role: worker` 挂载 `@deepseek-ai/dsh-superagent/tools`，否则执行 Session 没有 `task_report`。`maxQuotedChars` 限制向主对话引用执行 Session 回复的长度。

要改变主对话可用的工具，请复制该预设，并在其 `@deepseek-ai/dsh-superagent/tools` 行设置 `allowedTools`。该插件在 Agent 预设之外会加载失败，因为在那里它的限制会影响所有 Agent。

-----

<a id="understand-the-implementation"></a>
## 了解实现

<details>
<summary>实现细节——点击展开</summary>

[`src/index.ts`](src/index.ts) 拥有 `ctx.superagent`。它通过 Session 控制器创建执行 Session，在 `superagent` 存储域中为每个任务保存一条记录，并用 `Agent.steer` 投递消息；空闲的接收方会因此开始一个 Turn。[`src/exchange.ts`](src/exchange.ts) 从 Session 日志投影出当前 Turn 中人的消息与 Agent 的最新回复。[`src/tools.ts`](src/tools.ts) 注册单个角色的工具；对主对话，它还会在 `tools/pre-execute` 中拒绝其他工具，并对模型隐藏它们。[`src/client/mount.ts`](src/client/mount.ts) 跟随 `superagent` Remote 任务归属流，并交给 [`ctx.uiWorkspace.nestSessions`](../../client/ui-workspace/README.zh.md#nested-sessions)。[`cordis.patch.yml`](cordis.patch.yml) 包含两个预设。

- 任务属于创建它的 Session。其他 Session 不能读取、发消息或停止它，执行 Session 也不能创建任务。
- 当前 Turn 中人的消息由程序附上，而不是由模型转述，因此执行 Session 总能收到原话。
- 执行 Session 的 Turn 结束却没有需要关注的汇报时，Host 会把它最后的文字与 Turn 的结束方式发给主对话。因 Host 关闭而结束的 Turn 不发送消息。
- 新执行 Session 收到指令之前，任务记录已经保存。之后的状态变化在后台按顺序保存；保存失败会记录日志，内存中的状态保留。

不发布运行时不变量伴随包：任务归属与状态变化都由持有记录的单个服务决定。

</details>

-----

<a id="further-exploration"></a>
## 深入探索

- [Session 控制器](../../api/session-controller/README.zh.md)——执行 Session 的创建与恢复。
- [Agent 预设](../../preset/agent-preset/README.zh.md)——预设如何组合 Agent。
- [Agent Teams](../../team/agent-team/README.zh.md)——同一 Session 树内子 Agent 共享的任务板。

-----

<a id="model-experience"></a>
## 模型体验

### 主对话

#### 模型看到的内容

主对话看到 [`cordis.patch.yml`](cordis.patch.yml) 中的人设，以及[工具目录](../../../docs/tool-catalog.zh.md#deepseek-aidsh-superagent)中的工具。执行 Session 的汇报以用户角色消息送达；`blocked` 会追加 `Needed to continue: <needs>`。未汇报就停下的执行 Session 会产生 `Task "<title>" (<task id>) stopped working without calling task_report.`、一句说明 Turn 如何结束的话，以及它最后的文字。

##### 汇报消息

```markdown
Task "<title>" (<task id>) reported ready.

<summary>
```

#### Token 影响

主对话承担任务工具、每次调用与结果、每份汇报的开销。`maxQuotedChars` 限制引用的回复；汇报的 `summary` 除执行 Session 的输出上限外没有其他限制。

#### KV Cache 影响

该预设的前缀固定，汇报追加到历史之后。主对话启动后其他插件注册的工具会被隐藏，因此前缀不变。

### 执行 Session

#### 模型看到的内容

执行 Session 看到自己的人设、预设中的工具与 `task_report`。它的第一条消息写明任务、给出指令、用 `<person_message>` 元素引用该 Turn 中人的消息，并要求汇报。附件只注明类型，不转发。

#### Token 影响

每个执行 Session 都是独立 Session，有自己的系统提示、工具 schema 与历史。

#### KV Cache 影响

该预设的前缀固定。指令追加到历史之后。

## 已知限制与待办工作

<a id="known-limitations-and-deferred-work"></a>

- **共用目录**——同一主对话的执行 Session 在同一目录工作，可能修改同一文件。尚未接入工作树隔离。
- **审批留在执行 Session**——侧边栏会标出等待工具审批的执行 Session，但人要在该 Session 中答复，主对话不会得知。
- **Host 崩溃**——执行中的任务会保持 `working`，直到该 Session 再次打开；届时主对话会得知 Turn 被中断。
- **没有并发上限**——每次 `task_create` 都会立即启动 Session。
- **后台作业**——为等待作业而结束 Turn 且未汇报的执行 Session 会被描述为已停下；作业唤醒它后任务回到 `working`。
- **自定义权限设置**——不对应任何权限预设的设置不会复制；执行 Session 使用部署默认值。
- **提问的答复**——通过 `ask_user_question` 给出的答复不会逐字引用给执行 Session；由主对话用自己的话转达。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者工作上下文——点击展开</summary>

无。

</details>
