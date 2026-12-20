/** Input validation for funding commitments. See `organization.ts` for the shared rules. */
import {
  readAmount,
  readAsset,
  readBody,
  readNetwork,
  readText,
  succeed,
  type Network,
  type ValidationResult,
} from './organization.js';

export interface FundingInput {
  title: string;
  amountStroops: string;
  asset: string;
  assetIssuer: string | null;
  network: Network;
  note: string;
}

export const FUNDING_FIELDS = [
  'title',
  'amount',
  'asset',
  'assetIssuer',
  'network',
  'note',
] as const;

export function validateFundingInput(body: unknown): ValidationResult<FundingInput> {
  const fields = readBody(body, FUNDING_FIELDS);
  if (!fields.ok) return fields;
  const input = fields.value;

  const title = readText(input.title, 'Title', { max: 160 });
  if (!title.ok) return title;
  const amount = readAmount(input.amount);
  if (!amount.ok) return amount;
  const asset = readAsset(input.asset, input.assetIssuer);
  if (!asset.ok) return asset;
  const network = readNetwork(input.network);
  if (!network.ok) return network;
  const note = readText(input.note, 'Note', { max: 500, optional: true });
  if (!note.ok) return note;

  return succeed({
    title: title.value,
    amountStroops: amount.value,
    asset: asset.value.asset,
    assetIssuer: asset.value.assetIssuer,
    network: network.value,
    note: note.value,
  });
}
