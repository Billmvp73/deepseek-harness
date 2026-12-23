---
description: "Optional main conversation that delegates tasks to independent Sessions and receives their results."
kind: "package-bundle"
---

# @deepseek-ai/dsh-superagent

English | [中文](README.zh.md)

## Summary

Give a project one conversation to talk to. The main conversation answers small questions, splits larger requests into tasks, starts one independent Session per task, and brings each result back, so a person follows the project without opening every Session. The Host records each task and tells the main conversation when a worker stops without a report. Notes of the project carry over to every later conversation.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

In Web or Desktop, enable **Super agent** on the Plugins page, then start a Session with the **Main conversation** preset and describe the work. A profile may instead select `@deepseek-ai/dsh-superagent` in `dsh.profile.bundles`. The bundle mounts the task service and two Agent presets:

| Preset | Role | Tools |
|---|---|---|
| `superagent` | Main conversation | `task_create`, `task_send`, `task_list`, `task_read`, `task_stop`, `note_save`, `note_delete`, `ask_user_question`, and read-only lookups: `read`, `read_image`, `grep`, `glob`, `web_search`, `web_fetch` |
| `superagent-worker` | Works on one task | shell, files, search, jobs, skills, to-do list, web, and `task_report` |

The main conversation reads files and searches the project and the web to settle small questions itself. It cannot run commands or edit files: the Host refuses every tool outside its list, including tools that other global plugins add. A worker is an ordinary root Session in the same Workspace; it starts with the main conversation's model and permission preset and accepts messages from a person directly.

In Web and Desktop, the sidebar shows a worker under its main conversation instead of beside it. The list is open while a task is unfinished or the conversation is viewed, and tasks that need someone come first. The main conversation's row counts its tasks and says how many need someone, including a worker that waits for a tool approval. Selecting a task opens its Session. While the bundle is disabled, workers are ordinary Sessions in the list.

A task is in one of five states: `working`, `waiting` (the worker needs an answer or stopped without a report), `ready` (a result is available), `failed`, or `stopped`. A message to a `waiting`, `ready`, or `failed` task returns it to `working`; a `stopped` task accepts no more messages.

The main conversation keeps **project notes**: lasting decisions, preferences, and facts, saved when the person states them or asks it to remember something. A project is one Workspace. Every new main conversation starts with all notes and the latest tasks of the project's other conversations, and every worker starts with the notes, so a person can begin a new conversation without repeating themselves. Ask the main conversation to show, change, or delete a note. Sending a message to a task of an earlier conversation moves it to the current one, which then receives its reports.

The service accepts four settings:

```yaml
- id: superagent
  config:
    workerPreset: superagent-worker
    maxQuotedChars: 4000
    maxNotesChars: 12000
    maxEarlierTasks: 10
```

`workerPreset` names the Agent preset of new workers. It must mount `@deepseek-ai/dsh-superagent/tools` with `role: worker`, otherwise the worker has no `task_report`. `maxQuotedChars` bounds how much of a worker's reply is quoted to the main conversation. `maxNotesChars` limits all notes of one project together; a note beyond it is refused. `maxEarlierTasks` limits the tasks of other conversations that a new one is told about.

To change what the main conversation may use, copy the preset and set `allowedTools` on its `@deepseek-ai/dsh-superagent/tools` row. That plugin fails to load outside an Agent preset, where its restriction would reach every Agent.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

[`src/index.ts`](src/index.ts) owns `ctx.superagent`. It creates workers through the Session controller, stores one record per task in the `superagent` storage domain, and delivers messages with `Agent.steer`, which starts a Turn on an idle recipient. [`src/exchange.ts`](src/exchange.ts) projects from the Session log the person's messages of the current Turn and the Agent's latest reply. [`src/notes.ts`](src/notes.ts) stores the project notes, and [`src/project-context.ts`](src/project-context.ts) adds them to a Session's history. [`src/tools.ts`](src/tools.ts) registers the tools of one role; for the main conversation it also denies other tools in `tools/pre-execute` and hides them from the model. [`src/client/mount.ts`](src/client/mount.ts) follows the `superagent` Remote stream of task placements and hands it to [`ctx.uiWorkspace.nestSessions`](../../client/ui-workspace/README.md#nested-sessions). [`cordis.patch.yml`](cordis.patch.yml) holds both presets.

