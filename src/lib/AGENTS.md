- Manual corrections append before/after copies to optional append-only `ledger.journal` atomically; `interest` (manual non-PEA/CTO supports) raises support value only, never cash or external flow.
- Targets change only via src/lib/target-change.ts (explicit form, 100 % check, backup, append-only `wealth.targetHistory` / ETF `portfolio.targets`); business-guards keep ordinary writes frozen. AV curve series (src/lib/av-series.ts) are additive; PEA/CTO/Global reconstruction stays untouched.

- Automatic registry valuations store the optional quote provider and retrieval time; older quote valuations without it are labelled as unrecorded, never back-filled, so the source shown is always the one actually used.
