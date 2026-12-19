# Payment recording boundary

AidTrace records payment references and verifies them against Stellar. It is not a wallet,
payment processor, or escrow service.

## What recording does

`POST /api/records` validates and stores the selected network, transaction hash, organization
and recipient wallets, amount, asset, and related accountability details. If a transaction hash
is present, the route asks the existing verifier in `server/stellar-verification.ts` to check it
against that network's Horizon endpoint. Verification reads transaction and payment-operation
data; it does not change the Stellar ledger.

A hash by itself is not proof of payment. `VERIFIED` requires a successful transaction on the
selected network and a single payment operation matching the recorded organization wallet,
recipient wallet, amount, asset, and issuer. Missing or incomplete payment details cannot
produce `VERIFIED`.

## What AidTrace never does

AidTrace does not sign, submit, hold, transfer, or release funds. Payments happen outside the
application using a Stellar wallet. Recording, editing, verifying, and voiding a record only
store or check accountability information; voiding a record does not reverse a payment.

## Boundary test

`tests/payment-recording-boundary.test.ts` exercises record creation and verification with local
storage and Horizon doubles. Its network stub rejects non-GET requests as payment submissions,
and a rejecting Stellar SDK transaction submitter catches direct submissions. The test confirms
that a hash with no matching payment operation remains `mismatch`, not `VERIFIED`, and that no
submission request is made.

For comparison rules, verification outcomes, and operational limits, see
[payment verification](payment-verification.md). For the funding stages a commitment tracks and the
budget controls around them, see
[funding lifecycle and budget controls](funding-lifecycle.md).
