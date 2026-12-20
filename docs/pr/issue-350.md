# Flag completed milestones that lack required evidence (#350)

## Summary
Reviewers need a documented trigger to prioritize completed milestones missing
required evidence, without unsupported accusations. This adds an explainable
indicator that never labels an organization fraudulent.

## Changes
- `server/risk-missing-milestone-evidence.ts` (new): scoped evaluation that
  triggers only for `completed` milestones with `requiresEvidence` and no link;
  optional evidence does not trigger; explanations state missing documentation;
  `correctMilestone` appends a new version preserving earlier history.
- `tests/risk-missing-milestone-evidence.test.ts` (new): trigger/boundary,
  authorization and append-only correction cases.

## Acceptance criteria
- [x] Trigger only when a completed milestone requires evidence and has no link.
- [x] Optional evidence does not trigger; corrections preserve history.
- [x] Reads/writes are organization-scoped (tested).
- [x] Explanation uses RISK_INDICATOR_NOTICE, never "fraud".

## Validation
`npx vitest run tests/risk-missing-milestone-evidence.test.ts` — not executed
here (dependencies not installed). `npm run check` not run for that reason.

closes #350
