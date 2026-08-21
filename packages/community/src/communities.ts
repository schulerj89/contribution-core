/**
 * A fixed, seeded set of communities with genuinely varied policies.
 *
 * Deterministic on purpose. A demo that depends on a live ranking model is a
 * demo that fails on stage, and a test cannot assert on candidate ordering that
 * changes between runs.
 *
 * The policies differ in ways that produce DIFFERENT violations for the same
 * draft — text-only, image-only, links banned, flair required, alt text
 * required — because a policy set where everything passes demonstrates nothing.
 */

import { asCommunityId } from '@contribution/core';
import type { CommunityContributionPolicy } from '@contribution/core';
import type { CommunitySummary } from './index.js';

export interface CommunityRecord {
  readonly summary: CommunitySummary;
  readonly policy: CommunityContributionPolicy;
  /** Lowercase terms this community is about. Matched against intent terms. */
  readonly affinities: readonly string[];
  /** Whether the signed-in user is a member. A ranking input, not a gate. */
  readonly member: boolean;
  /** 0..1, recent posting volume. */
  readonly activity: number;
}

const basePolicy = (communityId: string): CommunityContributionPolicy => ({
  communityId: asCommunityId(communityId),
  allowedFormats: ['text', 'image', 'link'],
  titleRules: { required: true, minLength: 5, maxLength: 300 },
  bodyRules: { linksAllowed: true },
  media: {
    maxCount: 4,
    maxBytes: 20 * 1024 * 1024,
    allowedMimeTypes: ['image/png', 'image/jpeg', 'image/gif', 'image/webp'],
    altTextRequired: false,
  },
  requiredFields: [],
  rules: [],
});

const summary = (
  id: string,
  name: string,
  memberCount: number,
  description: string,
): CommunitySummary => ({
  id: asCommunityId(id),
  name,
  memberCount,
  iconUrl: null,
  description,
});

