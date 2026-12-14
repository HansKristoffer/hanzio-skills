# Manual changes

Check who can make the change and which approved runbook fits. If self-service covers the case, return to step 6 with instructions for support and a way to confirm success. Otherwise prefer the narrowest supported admin action. Reconcile previous attempts before retrying. For example, if a refund times out, check both the payment provider and the internal ledger.

## Prepare a preview

Confirm the environment and account in the tool before asking for approval. For a batch spanning customers, separate previews and runs by customer. Reconcile each ticket's IDs, exclusions, counts and any amounts against its own scope before applying the change.

**Configuration.** Read the effective value and where it comes from. A local override can hide a shared default. Show the exact scope, old and desired values, affected neighbours and side effects. Plan how to restore the previous state, including inheritance. If a script is needed, follow the data repair process below.

For a temporary change, include restoration in the approval. Confirm the window and time zone, what should trigger an earlier restore, and who will restore and verify the setting by the deadline, even across shifts. If coverage is missing, leave the change pending.

**Data repair.** Call the Skill tool with `prod-data` for production data corrections, backfills and one-off or batch repair scripts. Pass the affected scope, exclusions, expected counts and the review and approval requirements below.

- **Existing admin action.** Use only the preview, recovery, approval and verification safeguards from `prod-data`. Skip its script and release steps. No code review is needed for the action itself.
- **Script required.** Test new or changed code locally with synthetic affected and excluded records. Check a second run, interruption and concurrent edits. Complete step 5 of [Resolve an issue](../SKILL.md) before publishing or running that code against production. If review is unavailable, leave execution pending.

Preview the exact repair with read-only access. For scripts, prove the client cannot write and suppress external effects. Compare counts and sanitised before and after samples with the expectation. Check exclusions, downstream effects and the recovery plan. Stop on any mismatch. If a safe preview is unavailable, leave execution pending.

## Approve, apply and verify

1. Show the preview, what stays untouched, side effects, how to undo the change and anything irreversible. Confirm support has any required customer consent. Require explicit human approval of the exact change after preview. Where approval carries across shifts, verify the original sign-off against the script revision, targets, effects and time window. A handover alone grants no permission to execute. While waiting, continue independent local work.
2. Recheck the target and current state. Guard writes against overwriting newer edits. If the script, scope, effects or window change, repeat the affected checks and preview and get fresh approval. Start with the smallest meaningful batch. Stop at the first unexpected result.
3. Read back the effective setting or repaired records. Check the original outcome, downstream effects and an unaffected case before continuing. If the tool reports success while a job is still pending, track it to completion before claiming recovery. For a temporary change, keep the work open until restoration is verified.
4. Reconcile changed, skipped and failed counts. For a repair, repeat the preview and account for anything left. Keep recovery material private. Return to step 6 with the evidence and any pending approval, execution or verification.
