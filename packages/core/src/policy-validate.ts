/**
 * Policy validation. Pure, deterministic, no I/O.
 *
 * Lives in `core` because the RESULT must be byte-identical on Web, iOS, and
 * Android. A user blocked on Android and allowed on Web is a support ticket
 * nobody can reproduce. Policy *fetching* lives in @contribution/community —
 * decisions in core, I/O outside.
 *
 * Violations are returned in a FIXED order (the order of the checks below)
 * rather than the order problems happen to be discovered, so the list a
 * conformance fixture asserts on is stable.
 */

import { documentCharCount } from './blocks.js';
import { isTextBlock } from './document.js';
import type { ContributionDocument } from './document.js';
import type {
  CommunityContributionPolicy,
  PolicyViolation,
  PublishContext,
} from './policy.js';
import { getMark } from './spans.js';

export function validatePolicy(
  doc: ContributionDocument,
  policy: CommunityContributionPolicy,
  context: PublishContext,
): readonly PolicyViolation[] {
  const violations: PolicyViolation[] = [];

  checkTitle(violations, policy, context);
  checkBody(violations, doc, policy);
  checkFormats(violations, doc, policy);
  checkLinks(violations, doc, policy);
  checkMedia(violations, doc, policy, context);
  checkRequiredFields(violations, policy, context);
  checkUploads(violations, doc, context);

  return violations;
}

/** Whether anything here would stop a publish. */
export function isPublishable(violations: readonly PolicyViolation[]): boolean {
  return !violations.some((violation) => violation.blocking);
}

// ---------------------------------------------------------------------------

function checkTitle(
  out: PolicyViolation[],
  policy: CommunityContributionPolicy,
  context: PublishContext,
): void {
  const title = context.title ?? '';
  const { titleRules } = policy;

  if (titleRules.required && title.trim().length === 0) {
    out.push({ code: 'TITLE_REQUIRED', message: 'This community requires a title.', blocking: true });
    // No length complaints about a title that does not exist — one problem, one
    // message, or the checklist reads as three failures for one omission.
    return;
  }
  if (title.length === 0) return;

  if (title.length < titleRules.minLength) {
    out.push({
      code: 'TITLE_TOO_SHORT',
      message: `Title must be at least ${titleRules.minLength} characters.`,
      blocking: true,
    });
  }
  if (title.length > titleRules.maxLength) {
    out.push({
      code: 'TITLE_TOO_LONG',
      message: `Title must be at most ${titleRules.maxLength} characters.`,
      blocking: true,
    });
  }
}

function checkBody(
  out: PolicyViolation[],
  doc: ContributionDocument,
  policy: CommunityContributionPolicy,
): void {
  const length = documentCharCount(doc);
  const { bodyRules } = policy;

  if (bodyRules.minLength !== undefined && length < bodyRules.minLength) {
    out.push({
      code: 'BODY_TOO_SHORT',
      message: `Post must be at least ${bodyRules.minLength} characters.`,
      blocking: true,
    });
  }
  if (bodyRules.maxLength !== undefined && length > bodyRules.maxLength) {
    out.push({
      code: 'BODY_TOO_LONG',
      message: `Post must be at most ${bodyRules.maxLength} characters.`,
      blocking: true,
    });
  }
}

function checkFormats(
  out: PolicyViolation[],
  doc: ContributionDocument,
  policy: CommunityContributionPolicy,
): void {
  const allowsImage = policy.allowedFormats.includes('image');
  const allowsText = policy.allowedFormats.includes('text');
  const allowsPoll = policy.allowedFormats.includes('poll');

  for (const block of doc.blocks) {
    // Checked per concrete type rather than as "everything that is not text".
    // Adding `poll` is what exposed that shortcut: a poll block was reported
    // as a disallowed IMAGE, which is a wrong message and a wrong rule.
    if (block.type === 'media' && !allowsImage) {
      out.push({
        code: 'FORMAT_NOT_ALLOWED',
        message: 'This community does not accept images.',
        blocking: true,
        blockId: block.id,
      });
    }
    if (block.type === 'poll' && !allowsPoll) {
      out.push({
        code: 'FORMAT_NOT_ALLOWED',
        message: 'This community does not accept polls.',
        blocking: true,
        blockId: block.id,
      });
    }
    if (isTextBlock(block) && block.spans.length > 0 && !allowsText) {
      out.push({
        code: 'FORMAT_NOT_ALLOWED',
        message: 'This community does not accept text posts.',
        blocking: true,
        blockId: block.id,
      });
    }
  }
}

function checkLinks(
  out: PolicyViolation[],
  doc: ContributionDocument,
  policy: CommunityContributionPolicy,
): void {
  if (policy.bodyRules.linksAllowed) return;

  for (const block of doc.blocks) {
    if (!isTextBlock(block)) continue;
    if (block.spans.some((span) => getMark(span.marks, 'link'))) {
      out.push({
        code: 'LINKS_NOT_ALLOWED',
        message: 'This community does not allow links.',
        blocking: true,
        blockId: block.id,
      });
    }
  }
}

function checkMedia(
  out: PolicyViolation[],
  doc: ContributionDocument,
  policy: CommunityContributionPolicy,
  context: PublishContext,
): void {
  const mediaBlocks = doc.blocks.filter((block) => block.type === 'media');

  if (mediaBlocks.length > policy.media.maxCount) {
    out.push({
      code: 'TOO_MANY_MEDIA',
      message: `At most ${policy.media.maxCount} attachment(s) allowed.`,
      blocking: true,
    });
  }

  for (const block of mediaBlocks) {
    const info = context.mediaSizes[block.mediaId];

    if (info && info.bytes > policy.media.maxBytes) {
      out.push({
        code: 'MEDIA_TOO_LARGE',
        message: `Attachments must be under ${Math.round(policy.media.maxBytes / 1_048_576)} MB.`,
        blocking: true,
        blockId: block.id,
      });
    }
    if (info && !policy.media.allowedMimeTypes.includes(info.mimeType)) {
      out.push({
        code: 'MEDIA_TYPE_NOT_ALLOWED',
        message: `${info.mimeType} is not accepted here.`,
        blocking: true,
        blockId: block.id,
      });
    }
    if (policy.media.altTextRequired && (block.alt ?? '').trim().length === 0) {
      out.push({
        code: 'ALT_TEXT_REQUIRED',
        message: 'Describe this image for people using screen readers.',
        blocking: true,
        blockId: block.id,
      });
    }
  }
}

function checkRequiredFields(
  out: PolicyViolation[],
  policy: CommunityContributionPolicy,
  context: PublishContext,
): void {
  for (const field of policy.requiredFields) {
    const value = context.fieldValues[field.kind];
    if (value === undefined || value.trim().length === 0) {
      out.push({
        code: 'REQUIRED_FIELD_MISSING',
        message: `${field.label} is required.`,
        blocking: true,
        field: field.kind,
      });
    }
  }
}

function checkUploads(
  out: PolicyViolation[],
  doc: ContributionDocument,
  context: PublishContext,
): void {
  // Publishing is the one place where waiting on the network is correct: the
  // contribution is not real until it is durable (docs/MEDIA-PIPELINE.md).
  const incomplete = new Set<string>(context.incompleteMediaIds);
  for (const block of doc.blocks) {
    if (block.type !== 'media' || !incomplete.has(block.mediaId)) continue;
    out.push({
      code: 'UPLOAD_INCOMPLETE',
      message: 'An attachment is still uploading.',
      blocking: true,
      blockId: block.id,
    });
  }
}
