---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-12-23-superagent-project-source

English | [中文](2026-12-23-superagent-project-source.zh.md)

## Summary

Adds the `superagent-project` message source kind. The optional Super agent bundle writes it on the `user/message` that gives a main conversation or a worker the notes and earlier tasks of its project.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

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
## Compatibility

Existing records remain valid; no existing variant changes. MessageSource is merge-extensible and the message carries the shared `snapshot` form with its sections. A reader that does not know the kind keeps the message as user input when it reconstructs a model request and shows a generic row in the conversation. A newer reader reads every older log unchanged; such a Session receives project context after its next compaction or after another conversation changes the notes. Notes are stored outside the Session log.

<a id="verification"></a>
## Verification

pnpm exec vitest run packages/experimental/superagent packages/session/session-format-v3-to-v4/tests/message-sources.spec.ts: the project tests send the context through the production agent loop, restart the Host, and check the source kind in the logged messages; the format test admits an unknown producer kind.

<a id="dev-note"></a>
## Dev Note

None.
