# Record the resolution

After pickup, before asking a question, and whenever a diagnosis, action, hold or release changes, read `factory status`. Patch `ticket.facts` with its numeric `ticket.revision`. Only the owning thread patches facts directly. For a verified action completed by the Kanpla Ninja coordinator, use `ninja_reconcile` from the coordinating conversation. Read its report and receipts on resume before taking any action. Keep it short and sanitised. Raw reports stay in the evidence trail.

```bash
factory situation - <<'EOF'
{
  "revision": 0,
  "symptom": "OPS-42 · Export stops at confirmation",
  "reason": "Deadline before the next shift",
  "finding": "Reproduced with export permission disabled",
  "actor": "Support",
  "next": "Confirm the role, then retry with an authorised account"
}
EOF
```

Include the ID in the symptom. The four required fields are `symptom` (140 characters), `finding`, `actor` and `next`. Other text fields allow 500 characters each. Use `null` to remove a completed item. Omitted fields survive. If a revision conflicts, read again and reconcile the change.

| When relevant | Fields |
| --- | --- |
| Investigation | `reason`, `workingOn`, `related` IDs |
| Live risk | `impact`, `cutoff` (ISO timestamp with offset), `coverage`, `incident` including post-mortem status, `incidentStatus` (active, recovered or transferred) |
| Separate outcomes | `recovery`, `prevention`, `followUp` |
| Human decision | `decision`, `recommendation`, `risk`, `held` (exact paused actions), `approvedPending` (action and approved revision) |
| Handover | `takenBy`, `handoff` (unclaimed product issue), `docs` |

Record explicit holds even if they came from the intake conversation. Remove them only on a matching user instruction. Clear the held proposal from `decision` when recording a hold. Keep only a separate actionable proposal there. Set `decision` before asking so the question is tied to the current facts. Clear it after recording the answer. Bind a PR question to the synced revision with `factory ask --kind question --head "$HEAD" --question "$QUESTION" --recommend "$RECOMMENDATION"`. Replace changed proposals with `--replaces`. Recheck every affected revision and permission before execution.

After an authorised message, verify its presence at the source and look for the synced copy. Record the source ID, mirror ID and approval reference when available, and the result (`present`, `missing` or `changed`). Pass the original approved body on stdin each time. Factory retains its hash and the sequence of checks. A later discrepancy needs investigation. Do not resend automatically.

```bash
factory receipt --source "$SOURCE_ID" --mirror "$MIRROR_ID" --approval "$APPROVAL_ID" --result present - <<'EOF'
Can Support confirm the export role?
EOF
```

Check that `factory status` shows the current facts, independent waits and any readback. A receipt records an observation and cannot prove that someone read a message.
