/** Input validation for disbursement records. See `organization.ts` for the shared rules. */
import {
  readAmount,
  readAsset,
  readBoolean,
  readBody,
  readDate,
  readNetwork,
  readStellarAddress,
  readText,
  readTransactionHash,
  succeed,
  type Network,
  type ValidationResult,
} from './organization.js';

export interface DisbursementInput {
  recipient: string;
  recipientAddress: string;
  purpose: string;
  amountStroops: string;
  asset: string;
  assetIssuer: string | null;
  network: Network;
  date: string;
  txHash: string | null;
  note: string;
  recipientConsent: boolean;
}

export const DISBURSEMENT_FIELDS = [
  'recipient',
  'recipientAddress',
  'purpose',
  'amount',
  'asset',
  'assetIssuer',
  'network',
  'date',
  'txHash',
  'note',
  'recipientConsent',
] as const;

export function validateDisbursementInput(body: unknown): ValidationResult<DisbursementInput> {
  const fields = readBody(body, DISBURSEMENT_FIELDS);
  if (!fields.ok) return fields;
  const input = fields.value;

  const recipient = readText(input.recipient, 'Recipient', { max: 160 });
  if (!recipient.ok) return recipient;
  const recipientAddress = readStellarAddress(input.recipientAddress, 'Recipient address');
  if (!recipientAddress.ok) return recipientAddress;
  const purpose = readText(input.purpose, 'Purpose', { max: 240 });
  if (!purpose.ok) return purpose;
  const amount = readAmount(input.amount);
  if (!amount.ok) return amount;
  const asset = readAsset(input.asset, input.assetIssuer);
  if (!asset.ok) return asset;
  const network = readNetwork(input.network);
  if (!network.ok) return network;
  const date = readDate(input.date, 'Disbursement date');
  if (!date.ok) return date;
  const txHash = readTransactionHash(input.txHash);
  if (!txHash.ok) return txHash;
  const note = readText(input.note, 'Note', { max: 500, optional: true });
  if (!note.ok) return note;
  const consent = readBoolean(input.recipientConsent, 'Recipient consent', false);
  if (!consent.ok) return consent;

  return succeed({
    recipient: recipient.value,
    recipientAddress: recipientAddress.value,
    purpose: purpose.value,
    amountStroops: amount.value,
    asset: asset.value.asset,
    assetIssuer: asset.value.assetIssuer,
    network: network.value,
    date: date.value,
    txHash: txHash.value,
    note: note.value,
    recipientConsent: consent.value,
  });
}
