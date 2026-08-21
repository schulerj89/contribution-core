/**
 * P2 — intent derivation is pure and deterministic.
 * P3 — policy validation is pure and deterministic.
 *
 * Both are cross-platform contracts: two clients deriving different intents get
 * different recommendations for the same draft, and two clients validating
 * differently mean a user blocked on Android and allowed on Web. Determinism is
 * property-tested rather than assumed, because the usual causes — Set iteration
 * order, unstable sorts, Object key order — are invisible in an example test.
 */

import { describe, expect, it } from 'vitest';
import fc from 'fast-check';

import {
  INTENT_MAX_TOPIC_TERMS,
  INTENT_SUMMARY_MAX_CHARS,
  asBlockId,
  asCommunityId,
  asDocumentId,
  asDraftId,
  asMediaId,
  createDocument,
  createHeading,
  createMediaBlock,
  createParagraph,
  deriveIntent,
  isPublishable,
  validatePolicy,
} from './index.js';
import type {
  CommunityContributionPolicy,
  ContributionDocument,
  PublishContext,
} from './index.js';
import { arbDocument } from './testing/support.js';

const DRAFT = asDraftId('draft-1');

const permissive = (): CommunityContributionPolicy => ({
  communityId: asCommunityId('c1'),
  allowedFormats: ['text', 'image', 'link'],
  titleRules: { required: false, minLength: 0, maxLength: 300 },
  bodyRules: { linksAllowed: true },
  media: { maxCount: 10, maxBytes: 50_000_000, allowedMimeTypes: ['image/png'], altTextRequired: false },
  requiredFields: [],
  rules: [],
});

const emptyContext = (): PublishContext => ({
  title: null,
  fieldValues: {},
  incompleteMediaIds: [],
  mediaSizes: {},
});

describe('P2 — intent derivation', () => {
  it('is deterministic for the same document', () => {
    fc.assert(
      fc.property(arbDocument, (doc) => {
        expect(deriveIntent(doc, DRAFT, 'A title')).toEqual(deriveIntent(doc, DRAFT, 'A title'));
      }),
      { numRuns: 300 },
    );
  });

  it('produces the same hash for equal documents built independently', () => {
    // The hash is what suppresses redundant network requests. If it depended on
    // object identity or insertion order it would flicker, and the "do not
    // re-query when nothing changed" guarantee would silently do nothing.
    const build = () =>
      createDocument(asDocumentId('d'), [
        createHeading(asBlockId('h1'), 1, 'Rust ownership'),
        createParagraph(asBlockId('p1'), 'Borrowing and lifetimes in rust'),
      ]);
    expect(deriveIntent(build(), DRAFT, 't').contentHash).toBe(
      deriveIntent(build(), DRAFT, 't').contentHash,
    );
  });

  it('changes the hash when the document meaningfully changes', () => {
    const before = createDocument(asDocumentId('d'), [createParagraph(asBlockId('p1'), 'hello')]);
    const after = createDocument(asDocumentId('d'), [createParagraph(asBlockId('p1'), 'goodbye')]);
    expect(deriveIntent(before, DRAFT, null).contentHash).not.toBe(
      deriveIntent(after, DRAFT, null).contentHash,
    );
  });

  it('NEVER includes the full document — the summary is truncated', () => {
    // The privacy boundary. A recommendation service does not get an
    // unpublished draft, and fixing the shape here means no later feature
    // widens it quietly.
    const long = 'x'.repeat(INTENT_SUMMARY_MAX_CHARS * 3);
    const doc = createDocument(asDocumentId('d'), [createParagraph(asBlockId('p1'), long)]);
    const intent = deriveIntent(doc, DRAFT, null);

    expect(intent.textSummary.length).toBe(INTENT_SUMMARY_MAX_CHARS);
    expect(intent.charCount, 'the true size is still reported').toBe(long.length);
  });

  it('caps topic terms and ranks them by frequency', () => {
    const doc = createDocument(asDocumentId('d'), [
      createParagraph(asBlockId('p1'), 'rust rust rust borrow borrow lifetime ' + 'noise '.repeat(40)),
    ]);
    const intent = deriveIntent(doc, DRAFT, null);
    expect(intent.topicTerms.length).toBeLessThanOrEqual(INTENT_MAX_TOPIC_TERMS);
    expect(intent.topicTerms[0]).toBe('noise');
    expect(intent.topicTerms).toContain('rust');
  });

  it('drops stop words and very short tokens', () => {
    const doc = createDocument(asDocumentId('d'), [
      createParagraph(asBlockId('p1'), 'the a of to in kayaking'),
    ]);
    expect(deriveIntent(doc, DRAFT, null).topicTerms).toEqual(['kayaking']);
  });

  it('reports the formats actually present, in a fixed order', () => {
    const doc = createDocument(asDocumentId('d'), [
      { id: asBlockId('p1'), type: 'paragraph', spans: [{ text: 'see', marks: [{ type: 'link', href: 'https://x.example' }] }] },
      createMediaBlock(asBlockId('m1'), asMediaId('media-1')),
    ]);
    const intent = deriveIntent(doc, DRAFT, null);
    expect(intent.formatsUsed).toEqual(['text', 'image', 'link']);
    expect(intent.hasMedia).toBe(true);
  });

  it('treats an absent and an empty title identically', () => {
    const doc = createDocument(asDocumentId('d'), [createParagraph(asBlockId('p1'), 'body')]);
    expect(deriveIntent(doc, DRAFT, '')).toEqual(deriveIntent(doc, DRAFT, null));
  });
});

