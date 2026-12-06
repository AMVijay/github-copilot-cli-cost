# Development

The TypeScript source is `src/github-copilot-cli-cost.mts`. The compiled
`github-copilot-cli-cost.mjs` is used by installed hooks and the footer;
do not edit it directly. Node.js and npm are required to develop the project.
TypeScript is a development dependency, not a runtime dependency.

From the repository root:

```sh
npm ci
npm run check
npm test
```

`npm test` builds before running the tests. Run `npm run build` to build
without testing. `npm run test:package` tests the packed executable using an
isolated global prefix and Copilot home.

## Create a package tarball

```sh
npm ci
npm test
npm pack
```

`npm pack` builds and creates a `.tgz` containing the compiled program,
license, package metadata, and README. Transfer it through an approved
channel; do not copy another user's settings or session state. The README
describes installation from a tarball.
