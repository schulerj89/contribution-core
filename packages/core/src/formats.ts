/**
 * Contribution format plugin contract.
 *
 * A format contributes platform-neutral SEMANTICS only: how to create a block,
 * how to validate it against a policy, how to serialize it. Rendering is
 * registered separately, per platform (see packages/dom for the web renderer
 * registry). That split is what makes the cross-platform story work — a Swift
 * client registers a SwiftUI view against this same contract.
 *
 * Goal: adding `poll` should touch a new format module and one renderer, and
 * nothing in the document model, operation set, sync engine, or composer shell.
 */

import type { Block, ContributionDocument } from './document.js';
import type { CommunityContributionPolicy, PolicyViolation } from './policy.js';

export type FormatType = 'text' | 'image' | 'video' | 'link' | 'poll';

export interface FormatCapabilities {
  /** Whether this format requires an upload to complete before publish. */
  readonly requiresUpload: boolean;
  /** Whether more than one block of this format may appear in a document. */
  readonly allowsMultiple: boolean;
}

export interface ContributionFormat<TBlock extends Block = Block, TInit = unknown> {
  readonly type: FormatType;
  readonly capabilities: FormatCapabilities;

  /** Pure. Ids arrive via `init`; the format never mints them (see ids.ts). */
  createBlock(init: TInit): TBlock;

  /** Pure. Must return identical violations on every platform. */
  validate(block: TBlock, policy: CommunityContributionPolicy): readonly PolicyViolation[];

  /** Pure. Produces the wire representation. */
  serialize(block: TBlock): unknown;

  /** Pure. Throws SchemaError on malformed input rather than guessing. */
  deserialize(raw: unknown): TBlock;

  /** Type guard so the registry can dispatch without casts. */
  matches(block: Block): block is TBlock;
}

export interface FormatRegistry {
  register(format: ContributionFormat): void;
  get(type: FormatType): ContributionFormat | undefined;
  /** Formats actually used by a document — feeds ContributionIntent. */
  usedBy(doc: ContributionDocument): readonly FormatType[];
  list(): readonly ContributionFormat[];
}
