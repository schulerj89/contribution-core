# Community Context, Recommendations, and Policy

The step of the journey that is not an editor: *where does this belong, and what
does that place require of me?*

Architecturally this is interesting for one reason — it is a **latency-tolerant
feature attached to a latency-critical surface**. It is the most likely place
for someone to accidentally put a network call on the typing path.

## Three contracts

```ts
ContributionIntent          // what the user seems to be contributing
CommunityCandidate          // a suggested destination, with reasons
CommunityContributionPolicy // what that destination requires
```

### ContributionIntent — a summary, never the document

```ts
interface ContributionIntent {
  draftId: string
  title: string | null
  textSummary: string        // truncated, ~500 chars
  topicTerms: string[]       // extracted keywords
  formatsUsed: FormatType[]  // 'text' | 'image' | 'video' | 'link' | 'poll'
  hasMedia: boolean
  charCount: number
  blockCount: number
}
```

Deliberately **not** the document. Three reasons, in order of importance:

1. **Privacy.** A recommendation service should not receive a user's full unpublished
   draft. The summary is the honest shape for this feature, and choosing it at
   the architecture layer means no later feature can quietly widen it.
2. **Cost.** Deriving the intent is `O(document)`, so it must be bounded and
   scheduled — computed on idle, debounced, never per keystroke.
3. **Stability.** Typing one character rarely changes the intent. Recommendations
   should not flicker on every keystroke, and a summary makes "did the intent
   actually change?" cheap to answer via a content hash.

### CommunityCandidate — reasons are required, not optional

```ts
interface CommunityCandidate {
  community: CommunitySummary       // id, name, memberCount, icon
  score: number                     // 0..1
  reasons: RecommendationReason[]   // REQUIRED, non-empty
  policy: CommunityContributionPolicy
}

type RecommendationReason =
  | { kind: 'topic-match'; term: string }
  | { kind: 'format-supported'; format: FormatType }
  | { kind: 'recent-activity' }
  | { kind: 'member-of' }
```

`reasons` is non-empty by contract because an unexplained recommendation is not
actionable — the user cannot tell a good suggestion from a bad one, and neither
can we when debugging. Making it structurally required means no provider can
ship a black box through this interface.

### CommunityContributionPolicy

```ts
interface CommunityContributionPolicy {
  communityId: string
  allowedFormats: FormatType[]
  titleRules: { minLength, maxLength, required }
  requiredFields: RequiredField[]        // e.g. flair
  media: { maxCount, maxBytes, allowedMimeTypes, altTextRequired }
  bodyRules: { minLength?, maxLength?, linksAllowed }
  rules: CommunityRule[]                 // human-readable, displayed
}
```

## Where the work runs

```
document change
  → (post-paint scheduler)
  → debounce 400ms of inactivity
  → requestIdleCallback
  → deriveIntent(document)          O(document), off-path
  → hash intent; unchanged? stop.
  → provider.recommend(intent, { signal })   abortable
  → results → subscription → React panel
```

Every layer here is a guard against the same mistake:

- **Debounce** — do not recompute mid-word.
- **Idle** — do not compete with a frame.
- **Content hash** — do not re-query when nothing meaningful changed.
- **AbortSignal** — a superseded request must be cancelled, not merely ignored;
  ignoring it leaves the response racing to overwrite fresher results.

Failure mode: if the provider is slow or throws, the panel shows stale results
with a status, and **typing is unaffected**.

What actually backs the "without affecting typing" claim, precisely — because
these guards each cover a different part of it and none covers all of it:

| Guard | What it rules out | Where |
| --- | --- | --- |
| Editor hot-path guard | any `fetch` inside the input task, so a provider call cannot be made from a keystroke | `dom/src/editor.test.ts` |
| Post-paint assertion | the debounce timer querying inline rather than handing off to the paint boundary | `community/src/scheduler.test.ts` |
| Debounce e2e | querying mid-sentence: after ~1.8s of continuous typing the scheduler must still read `idle` | `web/e2e/composer.spec.ts` |
| Render accounting e2e | recommendations pulling React into the typing loop — asserted as exactly zero re-renders | `web/e2e/composer.spec.ts` |

Note what is *not* covered: `deriveIntent` is pure CPU, so the editor's
hot-path guard (which spies on `fetch`, `indexedDB.open`, and `JSON.stringify`)
would not catch it if it were called per keystroke. The debounce and the
post-paint handoff are what keep it off the input task, and those are asserted
directly. Each of the four above was verified by mutation — dropping the
debounce to 0, or replacing the post-paint handoff with a direct call, fails
the corresponding test.

## The core/community split

| Lives in `core` | Lives in `community` |
| --- | --- |
| `validatePolicy(document, policy) → PolicyViolation[]` | fetching policies |
| `deriveIntent(document) → ContributionIntent` | fetching recommendations |
| policy/intent type definitions | ranking, caching, transport |

Rule: **decisions in core, I/O outside.** Validation must be pure and produce
byte-identical results on Web, iOS, and Android — a user must not see "title too
short" on Android and pass on Web. Since it is pure, it runs in conformance
fixtures and is testable without a network.

## Mock provider

Deterministic and seeded: a fixed set of ~12 communities with keyword affinities
and varied policies (one image-only, one requiring flair, one banning links, one
with alt-text required). Deterministic because a demo that depends on a live
ranking model is a demo that fails on stage, and because tests need to assert
exact candidate ordering.

We are demonstrating client architecture around recommendations — the contract,
the scheduling, the failure behavior. We are not reproducing a real ranking
model, and the mock provider is not one.
