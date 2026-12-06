# Copilot CLI Cost Status Line - Original Plan

Date: 2026-12-05

This is a historical design and release snapshot, not a current status page.
See the [README](../../README.md) for installation, usage, and limitations.

## Goal and scope

Show the current or last prompt's reported AI credits, USD usage value, and
available model information alongside the session total in the Copilot CLI
footer. Use lifecycle hooks and a status-line command rather than an extra
model invocation. Do not treat usage value as an additional invoice charge.

Exclude account-wide reporting, spending enforcement, token-price estimates,
taxes, and subscription allocation.

## Accounting design

GitHub-reported AI credits already account for model-specific pricing:

```text
AIC       = reported nano-AIU / 1,000,000,000
USD usage = reported AIC * 0.01
```

For example, 12.5 AIC corresponds to $0.125 in usage value. Sum unique
attributable records before conversion, use integer arithmetic, and show
small positive amounts as `<$0.001` instead of zero. Included credits may cover
usage, so the displayed amount is not necessarily an extra charge.

Attribute usage using available record and interaction relationships.
Keep unlinked work in session totals and mark uncertain prompt attribution;
do not invent prompt ownership or actual model names. Mark incomplete or
missing usage instead of treating it as zero. Reconcile delayed checkpoints
and duplicate records without losing or double-counting usage.

## Implementation and safeguards

- Implement a TypeScript source compiled to a Node.js executable using built-in
  runtime modules. Use prompt-submitted and agent-stop hooks for bookkeeping
  and a status-line command for display.
- Read the local session event log for usage records and checkpoints. This
  adapter depends on version-specific event formats, not a guaranteed public
  API. A three-second refresh accommodates late completion checkpoints.
- Retain accounting metadata rather than prompt text or transcript copies.
  Bound processing and avoid blocking normal CLI use when data is unavailable.
- Preserve existing settings and hooks; installation and uninstall should
  affect only the utility's configuration and preserve accounting state.

## Validation and release snapshot

Windows hook and footer execution were checked with Copilot CLI 1.0.119 and
1.0.120 and Node.js 24. A real usage export was compared with session totals,
and package tests covered an isolated install and uninstall. macOS, Linux,
other Node.js versions, and non-CLI integrations remain unverified.

The public package is `@amvijay/github-copilot-cli-cost`, licensed Apache-2.0.
As of 2026-12-05, the registry listed `0.0.0-stage`, not the intended `0.1.0`,
and the staged-package CLI list was empty. npm documents `0.0.0-stage` as a
placeholder for a new staged package; the submission's status was uncertain.

Before announcing `0.1.0`, check npm's Staged Packages page, review and approve
the version if present, and verify the published version and executable
metadata. Then test an actual registry install using an isolated npm prefix
and Copilot home. If the stage remains absent, investigate its status rather
than republishing blindly.

## References

- [GitHub Copilot individual billing](https://docs.github.com/en/copilot/concepts/billing-and-usage/individuals/billing)
- [GitHub Copilot organization billing](https://docs.github.com/en/copilot/concepts/billing-and-usage/organizations-and-enterprises/billing)
- [npm staged publishing](https://docs.npmjs.com/staged-publishing)
