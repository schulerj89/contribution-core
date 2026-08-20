/**
 * Test-only re-export.
 *
 * The generators live in @contribution/core so there is a single definition of
 * "a structurally valid document and a valid operation for it". A local copy
 * would drift from core's model the first time the schema changed — which is
 * the exact failure mode the conformance fixtures exist to prevent.
 */

export { arbDocument, arbOperationFor, bid, did, mid, structurallyEqual } from '@contribution/core/testing';