describe('P3 — policy validation', () => {
  const doc = (): ContributionDocument =>
    createDocument(asDocumentId('d'), [createParagraph(asBlockId('p1'), 'a body')]);

  it('is deterministic', () => {
    fc.assert(
      fc.property(arbDocument, (generated) => {
        const a = validatePolicy(generated, permissive(), emptyContext());
        const b = validatePolicy(generated, permissive(), emptyContext());
        expect(a).toEqual(b);
      }),
      { numRuns: 300 },
    );
  });

  it('passes a compliant draft', () => {
    const violations = validatePolicy(doc(), permissive(), emptyContext());
    expect(violations).toEqual([]);
    expect(isPublishable(violations)).toBe(true);
  });

  it('reports a missing required title once, not three times', () => {
    // A title that does not exist is one problem. Emitting REQUIRED plus
    // TOO_SHORT would read as several failures for a single omission.
    const policy = { ...permissive(), titleRules: { required: true, minLength: 5, maxLength: 50 } };
    const violations = validatePolicy(doc(), policy, emptyContext());
    expect(violations.map((v) => v.code)).toEqual(['TITLE_REQUIRED']);
  });

  it('reports title length problems when a title is present', () => {
    const policy = { ...permissive(), titleRules: { required: true, minLength: 5, maxLength: 8 } };
    expect(
      validatePolicy(doc(), policy, { ...emptyContext(), title: 'ab' }).map((v) => v.code),
    ).toEqual(['TITLE_TOO_SHORT']);
    expect(
      validatePolicy(doc(), policy, { ...emptyContext(), title: 'far too long a title' }).map((v) => v.code),
    ).toEqual(['TITLE_TOO_LONG']);
  });

  it('blocks links where a community forbids them', () => {
    const linked = createDocument(asDocumentId('d'), [
      { id: asBlockId('p1'), type: 'paragraph', spans: [{ text: 'go', marks: [{ type: 'link', href: 'https://x.example' }] }] },
    ]);
    const policy = { ...permissive(), bodyRules: { linksAllowed: false } };
    const violations = validatePolicy(linked, policy, emptyContext());
    expect(violations.map((v) => v.code)).toEqual(['LINKS_NOT_ALLOWED']);
    expect(violations[0]!.blockId).toBe('p1');
  });

  it('blocks images where a community is text-only', () => {
    const withImage = createDocument(asDocumentId('d'), [
      createMediaBlock(asBlockId('m1'), asMediaId('media-1')),
    ]);
    const policy = { ...permissive(), allowedFormats: ['text' as const] };
    expect(validatePolicy(withImage, policy, emptyContext()).map((v) => v.code)).toEqual([
      'FORMAT_NOT_ALLOWED',
    ]);
  });

  it('requires alt text where the community says so', () => {
    // An accessibility rule expressed as policy rather than as a lint.
    const withImage = createDocument(asDocumentId('d'), [
      createMediaBlock(asBlockId('m1'), asMediaId('media-1')),
    ]);
    const policy = { ...permissive(), media: { ...permissive().media, altTextRequired: true } };
    expect(validatePolicy(withImage, policy, emptyContext()).map((v) => v.code)).toEqual([
      'ALT_TEXT_REQUIRED',
    ]);

    const described = createDocument(asDocumentId('d'), [
      createMediaBlock(asBlockId('m1'), asMediaId('media-1'), { alt: 'a photo of a cat' }),
    ]);
    expect(validatePolicy(described, policy, emptyContext())).toEqual([]);
  });

  it('reports missing required fields by kind', () => {
    const policy = {
      ...permissive(),
      requiredFields: [{ kind: 'flair' as const, label: 'Flair' }],
    };
    const violations = validatePolicy(doc(), policy, emptyContext());
    expect(violations[0]).toMatchObject({ code: 'REQUIRED_FIELD_MISSING', field: 'flair' });

    expect(
      validatePolicy(doc(), policy, { ...emptyContext(), fieldValues: { flair: 'Discussion' } }),
    ).toEqual([]);
  });

  it('blocks publish while an attachment is still uploading', () => {
    const withImage = createDocument(asDocumentId('d'), [
      createMediaBlock(asBlockId('m1'), asMediaId('media-1')),
    ]);
    const violations = validatePolicy(withImage, permissive(), {
      ...emptyContext(),
      incompleteMediaIds: [asMediaId('media-1')],
    });
    expect(violations.map((v) => v.code)).toEqual(['UPLOAD_INCOMPLETE']);
    expect(isPublishable(violations)).toBe(false);
  });

  it('enforces media size and type', () => {
    const withImage = createDocument(asDocumentId('d'), [
      createMediaBlock(asBlockId('m1'), asMediaId('media-1')),
    ]);
    const violations = validatePolicy(withImage, permissive(), {
      ...emptyContext(),
      mediaSizes: { 'media-1': { bytes: 99_000_000, mimeType: 'image/gif' } },
    });
    expect(violations.map((v) => v.code)).toEqual(['MEDIA_TOO_LARGE', 'MEDIA_TYPE_NOT_ALLOWED']);
  });

  it('returns violations in a fixed order regardless of discovery order', () => {
    // A conformance fixture asserts on this list, so the order is contract.
    const messy = createDocument(asDocumentId('d'), [
      { id: asBlockId('p1'), type: 'paragraph', spans: [{ text: 'go', marks: [{ type: 'link', href: 'https://x.example' }] }] },
      createMediaBlock(asBlockId('m1'), asMediaId('media-1')),
    ]);
    const policy: CommunityContributionPolicy = {
      ...permissive(),
      allowedFormats: ['text'],
      titleRules: { required: true, minLength: 1, maxLength: 10 },
      bodyRules: { linksAllowed: false },
      requiredFields: [{ kind: 'flair', label: 'Flair' }],
    };
    expect(validatePolicy(messy, policy, emptyContext()).map((v) => v.code)).toEqual([
      'TITLE_REQUIRED',
      'FORMAT_NOT_ALLOWED',
      'LINKS_NOT_ALLOWED',
      'REQUIRED_FIELD_MISSING',
    ]);
  });
});
