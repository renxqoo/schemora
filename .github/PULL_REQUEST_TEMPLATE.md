## Summary

- What does this PR change and why?

## Checklist

- [ ] Added or updated differential tests (`Ref === AOT`) under `test/conformance/`
- [ ] `bun run build` passes (0 `eval` / 0 `new Function` / browser-safe root / clean `.js` `.d.ts` imports)
- [ ] `bun run check:tsc` and `bun test` pass
- [ ] `bun run test:integration` passes
- [ ] Updated `CHANGELOG.md` (if user-visible)
- [ ] Included before/after benchmark numbers (if performance-related)
