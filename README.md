# GitHub Copilot CLI Cost

An unofficial tool for GitHub Copilot CLI.

Licensed under the [Apache License 2.0](https://www.apache.org/licenses/LICENSE-2.0).

Shows the current or last prompt's reported AI credits, USD usage value, and
model(s), plus the session total, in the Copilot CLI footer.

**Status:** Experimental. Hook execution and footer output have been checked
on Windows with Copilot CLI 1.0.119 and 1.0.120 and Node.js 24. macOS, Linux,
other Node.js versions, the Copilot desktop app, and IDE sessions have not
been verified.

## Prerequisites

- Copilot CLI with user hooks and `statusLine.command` support.
- Node.js 22 or newer, available to the CLI process. Check `node --version`.
  The declared minimum is Node.js 22; testing so far used Node.js 24.
- npm for package installation. Check `npm --version`.
- PowerShell on Windows; Bash on macOS and Linux for hook execution.
- Permission to modify the user's Copilot settings and hooks.

The installed program has no third-party runtime dependencies and does not
itself require network access. Building the TypeScript source requires the
development dependencies in `package-lock.json`. Copilot prompts used for
verification may consume AI credits.

## Development

The source is `src\github-copilot-cli-cost.mts`; the compiled
`github-copilot-cli-cost.mjs` is used by installed hooks and the footer.
After changing the source, run:

```text
npm ci
npm run check
npm test
```

`npm test` builds the program before running tests. To build without testing,
run `npm run build`. Do not edit the generated `.mjs` file directly. Node.js
and npm are required for development; TypeScript is not required on machines
that only run the compiled tool. `npm run test:package` tests the packaged
executable using an isolated global prefix and Copilot home.

## Package and install on another machine

To create a package tarball on a development machine, run:

```text
npm ci
npm test
npm pack
```

`npm pack` builds and creates a `.tgz` containing the compiled program, license,
package metadata, and this README. Transfer the tarball through an approved
channel; do not copy another user's settings or session state.

On the target machine, replace `<path-to-tarball>` with the transferred file:

```text
npm install -g --ignore-scripts "<path-to-tarball>"
github-copilot-cli-cost install
```

The first command installs the executable; the second explicitly updates
Copilot configuration. No automatic configuration change runs as an npm
install script. Ensure npm's global executable directory is on `PATH`.

Restart Copilot CLI or run `/restart` in the CLI to load the configuration.
In the restarted session, run `/env` to check loaded hooks and submit a
prompt. The custom footer should show `Current` while work is running and
`Last` after the completion checkpoint is recorded. Compare the session AIC
with `/usage`.

After the package is published to npm, it can also be installed by name:

```text
npm install -g @amvijay/github-copilot-cli-cost
github-copilot-cli-cost install
```

The installer records the absolute Node.js executable and program paths. Keep
both in place; if either needs to move, uninstall the configuration before
moving it, then reinstall. It uses `COPILOT_HOME` when set, otherwise the
user's `.copilot` directory. Run install with the same user and Copilot home
as the CLI.

Installation creates `hooks\prompt-cost.json` and
`prompt-cost\installation.json` under Copilot home, and updates
`settings.json` with the footer command and a three-second refresh interval.
The installer refuses to overwrite an existing `prompt-cost.json` hook or
custom footer command, and refuses to install when all hooks are disabled.
Resolve those conflicts before installation; existing custom footers are not
composed automatically.

## Usage and limitations

Example:

```text
Last #1: 12.5 AIC / $0.125 | model | Session: 240 AIC / $2.400 USD usage
```

For GitHub AI-credit billing, reported AIC already reflects model pricing.
**USD usage = AIC × $0.01**; this is not necessarily an additional invoice
charge because included credits may cover it. Legacy billing may display
premium requests instead. Usage with a custom provider may be unavailable.

The tool reads local session `events.jsonl` usage records and writes only
accounting metadata to `prompt-cost\state` under Copilot home. It does not copy
prompt text or send data to a separate service. The event format is
version-specific, not a guaranteed public API; usage attribution can be
partial, especially for unlinked background or subagent work. Figures are
informational, not an authoritative billing statement. Missing model or cost
data may be shown as unavailable. Transcripts over 64 MiB are reported as
unavailable. Footer refresh rereads the transcript every three seconds.

## Troubleshooting

- **No custom footer:** restart the CLI, then check `/statusline` or run
  `/settings footer.showCustom on`. The built-in `Session: ... AIC used`
  indicator is separate.
- **Unavailable or partial:** confirm the session has reported usage, inspect
  `/usage`, and check the limitations above. Do not treat unavailable as zero.
- **Hooks not loaded:** check `/env`, the current user's Copilot home, and
  whether hooks are disabled. Reinstall only after resolving conflicts.
- **Existing command or hook:** preserve the existing configuration; the
  installer intentionally stops rather than replacing it.

## Uninstall

Using the same user and Copilot home, remove configuration before uninstalling
the npm package:

```text
github-copilot-cli-cost uninstall
npm uninstall -g @amvijay/github-copilot-cli-cost
```

Restart the CLI. Uninstall removes the tool's hook and restores the affected
footer settings, preserving unrelated settings. It retains accounting state.
If the hook or footer command changed since installation, uninstall stops
rather than overwriting the change; resolve it manually before removing the
npm package.

For a source-directory installation, run `node github-copilot-cli-cost.mjs uninstall` from
that directory instead; no global package needs to be removed.
