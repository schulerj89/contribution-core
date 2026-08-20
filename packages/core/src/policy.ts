/**
 * Community contribution policy and validation.
 *
 * Validation lives in `core` because it is a pure document → violations
 * function whose results must be byte-identical across platforms. A user must
 * not be blocked on Android and allowed on Web. Policy *fetching* lives in
 * @contribution/community — decisions in core, I/O outside.
 */

import type { BlockId, CommunityId, MediaId } from './ids.js';
import type { ContributionDocument } from './document.js';
import type { FormatType } from './formats.js';

export interface TitleRules {
  readonly required: boolean;
  readonly minLength: number;
  readonly maxLength: number;
}

export interface BodyRules {
  readonly minLength?: number;
  readonly maxLength?: number;
  readonly linksAllowed: boolean;
}

export interface MediaRules {
  readonly maxCount: number;
  readonly maxBytes: number;
  readonly allowedMimeTypes: readonly string[];
  readonly altTextRequired: boolean;
}

export type RequiredFieldKind = 'flair' | 'contentWarning' | 'sourceUrl';

export interface RequiredField {
  readonly kind: RequiredFieldKind;
  readonly label: string;
  /** Closed set of acceptable values, when the field is an enumeration. */
  readonly options?: readonly string[];
}

/** Human-readable rule shown to the user; not machine-enforced. */
export interface CommunityRule {
  readonly id: string;
  readonly title: string;
  readonly description: string;
}

export interface CommunityContributionPolicy {
  readonly communityId: CommunityId;
  readonly allowedFormats: readonly FormatType[];
  readonly titleRules: TitleRules;
  readonly bodyRules: BodyRules;
  readonly media: MediaRules;
  readonly requiredFields: readonly RequiredField[];
  readonly rules: readonly CommunityRule[];
}

export type ViolationCode =
  | 'TITLE_REQUIRED'
  | 'TITLE_TOO_SHORT'
  | 'TITLE_TOO_LONG'
  | 'BODY_TOO_SHORT'
  | 'BODY_TOO_LONG'
  | 'FORMAT_NOT_ALLOWED'
  | 'LINKS_NOT_ALLOWED'
  | 'TOO_MANY_MEDIA'
  | 'MEDIA_TOO_LARGE'
  | 'MEDIA_TYPE_NOT_ALLOWED'
  | 'ALT_TEXT_REQUIRED'
  | 'REQUIRED_FIELD_MISSING'
  | 'UPLOAD_INCOMPLETE';

/**
 * `blocking` distinguishes "cannot publish" from "should fix".
 *
 * Kept as data rather than inferred from the code so a community could, in
 * principle, soften a rule without every client shipping new logic.
 */
export interface PolicyViolation {
  readonly code: ViolationCode;
  readonly message: string;
  readonly blocking: boolean;
  /** Present when the violation is attributable to a specific block. */
  readonly blockId?: BlockId;
  readonly field?: RequiredFieldKind;
}

/** Everything outside the document that validation needs. */
export interface PublishContext {
  readonly title: string | null;
  readonly fieldValues: Readonly<Partial<Record<RequiredFieldKind, string>>>;
  /** Media that has not finished uploading. Blocks publish; see MEDIA-PIPELINE.md. */
  readonly incompleteMediaIds: readonly MediaId[];
  readonly mediaSizes: Readonly<Record<string, { bytes: number; mimeType: string }>>;
}

export type ValidatePolicy = (
  doc: ContributionDocument,
  policy: CommunityContributionPolicy,
  context: PublishContext,
) => readonly PolicyViolation[];
