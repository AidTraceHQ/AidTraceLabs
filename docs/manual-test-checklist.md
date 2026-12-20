# Manual Test Checklist

- [ ] The favicon loads at `/favicon.svg` with no 404, and the page has `color-scheme` set to `"light dark"`.
- [ ] With `npm run dev`, temporarily throw `new Error('boom')` during `App` render. Check that the page title stays intact and a styled fallback appears without error details or a stack trace. Remove the throw and activate “Reload page” to confirm the app renders normally.

## Skip link (keyboard)

Run `npm run dev`, load the app, and use only the keyboard.

- [ ] Press Tab once from the page body: the "Skip to main content" link becomes visible and focused, and it does not shift the layout.
- [ ] Press Enter: focus moves to the main region, and the next Tab continues inside the main content instead of restarting at the top bar.
- [ ] With keyboard focus elsewhere, the skip link is not visible and does not consume layout space.

## Record form field errors

Run `npm run dev`, connect a wallet with record permissions, and open "Add record".

- [ ] Submit with the recipient name empty. Focus moves to Recipient name, which has `aria-invalid="true"` and an `aria-describedby` pointing to its inline error.
- [ ] Check the same field focus and error association for a whitespace-only recipient, a missing purpose, an amount of `0`, an invalid beneficiary Stellar address, and a 63-character transaction hash. Each error is associated with its corresponding input.
- [ ] Select "Other (enter asset code)" in Asset. Focus moves to the newly displayed Asset code input.
- [ ] Open a record that can be voided and submit the empty reason. Focus moves to Reason for voiding, which has `aria-invalid="true"` and an `aria-describedby` pointing to its inline error.

## Record amounts

- [ ] Run `npm run dev` and filter Public Transparency to one verified record for `1000.5 USDC`. Check that the summary, row, and View dialog all show `1,000.5 USDC`.
- [ ] Check the same grouping in Beneficiary Records and My Activity. Transactions without an amount still show a dash.

## Dialog focus (Add record and record details)

Run `npm run dev` and check both dialogs: "Add record" (New disbursement, signed in as an organization or admin) and the record details dialog. Use only the keyboard unless a step says otherwise. Repeat the checks in Safari if you can.

- [ ] Entry points: "Add record", "View" in the Public Transparency table, "View" in the Beneficiary Records table, and "View record" in My Activity.
- [ ] Open each dialog with Enter or Space, and with a mouse click. Focus moves to the dialog's first control (its close button), and a screen reader announces the dialog's name. Only that button shows a focus outline, not the whole dialog.
- [ ] Tab and Shift+Tab move only through the dialog's controls and wrap at both ends. Pressing Tab 20 times never reaches the top bar, the section tabs, or the page behind. This also holds for a dialog with one control (record details while signed out).
- [ ] In Chrome and Firefox, Tab still moves between the month, day, and year parts of the "Disbursement date" field.
- [ ] While a dialog is open, the header, main content, and footer (the other children of `div.app`) have `inert`, and the dialog is not inside an inert element. `div.app` itself is not made inert, because the dialogs render inside it.
- [ ] Escape closes the dialog.
- [ ] The X button, Cancel (Add record), and a click on the backdrop close the dialog. A click inside the dialog does not. Closing the record details also clears the edit-conflict banner.
- [ ] After any close, focus goes to the "Add record" button or to the record's View button, also on a later ledger page (Next) and after the record was refreshed while the dialog was open (Verify, Save changes). After opening from My Activity, that is the View button in the Public Transparency table.
- [ ] If that button is not on the page (after Confirm void, the ledger reloads at page 1), focus goes to the active section tab.
- [ ] Record details: typing in the edit fields, Save changes, Verify, and Reload latest keep the dialog open and focus inside it. When Reload latest removes its own button, focus moves to the dialog.
- [ ] Add record: values typed before closing are still there after reopening. Publish record saves, shows a disabled "Saving…" button while busy, and closes the dialog.
- [ ] Record submission lock: throttle `/api/records` to a delayed response in DevTools, submit "New disbursement", and verify all form inputs, Cancel, the X close button, backdrop click, and Escape cannot edit or discard the pending submission. Repeat with a failed `/api/records` response (e.g. offline/500) and verify controls re-enable with all entered values preserved for correction.
- [ ] Focus outlines stay visible on dialog controls.
- [ ] After closing, `inert` is removed: the header, filters, and table can be clicked and tabbed to again.
- [ ] Other flows (sign-in, filters, ledger Previous and Next, admin Load more, toasts, and admin tabs) behave as before.

## Touch targets

Run `npm run dev`, open Chrome/Firefox DevTools, set the viewport to 360px wide, and inspect each interactive control with `getBoundingClientRect()`:

- [ ] `.icon-button` — width >= 44px and height >= 44px
- [ ] `.tab` — width >= 44px and height >= 44px (desktop and 360px mobile view)
- [ ] `.text-button` — height >= 24px (table View/Remove buttons)
- [ ] `.sort-button` — height >= 24px (header sort buttons)
- [ ] `.explorer-link` — width >= 24px and height >= 24px
- [ ] Every `<select>` — width >= 24px and height >= 24px

Repeat at desktop width. Record any control that stays below 44px x 44px with the measured size and the reason it cannot be enlarged (layout, breakpoint, or adjacent content).