export const COMMUNITIES: readonly CommunityRecord[] = [
  {
    summary: summary('rust', 'r/rust', 312_000, 'Systems programming in Rust.'),
    affinities: ['rust', 'borrow', 'lifetime', 'cargo', 'ownership', 'crate', 'async'],
    member: true,
    activity: 0.9,
    policy: {
      ...basePolicy('rust'),
      titleRules: { required: true, minLength: 8, maxLength: 200 },
      requiredFields: [
        { kind: 'flair', label: 'Post flair', options: ['Question', 'Showcase', 'Discussion'] },
      ],
      rules: [
        { id: 'r1', title: 'Be kind', description: 'No personal attacks or gatekeeping.' },
        { id: 'r2', title: 'Flair your post', description: 'Every post needs a flair.' },
      ],
    },
  },
  {
    summary: summary('typescript', 'r/typescript', 198_000, 'TypeScript, types, and tooling.'),
    affinities: ['typescript', 'types', 'generic', 'tsconfig', 'inference', 'compiler'],
    member: true,
    activity: 0.8,
    policy: {
      ...basePolicy('typescript'),
      bodyRules: { linksAllowed: true, minLength: 40 },
      rules: [{ id: 'r1', title: 'Show your code', description: 'Include a reproduction.' }],
    },
  },
  {
    summary: summary('webdev', 'r/webdev', 2_100_000, 'Everything web development.'),
    affinities: ['web', 'browser', 'css', 'html', 'react', 'frontend', 'editor', 'dom'],
    member: false,
    activity: 1,
    policy: basePolicy('webdev'),
  },
  {
    summary: summary('photography', 'r/photography', 4_500_000, 'Photos and the craft behind them.'),
    affinities: ['photo', 'camera', 'lens', 'portrait', 'landscape', 'exposure'],
    member: false,
    activity: 0.7,
    policy: {
      ...basePolicy('photography'),
      // Image-only, and accessibility is enforced rather than encouraged.
      allowedFormats: ['image'],
      media: { ...basePolicy('photography').media, maxCount: 1, altTextRequired: true },
      rules: [
        { id: 'r1', title: 'Images only', description: 'Text posts belong in the weekly thread.' },
        { id: 'r2', title: 'Describe your image', description: 'Alt text is required.' },
      ],
    },
  },
  {
    summary: summary('writing', 'r/writing', 1_800_000, 'Craft, process, and critique.'),
    affinities: ['writing', 'story', 'draft', 'prose', 'character', 'novel', 'essay'],
    member: true,
    activity: 0.6,
    policy: {
      ...basePolicy('writing'),
      // No links: this community treats them as self-promotion.
      allowedFormats: ['text'],
      bodyRules: { linksAllowed: false, minLength: 200 },
      rules: [
        { id: 'r1', title: 'No self-promotion', description: 'Links are removed automatically.' },
        { id: 'r2', title: 'Substantive posts', description: 'At least 200 characters.' },
      ],
    },
  },
  {
    summary: summary('askprogramming', 'r/AskProgramming', 420_000, 'Programming questions.'),
    affinities: ['question', 'help', 'error', 'debug', 'why', 'problem', 'stuck'],
    member: false,
    activity: 0.75,
    policy: {
      ...basePolicy('askprogramming'),
      titleRules: { required: true, minLength: 15, maxLength: 150 },
      rules: [{ id: 'r1', title: 'Ask a real question', description: 'Titles must be specific.' }],
    },
  },
  {
    summary: summary('performance', 'r/PerformanceEngineering', 47_000, 'Latency, profiling, throughput.'),
    affinities: ['latency', 'performance', 'profiling', 'benchmark', 'frame', 'measure', 'optimize'],
    member: true,
    activity: 0.4,
    policy: {
      ...basePolicy('performance'),
      bodyRules: { linksAllowed: true, minLength: 100 },
      requiredFields: [{ kind: 'sourceUrl', label: 'Source or benchmark link' }],
      rules: [{ id: 'r1', title: 'Show numbers', description: 'Claims need measurements.' }],
    },
  },
  {
    summary: summary('offlinefirst', 'r/offlinefirst', 12_000, 'Local-first and offline-tolerant software.'),
    affinities: ['offline', 'sync', 'crdt', 'local', 'replication', 'conflict', 'indexeddb'],
    member: false,
    activity: 0.3,
    policy: basePolicy('offlinefirst'),
  },
  {
    summary: summary('accessibility', 'r/accessibility', 88_000, 'Accessible design and development.'),
    affinities: ['accessibility', 'screen', 'reader', 'aria', 'contrast', 'keyboard'],
    member: false,
    activity: 0.35,
    policy: {
      ...basePolicy('accessibility'),
      media: { ...basePolicy('accessibility').media, altTextRequired: true },
      rules: [{ id: 'r1', title: 'Alt text required', description: 'Describe every image.' }],
    },
  },
  {
    summary: summary('cooking', 'r/Cooking', 3_900_000, 'Recipes and technique.'),
    affinities: ['recipe', 'cook', 'bake', 'kitchen', 'flavour', 'flavor', 'dinner'],
    member: false,
    activity: 0.9,
    policy: basePolicy('cooking'),
  },
  {
    summary: summary('kayaking', 'r/Kayaking', 61_000, 'Paddling, gear, and rivers.'),
    affinities: ['kayak', 'kayaking', 'paddle', 'river', 'rapids', 'boat'],
    member: false,
    activity: 0.2,
    policy: basePolicy('kayaking'),
  },
  {
    summary: summary('casualconversation', 'r/CasualConversation', 2_400_000, 'Friendly, low-stakes chat.'),
    // Deliberately affinity-free: the fallback when nothing else matches, so
    // the panel is never empty on a blank draft.
    affinities: [],
    member: true,
    activity: 0.5,
    policy: {
      ...basePolicy('casualconversation'),
      titleRules: { required: false, minLength: 0, maxLength: 300 },
    },
  },
];
