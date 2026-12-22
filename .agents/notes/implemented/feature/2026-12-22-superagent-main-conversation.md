# Agent Note: One main conversation over independent worker Sessions

Status: implemented

English | [中文](2026-12-22-superagent-main-conversation.zh.md)

## Problem

A person who runs several Sessions for one project has to open each one to give instructions, read results, and notice that it stopped. They want one conversation that receives every request, hands each piece to a working Session, and brings the results back.

## Decision

The optional [superagent bundle](../../../../packages/experimental/superagent/README.md) adds a main conversation preset and a worker preset. Three decisions shape it:

- **A worker is an independent root Session.** It keeps its own permissions, approvals, history, and lifetime, and a person can open it and talk to it directly.
- **The Host owns the task record and the end-of-Turn report.** A model can forget to report. The Host therefore quotes the person's words to workers, records each state, and tells the main conversation when a worker's Turn ends without a report.
- **The main conversation cannot do the work.** The Host refuses every tool outside its list. A prompt alone would let it run a command when that looks faster, and its context would then fill with one task's output.

The main conversation is an ordinary Session with a preset, not a new Session kind, so no Session format, loop, or client change is needed.

## Alternatives considered

**Subagents.** They end with the parent's work, never ask for approval, and are not conversations a person can continue later.

**Agent Teams.** Its task board coordinates subagents inside one Session tree. The members share the parent's lifetime and permissions, which are the properties this feature has to avoid.

**The `session_send_message` tool.** It delivers a message to any Session but creates none, owns no state, and reports nothing when the recipient stops.

**A separate router process with event subscriptions.** Reacting to repository or chat events is useful after the conversation itself works. It would add credentials, delivery guarantees, and a second process first.

## Consequences

Each task costs a full Session's prompt and history. Workers share one directory until worktree isolation is connected. Approvals still appear only in the worker's Session. The [package README](../../../../packages/experimental/superagent/README.md#known-limitations-and-deferred-work) lists the remaining limits.

Package tests run the shipped presets through the Loader and the production agent loop. They check that one message with two requests creates two Sessions whose results both return, that an unreported end reaches the main conversation, and that a shell call by the main conversation is refused.
