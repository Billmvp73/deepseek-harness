---
description: "可选的主对话：把任务分派给独立 Session，并收回结果。"
kind: "package-bundle"
---

# @deepseek-ai/dsh-superagent

[English](README.md) | 中文

## 概述

让一个项目只有一个对话入口。主对话直接回答小问题，把较大的请求拆成任务，为每个任务启动一个独立 Session，让它们的改动互不干扰，再把各自的结果带回来，人不必逐个打开 Session 就能跟进整个项目。Host 记录每个任务，并在执行 Session 未汇报就停下时通知主对话。项目笔记会延续到之后的每个对话。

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
| `superagent` | 主对话 | `task_create`、`task_send`、`task_list`、`task_read`、`task_stop`、`note_save`、`note_delete`、`ask_user_question`，以及只读查询：`read`、`read_image`、`grep`、`glob`、`web_search`、`web_fetch` |
| `superagent-worker` | 完成一个任务 | shell、文件、搜索、后台作业、技能、待办清单、网页，以及 `task_report` |

主对话可以读取文件、搜索项目与网页，自行解决小问题。它不能运行命令或编辑文件：Host 会拒绝清单以外的所有工具，包括其他全局插件添加的工具。执行 Session 是同一 Workspace 中的普通根 Session；它以主对话的模型和权限预设启动，人也可以直接给它发消息。

在 Web 与 Desktop 中，侧边栏把执行 Session 显示在其主对话下面，而不是与它并列。有任务未完成或正在查看该对话时，列表展开，需要人处理的任务排在最前。主对话所在行显示任务数量，以及有多少任务需要处理，其中包括等待工具审批的执行 Session。选择任务会打开它的 Session。停用组合包后，执行 Session 是列表中的普通 Session。

任务处于五种状态之一：`working`、`waiting`（需要答复，或未汇报就停下）、`ready`（已有结果）、`failed` 或 `stopped`。给 `waiting`、`ready` 或 `failed` 的任务发消息会让它回到 `working`；`stopped` 的任务不再接收消息。

每个任务都会说明如何使用项目文件，由主对话选择：

| 文件 | 执行 Session 的做法 |
|---|---|
| `copy`（默认） | 在自己的 Git 工作树中修改文件，位于以任务命名的新分支。分支合并之前，项目目录保持不变。 |
| `read` | 在项目目录中查资料，不修改任何内容。 |
| `direct` | 直接修改项目目录，例如合并已完成的分支。同一时间只能有一个未完成的此类任务。 |

工作树从最新的提交开始。执行 Session 会得知项目目录中有多少未提交的路径不在工作树里。在文件系统允许副本共享数据块时（macOS 的 APFS，Linux 的 Btrfs 或 XFS），Git 忽略的文件（例如 `node_modules` 或 `.env`）会复制到工作树。在其他文件系统上只复制不超过 `maxCopiedFileBytes` 的单个文件，并告知执行 Session 需要安装什么。如果复制来的文件在工作树中不会被忽略，它会被删除，以免被误提交。

无法创建工作树时，例如项目不是 Git 仓库或还没有提交，`copy` 任务会变成 `direct`；在它汇报之前，另一个需要 `direct` 的任务会被拒绝。修改文件的任务汇报 ready 或停下时，Host 会用 Git 检查它的工作，并把结果加入发给主对话的消息：分支有多少提交，工作树中还有多少未提交的内容，哪些文件会与项目当前提交冲突，以及哪些其他任务的未合并分支与它冲突。检查在内存中合并，不改变任何分支或文件。`direct` 任务结束后，消息会列出仍然冲突的分支。发生冲突的分支由它自己的执行 Session 在该分支上解决。

主对话只在人同意之后，通过一个 `direct` 任务合并分支。归档执行 Session 时，如果工作树中没有未提交的内容，工作树会被移除；分支保留。

