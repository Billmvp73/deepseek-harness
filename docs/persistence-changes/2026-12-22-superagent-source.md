---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-12-22-superagent-source

English | [中文](2026-12-22-superagent-source.zh.md)

## Summary

Adds the `superagent` message source kind. The optional Super agent bundle writes it on each `user/message` between a main conversation and one of its worker Sessions.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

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
## Compatibility

Existing records remain valid; no existing variant changes. MessageSource is merge-extensible and the message carries the shared `notice` form with a summary. A reader that does not know the kind keeps the message as user input when it reconstructs a model request and shows a generic row in the conversation. A newer reader reads every older log unchanged. Task state is stored outside the Session log.

<a id="verification"></a>
## Verification

pnpm exec vitest run packages/experimental/superagent packages/session/session-format-v3-to-v4/tests/message-sources.spec.ts: the composition tests deliver instructions and reports through the production agent loop and check the source kind in the logged messages; the format test admits an unknown producer kind.

<a id="dev-note"></a>
## Dev Note

None.
