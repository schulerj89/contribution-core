# Offline Drafts and Sync

Goal: **every edit survives connectivity failure, tab close, and refresh.**
No edit is ever waiting on a network round trip to become real.

## Principle

The local document is **canonical**. The server is a replica. There is no state
in which the UI shows something the local store does not have, and no state in
which the user waits for the network to see their own character.

```
edit
  → local canonical state      synchronous, in the hot path
  → append to op log           synchronous, in-memory
  → IndexedDB                  batched, post-paint
  → sync queue                 batched, post-paint
  → transport → server ack     async, retried
  → prune acked ops from log
```

> **Milestone 6 status.** Both halves are built: snapshot + tail log, batched
> writes, replay on load, gap detection; and the queue, the state machine, the
> retry policy, and a controllable mock transport.
>
> **The one piece deliberately missing is initial-document negotiation.**
> Operations address blocks by id, so a server that has never seen the draft
> rejects the first `InsertText` as unknown. The mock is seeded with the
> client's starting document to work around this. A real implementation would
> push a snapshot on first sync, or create the draft server-side and hand it
> down. That handshake is named rather than faked — see
> `MockSyncServer.setBaseline`.

## Storage layout (IndexedDB)

```
db: contribution-drafts (v1)

store: drafts        key: draftId
  { draftId, document, schemaVersion, updatedAt, lastAckedSeq }

store: oplog         key: [draftId, seq]        index: by-draft
  { draftId, seq, opId, clientId, baseVersion, op, createdAt, acked }

store: media         key: uploadId
  { uploadId, draftId, fileMeta, chunkManifest, uploadedChunks[], status }
```

Two-tier by design: a **snapshot** plus a **tail log**. Recovery replays only
the tail, so startup cost is bounded by unsaved edits rather than document
history. The snapshot is rewritten on idle when the tail exceeds ~200 ops.

Writes are batched (flush on idle, or every 500ms, or every 64 ops — whichever
first). The ceiling matters: it bounds worst-case data loss to a known,
statable quantity instead of "however long the user typed without a gap."

**What that bound actually means, stated plainly.** IndexedDB writes cannot be
completed synchronously on unload — no browser storage API can. A
`visibilitychange` or `beforeunload` flush *dispatches* a transaction, but the
page can die before it commits. So an abrupt close really can lose up to the
last 500ms or 64 operations. The mitigations are the short interval, the
visibility-change flush, and showing the unsaved count in the UI so the state is
visible rather than assumed. This is a limit of the platform, not a gap in the
implementation; shortening the interval trades write volume against it.

**Durability is reported honestly.** The unsaved count includes both the
batcher's queue and writes already handed to IndexedDB but not yet committed.
Reporting only the queue would flip the UI to "saved" the moment a flush was
dispatched — a claim about intent rather than about durability. An earlier
version did exactly that, which made the end-to-end test that waited on it
vacuous.

**Gaps are refused, not skipped.** If the log is missing an entry — a write lost
to a crash or a quota error — recovery throws rather than replaying across the
hole. A document reconstructed from a gapped log looks entirely plausible and is
missing edits, and it then syncs.

## Recovery

On open:

1. Load snapshot for `draftId`.
2. Replay unacked oplog entries with `seq > snapshot.seq` through `apply`.
3. Resulting document is canonical. Unacked ops go straight back on the queue.
4. Restore media upload state from the `media` store; resumable uploads
   re-enter the FSM at `interrupted`.

Because replay uses the same `apply` as live editing, recovery cannot drift from
normal operation — there is no second code path to keep in sync. This is the
main practical payoff of "operations are data."

## Sync state machine

```
            ┌──────────┐
            │  offline │◀────── connectivity lost (any state)
            └────┬─────┘
        online   │
            ┌────▼─────┐  queue empty   ┌──────────┐
            │  queued  │───────────────▶│   idle   │
            └────┬─────┘                └────┬─────┘
       flush     │                           │ new op
            ┌────▼─────┐                     │
            │ sending  │◀────────────────────┘
            └────┬─────┘
     ack ✓  ┌────┴────┐  network/5xx        ┌───────────┐
       ◀────┤         ├────────────────────▶│ retrying  │──backoff──┐
            │         │                     └───────────┘           │
            │         │  409 baseVersion    ┌───────────┐           │
            │         └────────────────────▶│ conflict  │           │
            └──────────┘                    └───────────┘           │
                  ▲──────────────────────────────────────────────────┘
```

States: `offline | idle | queued | sending | retrying | conflict`.
This state set and its transitions are part of the cross-platform contract.

**Retry:** exponential backoff with full jitter, capped at 30s. Jitter is not
decoration — without it, every client that lost a shared backend reconnects in
the same instant.

**Idempotency:** each op carries a client-generated `opId` (UUID). The server
dedupes by `opId`, so replaying an op that was actually delivered but whose ack
was lost is a no-op. Without this, the common failure — ack lost on a flaky
connection — silently duplicates text.

**Batching:** ops flush in ordered batches per draft. Order is preserved within
a draft because operations are not commutative (`SplitBlock` then `InsertText`
into the new block is not reorderable).

## What this is, and is not

**Is:** a versioned, single-writer operation log with acknowledgement, replay,
idempotency, and recovery. That covers offline editing, refresh recovery, queued
replay, reconnect, and visible sync state — the entire demo.

**Is not:** operational transformation, and not a CRDT. There is no correct
concurrent multi-writer merge here.

On a `baseVersion` conflict the prototype enters `conflict`, writes the local
document to a separate draft record as a backup, and surfaces the state in the
UI with an explicit Resolve action. It does not silently pick a winner.

Both halves of that were unbuilt until an audit caught it: the mock ignored
`baseVersion` entirely, so the conflict branch, the `versionConflict`
transition and the Resolve button were all unreachable, and no backup snapshot
existed anywhere. Both are now real and demonstrable via **simulate remote
edit** in the sync panel.

**Version checking is off by default, deliberately.** Strict `baseVersion`
checking is incompatible with at-least-once delivery unless the server tracks a
per-client acknowledged version:

1. A batch is delivered and applied; the acknowledgement is lost.
2. The client's `baseVersion` is now permanently stale — it never heard the
   version its own operations produced.
3. It resends. A batch of ONLY already-seen operations is handled: the server
   treats it as a pure replay and acks without checking. But a **mixed** batch —
   those operations plus ones typed since — cannot be checked against anything
   meaningful, and false-conflicts.

Per-client acked-version tracking is the real fix and is out of scope here. So
checking is a Failure Lab control rather than a default: it exists to make the
conflict path reachable and demonstrable, which is what this prototype is for.

This is stated plainly because the alternative — claiming CRDT semantics on top
of a last-writer-wins log — would be a claim we could not defend in review and
could not test. If concurrent editing were a requirement, the right move is a
real CRDT library (Yjs/Automerge) with the operation log kept as the persistence
and offline layer beneath it. The seam is intentionally left in the right place
for that swap: `sync` depends only on `core`'s operation types, so replacing the
merge strategy does not touch the editor.

## Failure Lab hooks

The mock transport is driven by a controllable profile so failures are
repeatable rather than anecdotal:

```ts
{ mode: 'online' | 'high-latency' | 'intermittent' | 'offline',
  latencyMs, jitterMs, failureRate, dropAckRate }
```

`dropAckRate` specifically exercises the idempotency path — deliver the op,
throw away the ack, force the replay, assert no duplication. That bug is
invisible until you test for it deliberately.
