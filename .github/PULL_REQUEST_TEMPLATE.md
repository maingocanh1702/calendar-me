## Summary

<!-- Briefly describe what changed and why. -->

## Linear Tracking

<!-- Use `Closes MNA-XXX` for PRs into `main` so Linear auto-transitions In Review -> Done. -->
Closes MNA-

- **Lane:** `lane:cli` / `lane:harness`
- **Env:** `env:dev` / `env:stg` / `env:prod`

## Changes

- <!-- List key files or logical changes -->

## Verification

- [ ] `npm run typecheck` passes
- [ ] `npm test` passes
- [ ] `npm run build` succeeds
- [ ] Responsive verified (375px / 768px / 1440px) if UI changed
- [ ] Documentation updated (`README.md`, `SETUP.md`, `CHANGELOG.md`) if needed

<!--
Agent PRs: append a valid Linear extension block for Linear Reviews attribution & risk score:
linear:extension JSON example (wrap in HTML comment):
{
  "version": 1,
  "visible": true,
  "plugins": [
    { "plugin": "onBehalfOf", "agent": "codex", "model": "gemini-4-neon-xhigh" },
    {
      "plugin": "riskScore",
      "level": 1,
      "explanations": ["Scoped change verified with unit tests"],
      "areas": [
        { "name": "Verification", "level": 1, "explanation": "typecheck, test, and build passed" },
        { "name": "Rollback", "level": 1, "explanation": "Clean revert on single-worker deploy" }
      ]
    }
  ]
}
-->
