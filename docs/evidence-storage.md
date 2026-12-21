# Private evidence storage adapter

Evidence (receipts, delivery proofs, acknowledgements, and independent review
materials) is private by default. The storage adapter keeps beneficiary personal
data off-chain and out of public URLs: it stores evidence bytes keyed by an
evidence id, never provisions a public bucket, and never hands out an
unauthenticated URL.

The `evidence_metadata` database table stores an evidence id, private object
key, lowercase SHA-256 digest, submitting wallet, creation time, and related
aid record id. It has no public URL or beneficiary personal-data fields. Its
digest check confirms the expected hash format; a matching hash proves that
bytes are unchanged, not that their contents or any related claim are true.

## Purpose

A narrow adapter separates evidence storage from business logic. Payment
verified, delivery reported, acknowledged, and independently verified remain
distinct lifecycle stages recorded against an evidence object; metadata does
not mark any of those stages verified. The adapter only persists and returns
the bytes. Personal data stays private and off-chain. The sha256 digest
recorded with each object proves byte integrity only — it is not a claim of
truth, authenticity, or eligibility.

## Module

`server/evidence-storage.ts`

### `InMemoryEvidenceStorage`

The default, in-memory provider. It implements the `EvidenceDownloadStorage`
port used by `createEvidenceUploadService` and `createEvidenceAccessService`,
plus a private `put`/`get` pair:

- `put(metadata, bytes)` — stores bytes under the evidence id after verifying
  the supplied sha256 matches the bytes. Rejects mismatched digests.
- `get(id)` — returns `{ metadata, bytes }` or `null` when the id is unknown or
  the stored bytes no longer match their digest. Tampered objects are never
  returned.
- `save`, `getMetadata`, `readBytes`, `transitionState` — the storage port used
  by the upload and access services.

### `createInMemoryEvidenceStorage(options)`

```ts
createInMemoryEvidenceStorage({ provider: 'in-memory' });
```

`PrivateEvidenceStorageOptions.provider` selects the storage provider. The
default provider is `in-memory`, intended for tests and local development. Any
other provider (S3, GCS, Azure, on-prem) must implement the same interface and
must not create a public bucket or generate unauthenticated URLs.

### Security properties

- Evidence is private by default; callers are authorized by the surrounding
  service before anything is read or written.
- No public bucket is provisioned and no unauthenticated URL is ever created.
- The storage key never leaves the adapter; download responses contain only
  `{ id, contentType, sizeBytes, sha256, bytes }`.
- Anonymous access is denied before any lookup.

## Stages remain separate

Evidence lifecycle stages are independent of each other and of aid-record
verification:

1. `payment_verified` — payment confirmed against the disbursement record.
2. `delivery_reported` — delivery of aid to the beneficiary reported.
3. `acknowledged` — the beneficiary acknowledged receipt.
4. `independently_verified` — an independent reviewer verified the delivery.

Each stage is recorded as a separate audit event against an evidence id and
does not imply any other stage. Evidence supports the workflow but makes no
finding about truth; it is integrity evidence only.

## Provider configuration

The adapter is wired through dependency injection, so the provider can be
switched without touching business logic:

```ts
import { createInMemoryEvidenceStorage } from './evidence-storage.js';

const storage = createInMemoryEvidenceStorage({ provider: 'in-memory' });
```

To operate with a managed provider, implement `EvidenceDownloadStorage`
(`getMetadata` + `readBytes`) and `EvidenceStorage` (`save` + `transitionState`)
against that provider, then pass it into `createEvidenceUploadService` and
`createEvidenceAccessService` in place of the in-memory adapter. The provider
name and connection settings are supplied through
`PrivateEvidenceStorageOptions`; no provider may create a public bucket or
issue unauthenticated URLs.

## Tests

`tests/evidence-storage.test.ts` covers:

- private put/get round trip with no URL leakage
- digest mismatch rejection on put
- sha256 integrity (matches / tampered / malformed digest)
- lifecycle state transitions (uploaded → available → rejected → deleted)
- denial of anonymous access before any lookup
- bytes returned only to an authorized actor, with no bucket/URL leakage
- the same 404 for unauthorized actors and missing ids
- no release of evidence outside the `available` state
- rejection of unsupported provider names
