# Agent Notes

- `fallow dead-code` reports `.d.ts` imports of `./index.js` as unresolved. These are false positives: TypeScript resolves them to `index.d.ts`. (Checked 2026-12-01 with fallow 2.101.0; re-check after toolchain changes.)