- A task belongs to one main conversation, first the one that created it. Main conversations of the same Workspace can read and stop it, and `task_send` moves it to the sender. Other Sessions cannot reach it, and a worker cannot create tasks.
- Project notes are one record per Workspace in the `superagent_notes` storage domain. Changes are applied one at a time and are stored before the tool returns.
- The person's messages of the current Turn are attached by the program, not by the model, so a worker always receives the original wording.
- When a worker's Turn ends without a report that needs attention, the Host sends the main conversation the worker's last text and how the Turn ended. Ending a Turn because the Host shuts down sends nothing.
- Records are stored before a new worker receives its instructions. Later state changes are saved in order in the background; a failed save is logged and the in-memory state remains.

No runtime invariant companion is published: task ownership and state changes are decided in the single service that holds the records.

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [Session controller](../../api/session-controller/README.md) — creation and restoration of the worker Sessions.
- [Agent preset](../../preset/agent-preset/README.md) — how a preset composes an Agent.
- [Agent Teams](../../team/agent-team/README.md) — a task board shared by subagents within one Session tree.

-----

<a id="model-experience"></a>
## Model Experience

### Main conversation

#### What the model sees

The main conversation sees its persona from [`cordis.patch.yml`](cordis.patch.yml) and the tools in the [tool catalog](../../../docs/tool-catalog.md#deepseek-aidsh-superagent). A worker's report arrives as a user-role message; `blocked` adds `Needed to continue: <needs>`. A worker that stops without a report produces `Task "<title>" (<task id>) stopped working without calling task_report.`, one sentence on how its Turn ended, and its last text. A project context message follows the person's message in the first request, in the first request after a compaction, and in the next request after another conversation changed the notes; a project without notes and earlier tasks adds nothing.

##### Report message

```markdown
Task "<title>" (<task id>) reported ready.

<summary>
```

##### Project context message

```markdown
<system-reminder>
Notes of this project, kept from all of its conversations. They are background that can be out of date; the person's current words take precedence.
- <note id> (<date>): <text>

Latest tasks of other conversations in this project. Use task_read for details, or task_send to continue one here.
- <task id> [<state>] <title>: <summary>
</system-reminder>
```

#### Token effect

The main conversation pays for its task and note tools, each call and result, each report, and each project context message, which `maxNotesChars` and `maxEarlierTasks` bound. `maxQuotedChars` bounds quoted replies; a report's `summary` has no bound besides the worker's output limit.

#### KV Cache effect

The preset keeps a fixed prefix and reports and project context append to the history. A tool registered by another plugin after the main conversation starts is hidden, so it leaves the prefix unchanged.

### Worker

#### What the model sees

A worker sees its own persona, the tools of its preset, and `task_report`. Its first message names the task, gives the instructions, quotes the person's messages of that Turn in `<person_message>` elements, and asks for a report. Attachments are named, not forwarded. When the project has notes, a project context message without the task list follows.

#### Token effect

Each worker is a separate Session with its own system prompt, tool schemas, and history.

#### KV Cache effect

The preset keeps a fixed prefix. Instructions append to the history.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **Shared directory** — workers of one main conversation work in the same directory and can change the same file. Worktree isolation is not connected.
- **Approvals stay in the worker** — the sidebar marks a worker that waits for a tool approval, but a person answers it in the worker's Session, and the main conversation is not told.
- **Host crash** — a task whose worker was running stays `working` until that Session is opened again; then the main conversation is told that the Turn was interrupted.
- **Notes have no view** — the client does not list project notes; a person asks the main conversation about them. Notes of a deleted Workspace stay in storage.
- **Notes need a Workspace** — a main conversation outside every Workspace cannot save notes and sees only its own tasks.
- **No concurrency limit** — each `task_create` starts a Session at once.
- **Background jobs** — a worker that ends its Turn to wait for a job without a report is described as stopped; the task returns to `working` when the job wakes it.
- **Custom permission settings** — settings that match no permission preset are not copied; the worker starts with the deployment default.
- **Answers to questions** — answers given through `ask_user_question` are not quoted to workers; the main conversation passes them on in its own words.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