主对话保存**项目笔记**：人说出长期有效的决定、偏好与事实，或要求记住某事时，它会记下来。一个项目就是一个 Workspace。每个新的主对话开始时都会得到全部笔记，以及该项目其他对话的最新任务；每个执行 Session 开始时也会得到笔记。因此人可以开始新对话而不必重复说明。要查看、修改或删除笔记，请告诉主对话。给早先对话的任务发消息会把它移到当前对话，之后由当前对话接收汇报。

服务接受六项设置：

```yaml
- id: superagent
  config:
    workerPreset: superagent-worker
    maxQuotedChars: 4000
    maxNotesChars: 12000
    maxEarlierTasks: 10
    carryIgnoredFiles: true
    maxCopiedFileBytes: 1048576
```

`workerPreset` 指定新执行 Session 的 Agent 预设。该预设必须以 `role: worker` 挂载 `@deepseek-ai/dsh-superagent/tools`，否则执行 Session 没有 `task_report`。`maxQuotedChars` 限制向主对话引用执行 Session 回复的长度。`maxNotesChars` 限制同一项目全部笔记的总长度；超出的笔记会被拒绝。`maxEarlierTasks` 限制告知新对话的其他对话任务数量。`carryIgnoredFiles: false` 表示不把任何被忽略的文件复制到工作树。

要改变主对话可用的工具，请复制该预设，并在其 `@deepseek-ai/dsh-superagent/tools` 行设置 `allowedTools`。该插件在 Agent 预设之外会加载失败，因为在那里它的限制会影响所有 Agent。

-----

<a id="understand-the-implementation"></a>
## 了解实现

<details>
<summary>实现细节——点击展开</summary>

