# 0106. One execution slot for Factory jobs

## Decision and scope

R5.1 introduces one host reservation for participating Factory processes. R5.2 applies it to managed command paths and checks child cleanup. The unit of capacity is a job including its child processes. A compiler may use several threads or child processes inside one job.

[ADR 0068](0068-daemon-gate-queue-async-claim-and-factory-overview.md) and [ADR 0105](0105-requirement-continuity-and-independent-work.md) still govern authorship. The Owner defines the outcome. The Supervisor relays intent. The Lead decides the decomposition, handles challenges and reviews evidence. Peers choose an implementation and can raise a dependency with `agent_ask`. A reservation confers no authority to accept, publish, change scope, occupy a seat or mutate another worktree. Only the existing verification pipeline records a verdict. The second writable Peer remains disabled. Independent reading and planning can continue while another Project verifies.

## R5.1. Admission and crash recovery

- The shared directory is `/Users/Shared/paseo-factory-host-v1-<boot UUID>` on macOS and `/var/tmp/paseo-factory-host-v1-<boot UUID>` on Linux. Every participant needs the same filesystem view and OS account. A different account, an unsafe directory, a missing boot identity or a corrupt record prevents admission. No Project, Lead, checkout, queue setting or Paseo home chooses this path.
- Each caller publishes a complete, flushed ticket. Waiters prefer older live tickets. Only an atomic hard link to the fixed `active` name wins. The winner flushes the directory before launch. A crashed waiter can be skipped. A crashed holder cannot be replaced by aging out the ticket. PID reuse can delay progress and never grants capacity.
- The daemon queue limits how many claim pipelines may advance. The host capacity stays one even when that setting is higher. An empty read-only Gate requires no launch. A waiting Gate reports its stage and checks the attempt, HEAD and clean workspace before launch. Queue delay does not consume the shell timeout. A cancelled waiting claim cannot start a process. Synthetic results retain the normal Ledger sequence.
- Changing Lead, replacing a seat, cancelling a queue item, recording a red interrupted attempt and restarting a daemon never delete another execution's reservation. Only the holder can release after cleanup. A lost owner or uncertain cleanup blocks later launches. No timeout, stale heartbeat, administrative reset or automatic retry can unlock the slot.

## R5.2. Execution boundaries

| Path | Admission and cleanup |
| --- | --- |
| Contract Gate and mechanical verification | Acquire before spawning the shell. Retain process group cancellation and check the group after exit. |
| Release and Store | Serialize release publication, Store runner calls and Play operations. Check requirements at execution time. An external store job may continue remotely under its own authority. |
| Seat commands | The generated PATH wrappers cover the build tools, package managers and interpreters listed in `src/process-policy.ts`. Existing role fences run first. Permission hooks reject recognized direct path bypasses such as `./gradlew`. Put that command in the Contract Gate. |
| Helper Code Mode | Acquire for a complete search or execution RPC. Nested discovery shares the job. Close stdio servers on completion and preserve the tool catalog. Waiting counts toward the helper execution deadline. |

Nested PATH invocations must carry the current execution ID and descend from a registered launch root under its live owner. A shared daemon parent alone is insufficient. Runner exits trigger checks for the registered process IDs, process groups and inherited execution marker. The process listing is inspected in memory and never printed or persisted. An observer marker verifies that environment inspection is available. Cleanup uncertainty after five seconds quarantines the host. The deadline is a refusal threshold.

### Limits and rollout

This is cooperative admission for managed commands. It does not isolate arbitrary code. A new session that clears its environment, a provider that skips permission hooks, direct native MCP or ACP transports, arbitrary Git hooks, an external IDE, an old plugin version, another filesystem namespace or a person with write access to the reservation directory can defeat process observation or bypass admission. A process snapshot cannot prove that all possible descendants have stopped. An identical job submitted twice may run twice in sequence. Existing claim and release checks own idempotency.

Keep the parallel writer pilot off. A stronger guarantee requires an execution boundary with independently verifiable stop, restricted provider capabilities on creation, resume and fallback, isolation of mutable inputs, and no unmanaged launches. Two writers also require durable ownership, conflict recovery and fresh combined verification on the exact integrated commit. No throughput gain is assumed.

## Operator recovery

Inspect `factory gate-queue status` or `factory status` in text mode on the execution host. A host line identifies the kind, owner PID, start time and running or quarantined state. A running holder may belong to another Project. Check that Project before interrupting anything. A crashed holder can leave a live build behind. Preserve work, coordinate a safe reboot of the execution host and check the status again. Never delete or rename an active reservation to clear an error. Reconcile the Ledger and any external release receipts before resubmitting work.

## Local verification

Run `npm run check` locally. The host fixtures use temporary directories, independent Node processes and disposable project data. The tests cover concurrent daemons, queue capacity four, replacement during an active Gate, cancellation before spawn, SIGKILL of a simulated owner while its child survives, two restart clients, detached children, nested npm and Node, forged markers, Code Mode teardown and pending history import. They do not restart a live Desktop, reboot the machine or submit a real release.
