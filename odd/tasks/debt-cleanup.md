# Debt cleanup after the main → develop merge

Close the two advisory findings of approved review `review-45feeb09f6c55784` and the
repository lint debt that pi-lens reports, without changing behavior or weakening checks.

## Specs

S1. Verify and, when they are real, correct both advisories of the approved reconciliation
review: (a) `session_shutdown` must reset the MCP bridge exactly like its peer bridges, since
`session_start` already resets it; (b) the fall-through comment block of the RPC domain must
appear once, not twice. Verified real: `session_shutdown` resets 24 bridges and omits
`mcp.reset()`, while `session_start` resets 25 including it.

S2. Fix the 43 blocking findings pi-lens reports across these 14 files, with runtime behavior,
public API shape and existing test expectations otherwise unchanged:

- `extensions/gentle-ai.ts` (12): unused imports, unused type imports, unused functions
  `writeModelConfig`, `profilePinDetailLines`.
- `lib/native-review-cli.ts` (6): unused `dirname` import, unused
  `NATIVE_START_ACTION_VALUES`, unused `decodeSelectedLenses`, `decodeReviewTransaction`,
  `hasCanonicalSelectedLenses`, `hasValidLensesRequired`.
- `lib/windows-session-transport.ts` (13): unused `TransportProtocolError` and
  `encodeAckFrame` imports, unused `validNotification`, two `x as unknown as T` casts with no
  `SAFETY:` comment, nine empty catch blocks flagged `error-swallowing`.
- `lib/path-consent-fence.ts` (2): parameters typed bare `object`.
- `lib/vim-editor-adapter.ts` (1): `x as unknown as T` with no `SAFETY:` comment.
- `lib/desktop-feed.ts` (1): `DesktopFeedTimers.set` returns `unknown`.
- `lib/desktop-rpc-config-watch.ts` (1): a function returns `unknown`.
- `herdr/mods/gentle-chat/ui.js` (1): unused parameter `pq`; `herdr/mods/gentle-inspector/main.js` (1): unused parameter `cx`.
- `tests/desktop-feed.test.ts` (1): unused `ExtensionContext` import.
- `tests/controlled-engineering.test.ts` (1): unused `anchorMessage`.
- `tests/bundled-install.test.ts` (1): empty catch flagged `error-swallowing`.
- `tests/desktop-rpc-usage.test.ts` (1): unused parameter `provider`.
- `tests/desktop-rpc-design.test.ts` (1): unused parameter `options`.

S3. Where a rule demands a domain type or an annotation (`no-unknown-returns`,
`no-bare-object-param`, `require-safety-comment-for-as-unknown-as`, `error-swallowing`),
introduce the minimal honest form at the boundary. Never silence a rule: no disabled rule,
no downgraded severity, no file-level ignore, no `any`, and no cast that hides an unparsed
value. An empty catch stays behavior-identical and records why the error is deliberately
dropped.

S4. Verification: `node scripts/check-types.mjs` reports no new diagnostics; the focused test
files of every touched module pass; the full unit stage shows no failure beyond the known
pre-existing set (feed S15/S2 timing, ambient lens model, stale `gentle-ai` binary without
`review`, voice runtime, `built-web-guard` under the session's `.codegraph` socket).

S5. Dead code is removed only after proving it unreferenced across the repository, including
tests and herdr mods.

## Tasks

| ID | Specs | Route | Surface |
| --- | --- | --- | --- |
| T1 | S1, S3 | writer 1 | `extensions/gentle-desktop-rpc.ts` |
| T2 | S2, S3 | writer 1 | `lib/desktop-feed.ts`, `lib/desktop-rpc-config-watch.ts`, `tests/desktop-feed.test.ts`, `tests/desktop-rpc-usage.test.ts`, `tests/desktop-rpc-design.test.ts` |
| T3 | S2, S5 | writer 2 | `extensions/gentle-ai.ts`, `lib/native-review-cli.ts` |
| T4 | S2, S3, S5 | writer 2 | `lib/windows-session-transport.ts`, `lib/path-consent-fence.ts`, `lib/vim-editor-adapter.ts`, `herdr/mods/gentle-chat/ui.js`, `herdr/mods/gentle-inspector/main.js`, `tests/controlled-engineering.test.ts`, `tests/bundled-install.test.ts` |

## Log

L1 (user, verbatim): "Verifica los advisories y aplica correccines si es necesario, arregla también la deuda"

L2: Both advisories verified real in `extensions/gentle-desktop-rpc.ts`: `session_start`
resets `mcp` (25 resets) while `session_shutdown` resets 24 and omits it; the comment block
above the synchronous bridge outcomes is duplicated verbatim.

L3: pi-lens session cache reports 43 blocking findings in 14 files; every one is pre-existing
on both `develop` and `main` (`git show <ref>:<file>` confirms), so none is a regression of
the merge that `6115a2530` recorded.