[`src/index.ts`](src/index.ts) 拥有 `ctx.superagent`。它通过 Session 控制器创建执行 Session，在 `superagent` 存储域中为每个任务保存一条记录，并用 `Agent.steer` 投递消息；空闲的接收方会因此开始一个 Turn。[`src/exchange.ts`](src/exchange.ts) 从 Session 日志投影出当前 Turn 中人的消息与 Agent 的最新回复。[`src/checkout.ts`](src/checkout.ts) 通过 [`ctx.worktrees`](../worktree/README.zh.md) 创建工作树，并把被忽略的文件复制进去。[`src/branch-check.ts`](src/branch-check.ts) 用 `git merge-tree` 试合并。[`src/notes.ts`](src/notes.ts) 存储项目笔记，[`src/project-context.ts`](src/project-context.ts) 把它们加入 Session 的历史。[`src/tools.ts`](src/tools.ts) 注册单个角色的工具；对主对话，它还会在 `tools/pre-execute` 中拒绝其他工具，并对模型隐藏它们。[`src/client/mount.ts`](src/client/mount.ts) 跟随 `superagent` Remote 任务归属流，并交给 [`ctx.uiWorkspace.nestSessions`](../../client/ui-workspace/README.zh.md#nested-sessions)。[`cordis.patch.yml`](cordis.patch.yml) 包含两个预设与工作树服务；Forge 或 Git 工作树组合包提供该服务时，这一行保持停用。

- 任务属于一个主对话，最初是创建它的那个。同一 Workspace 的主对话可以读取和停止它，`task_send` 会把它移给发送方。其他 Session 不能访问它，执行 Session 也不能创建任务。
- 项目笔记在 `superagent_notes` 存储域中按 Workspace 各存一条记录。修改逐个执行，并在工具返回前保存。
- 当前 Turn 中人的消息由程序附上，而不是由模型转述，因此执行 Session 总能收到原话。
- 执行 Session 的 Turn 结束却没有需要关注的汇报时，Host 会把它最后的文字与 Turn 的结束方式发给主对话。因 Host 关闭而结束的 Turn 不发送消息。
- 工作树在执行 Session 创建之后、收到指令之前创建，因此执行 Session 不会误在项目目录中操作。带错误码的失败会让任务变成 `direct`；其他失败会传给调用方。
- 从 `direct` 任务的 Session 创建之前，到它的记录保存为止，项目目录都为它保留，因此同时创建的两个任务不会都占用项目目录。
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

主对话看到 [`cordis.patch.yml`](cordis.patch.yml) 中的人设，以及[工具目录](../../../docs/tool-catalog.zh.md#deepseek-aidsh-superagent)中的工具。执行 Session 的汇报以用户角色消息送达；`blocked` 会追加 `Needed to continue: <needs>`。修改过文件的任务，其摘要之后会跟 `Checked with Git:` 与检查结果。未汇报就停下的执行 Session 会产生 `Task "<title>" (<task id>) stopped working without calling task_report.`、一句说明 Turn 如何结束的话，以及它最后的文字。在首个请求、压缩后的首个请求，以及其他对话修改笔记后的下一个请求中，人的消息之后会跟一条项目背景消息；没有笔记也没有早先任务的项目不会添加任何内容。

##### 汇报消息

```markdown
Task "<title>" (<task id>) reported ready.

<summary>
```

##### 项目背景消息

```markdown
<system-reminder>
Notes of this project, kept from all of its conversations. They are background that can be out of date; the person's current words take precedence.
- <note id> (<date>): <text>

Latest tasks of other conversations in this project. Use task_read for details, or task_send to continue one here.
- <task id> [<state>] <title>: <summary>
</system-reminder>
```

#### Token 影响

主对话承担任务与笔记工具、每次调用与结果、每份汇报，以及每条项目背景消息的开销；项目背景消息由 `maxNotesChars` 与 `maxEarlierTasks` 限制。`maxQuotedChars` 限制引用的回复；汇报的 `summary` 除执行 Session 的输出上限外没有其他限制。

#### KV Cache 影响

该预设的前缀固定，汇报与项目背景追加到历史之后。主对话启动后其他插件注册的工具会被隐藏，因此前缀不变。

### 执行 Session

#### 模型看到的内容

执行 Session 看到自己的人设、预设中的工具与 `task_report`。它的第一条消息写明任务、给出指令、用 `<person_message>` 元素引用该 Turn 中人的消息，说明在哪里工作、可以修改什么，并要求汇报。附件只注明类型，不转发。项目有笔记时，随后还有一条不含任务列表的项目背景消息。

#### Token 影响

每个执行 Session 都是独立 Session，有自己的系统提示、工具 schema 与历史。

#### KV Cache 影响

该预设的前缀固定。指令追加到历史之后。

## 已知限制与待办工作

<a id="known-limitations-and-deferred-work"></a>

- **冲突在汇报时检查**——两个运行中的任务修改了相同的行，会在其中一个汇报或停下时发现，而不是在每次提交时。只能发现文本冲突；其他冲突要靠每次合并后的检查发现。2.38 之前的 Git 不能试合并，消息会写明这一点。
- **`read` 不强制**——执行 Session 被告知不要修改文件，但它的工具仍可以修改。
- **汇报之后的 `direct`**——人给已完成的 `direct` 执行 Session 发消息，会让它与另一个 `direct` 任务同时运行。
- **复制的环境**——保存绝对路径的工具环境（例如 Python 虚拟环境）复制后仍指向项目目录。
- **之后启用 Forge**——在应用运行时启用 Forge 组合包，重启之前同一个工作树服务会有两行。
- **审批留在执行 Session**——侧边栏会标出等待工具审批的执行 Session，但人要在该 Session 中答复，主对话不会得知。
- **Host 崩溃**——执行中的任务会保持 `working`，直到该 Session 再次打开；届时主对话会得知 Turn 被中断。
- **笔记没有界面**——客户端不列出项目笔记；人向主对话询问。已删除 Workspace 的笔记会留在存储中。
- **笔记需要 Workspace**——不属于任何 Workspace 的主对话不能保存笔记，也只能看到自己的任务。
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
