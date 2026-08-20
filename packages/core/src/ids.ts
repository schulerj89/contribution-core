/**
 * Branded identifier types.
 *
 * Branding is not decoration here: `BlockId` and `MediaId` are both strings at
 * runtime, and passing one where the other is expected is a bug the compiler
 * should catch. Operations carry ids as data (see operations.ts), so a mixed-up
 * id would be persisted, replayed, and synced before anyone noticed.
 */

declare const brand: unique symbol;

type Brand<T, B extends string> = T & { readonly [brand]: B };

export type DocumentId = Brand<string, 'DocumentId'>;
export type BlockId = Brand<string, 'BlockId'>;
export type MediaId = Brand<string, 'MediaId'>;
export type UploadId = Brand<string, 'UploadId'>;
export type DraftId = Brand<string, 'DraftId'>;
export type CommunityId = Brand<string, 'CommunityId'>;

/** Client-generated operation id. The unit of sync idempotency. */
export type OpId = Brand<string, 'OpId'>;

/** Stable per-installation client identifier, used to attribute log entries. */
export type ClientId = Brand<string, 'ClientId'>;

/**
 * Id generation is NOT part of this module.
 *
 * `apply()` must be pure and deterministic so that replaying an operation log
 * twice yields the same document (docs/DOCUMENT-MODEL.md). If ids were minted
 * inside core, replay would diverge. Ids are minted by the caller — the input
 * adapter — and travel inside the operation as data.
 *
 * These casts exist so adapters can brand strings they produced.
 */
export const asBlockId = (value: string): BlockId => value as BlockId;
export const asDocumentId = (value: string): DocumentId => value as DocumentId;
export const asMediaId = (value: string): MediaId => value as MediaId;
export const asUploadId = (value: string): UploadId => value as UploadId;
export const asDraftId = (value: string): DraftId => value as DraftId;
export const asCommunityId = (value: string): CommunityId => value as CommunityId;
export const asOpId = (value: string): OpId => value as OpId;
export const asClientId = (value: string): ClientId => value as ClientId;
