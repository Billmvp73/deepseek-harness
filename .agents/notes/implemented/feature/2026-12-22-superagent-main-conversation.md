# Agent Note: One main conversation over independent worker Sessions

Status: implemented

English | [中文](2026-12-22-superagent-main-conversation.zh.md)

## Problem

A person who runs several Sessions for one project has to open each one to give instructions, read results, and notice that it stopped. They want one conversation that receives every request, hands each piece to a working Session, and brings the results back.

## Decision

The optional [superagent bundle](../../../../packages/experimental/superagent/README.md) adds a main conversation preset and a worker preset. Five decisions shape it:

- **A worker is an independent root Session.** It keeps its own permissions, approvals, history, and lifetime, and a person can open it and talk to it directly.
- **The Host owns the task record and the end-of-Turn report.** A model can forget to report. The Host therefore quotes the person's words to workers, records each state, and tells the main conversation when a worker's Turn ends without a report.
- **The main conversation looks things up but cannot do the work.** Its list holds read-only tools, so a small question needs no task. The Host refuses every other tool. A prompt alone would let it run a command when that looks faster, and its context would then fill with one task's output.
- **What must last belongs to the project, not to a conversation.** Notes are stored per Workspace, and the Host puts them into the history of every new main conversation and worker. A model asked to look them up itself would skip it. The notes stay out of the project directory, where they could be committed and published. A task can move to another main conversation, so an old conversation is never needed to finish work.

- **A task that changes files works on its own branch.** Parallel workers in one directory overwrite each other and test each other's half-finished work. The upstream worktree service already creates the checkout, so the bundle adds only what a fresh checkout lacks: ignored files, copied when copies are nearly free. Uncommitted changes are named, not copied, because a branch that contained them would conflict with the same changes when it is merged. Reading tasks skip all of this. Without Git there is no base to merge a copy back against, so such a project runs one changing task at a time instead of copying the directory. The Host, not the worker, states what a branch contains and whether it conflicts: a worker can report work it never committed, and it cannot see the branches of others.

The main conversation is an ordinary Session with a preset, not a new Session kind, so no Session format or loop change is needed. In the sidebar a worker belongs to its main conversation: rows side by side would make a person track every worker again. The package publishes which Session works for which conversation, and the Workspace browser nests any Session a plugin places under another, without knowing about tasks. The placement is not stored in the Session, so disabling the bundle returns the workers to ordinary rows.

## Alternatives considered

**Subagents.** They end with the parent's work, never ask for approval, and are not conversations a person can continue later.

**Agent Teams.** Its task board coordinates subagents inside one Session tree. The members share the parent's lifetime and permissions, which are the properties this feature has to avoid.

**The `session_send_message` tool.** It delivers a message to any Session but creates none, owns no state, and reports nothing when the recipient stops.

**File locks in one shared directory.** They stop two writers of one file, but not a task that builds against another task's unfinished change.

**A container per task.** It also separates ports and databases, but needs an image per project and starts slowly on a person's own computer.

**A separate router process with event subscriptions.** Reacting to repository or chat events is useful after the conversation itself works. It would add credentials, delivery guarantees, and a second process first.

## Consequences

Each task costs a full Session's prompt and history. Work on a branch reaches the project only through a merge, which the person approves. Approvals still appear only in the worker's Session. The [package README](../../../../packages/experimental/superagent/README.md#known-limitations-and-deferred-work) lists the remaining limits.

Package tests run the shipped presets through the Loader and the production agent loop. They check that one message with two requests creates two Sessions whose results both return, that an unreported end reaches the main conversation, and that a shell call by the main conversation is refused.
