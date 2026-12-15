# Release checklist — `opencode-zdr-models`

**Status: 1.0.0 was published to npm on 2026-11-07. Publishing now happens
through the `publish` workflow using npm trusted publishing (OIDC): pushing a
`vX.Y.Z` tag runs the full release gate and publishes directly. No npm token
is stored in this repository or on npm.** Pushing a release tag is the
explicit publish approval by the repository owner.

## Supported runtime

- OpenCode 2.4.5 host (`@opencode/plugin` pinned to exactly `2.5.1`).
- Node.js `>=20` for development, tests, and CI. CI runs Node 20, 22, 24, and
  26.
- The package entry is raw TypeScript (`exports["."] = "./src/index.ts"`). The
  OpenCode 2.2.x plugin host transpiles it. Plain Node cannot import the
  installed package from `node_modules` (`ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`);
  Bun and the OpenCode host can. The CI smoke job imports a copy of the
  installed payload outside `node_modules` to validate the module graph.

## Versioning and tags

- Follow SemVer: `MAJOR.MINOR.PATCH`.
- `1.0.0` is the first release (2026-11-07).
- Tag releases as annotated tags: `vX.Y.Z` (for example `v1.0.0`).
- The tag must match `package.json` `version` exactly. Never move or re-point a
  published tag.
- Tag only after the full checklist below passes on the commit being released.
- Do not tag or publish from a dirty working tree.

## Release checklist

### Pre-release gates

- [ ] Working tree clean (`git status --short` empty) and the release commit is
      on `main`.
- [ ] `npm ci` succeeds from the committed `package-lock.json`.
- [ ] `npm run typecheck` exits 0. Do not release while it fails.
- [ ] `npm test` passes on Node 20, 22, 24, and 26.
- [ ] CI matrix is green, including the `pack + install smoke` job.
- [ ] The npm package's trusted publisher lists this repository and the
      `publish.yml` workflow (npmjs.com → package settings → Trusted
      publishing).
- [ ] `npm pack --dry-run` contains only `package.json`, `README.md`,
      `LICENSE`, and `src/`. Tests, fixtures, lockfiles, and archives must not
      be shipped.
- [ ] `npm audit --omit=dev` has been re-run and the result is recorded below.
- [ ] `CHANGELOG.md` has an entry for the version with the release date.
- [ ] README claims match code and live behavior.
- [ ] No secrets, `node_modules/`, `*.tgz`, or coverage output are tracked.
- [ ] Release approval: pushing the `vX.Y.Z` tag (which triggers the publish
      workflow) is the recorded approval by the repository owner.

### Tag and publish (tag push triggers the publish workflow)

1. Confirm `CHANGELOG.md` has the release date for this version.
2. Commit the release notes.
3. Create the annotated tag:
   `git tag -a vX.Y.Z -m "vX.Y.Z"`
4. Push the tag: `git push origin vX.Y.Z`.
5. The `publish` workflow (`.github/workflows/publish.yml`) verifies the tag
   matches `package.json`, runs the full gate (`npm ci`, typecheck, tests,
   `npm pack --dry-run`), and publishes with npm trusted publishing (OIDC).
   Publishing requires the package's npm trusted publisher to list this
   repository and workflow (`publish.yml`); a mismatch fails the publish.
   Provenance attestations are generated automatically.
6. Create the GitHub release from `CHANGELOG.md`.
7. Never publish with a local shell or a traditional npm token; if OIDC
   publishing fails, fix the trusted-publisher configuration instead of
   falling back to a token.

## Post-publish distribution

- **opencode.im** — submitted 2026-11-07; the API returned `202 pending`
  (editorial review). It also auto-discovers npm packages with the
  `opencode-plugin` keyword.
- **opencode.cafe** — submit at <https://www.opencode.cafe/submit>. The form
  requires a Clerk sign-in, so this is a manual step for the repository owner.
- **awesome-opencode** — add `data/plugins/opencode-zdr-models.yaml` via a pull
  request. Its entry rules require at least 25 stars and a repository at least
  30 days old; the earliest eligible date is 2026-11-30.
- **OpenDock** — no submission needed. Its daily crawl lists public npm packages
  with the `opencode-plugin` keyword.

## Dependency audit (2026-12-14)

Command: `npm audit --omit=dev` on the 1.2.0 tree (`@opencode/plugin@2.4.5`).

```text
17 vulnerabilities (13 moderate, 1 high, 3 critical)
```

All advisories are in the transitive `@opencode/plugin` install tree
(`cross-spawn` 7.0.0–7.1.0 Windows-only command/argument injection — 3
critical; `glob`/`minimatch` moderate; `pacote`/`@npmcli`/sigstore-TUF
paths for the high/moderate remainder). npm reports the fix as
`@opencode/plugin@2.5.1`, outside the exact `2.4.5` pin.

**These advisories are not fixed by this change.** They remain documented
as host-provided runtime risk: the plugin uses only `Plugin.define` from
`@opencode/plugin`, spawns nothing, and the OpenCode host provides the
plugin runtime. `npm audit fix` was not run because it would change the
pinned tree (and the supported OpenCode runtime) without a compatibility
test; the dependabot PR for the 2.5.x bump is tracked separately. Re-run
`npm audit --omit=dev` at every release.

## Dependency audit (2026-12-14, after `npm audit fix --force`)

Commands: `npm audit fix` (no change: every fix required the force path),
then `npm audit fix --force` on the 1.2.0 tree, then `npm audit fix` again
(no further change).

```text
before: 17 vulnerabilities (13 moderate, 1 high, 3 critical)
after:  16 vulnerabilities (15 moderate, 1 high)  — all "No fix available"
```

- **Fixed by the forced bump to `@opencode/plugin@2.5.1`**: all 3 criticals
  (`cross-spawn` 7.0.0–7.1.0 Windows command/argument injection) and the
  `@npmcli`/sigstore paths that depended on them. Functionality on the new
  pin was verified before committing: `tsc --noEmit`, all 64 unit tests
  (including the packed-install/import smoke), and a live fetch/resolve
  smoke against the real Go models API and both docs pages — behavior
  identical to 2.4.5. The CI pack smoke check pins the version string and
  was updated to `2.5.1`.
- **Remaining, no fix available upstream**: `glob` <=14.0.5 and
  `minimatch` 7.0.0–11.0.7 (moderate, denial of service) and `tar` <=8.0.1
  (high, symlink-escape/DoS advisories) — all transitive through
  `@opencode/plugin` → `@opencode/util` → the pacote/npm install stack.
  They are host-provided runtime paths this plugin never exercises (it
  installs nothing and spawns nothing) and cannot be resolved from this
  repository until the upstream dependency tree moves.

## Dependency audit (2026-11-02)

Command: `npm audit --omit=dev` (also `npm audit` for the full tree).

```text
24 moderate severity vulnerabilities
0 high, 0 critical, 0 low, 0 info
```

The install tree is 273 packages (about 201 MB on disk) because
`@opencode/plugin@2.2.5` pulled `@opencode/client`, `@opencode/schema`,
`@opencode/util`, `effect`, and, through `@opencode/util`, the npm
publishing/sigstore stack (`pacote`, `sigstore`, `tuf-js`, `@tufjs/models`,
`make-fetch-happen`, `cacache`, `glob`, `minimatch`, `npm-packlist`, and
related packages). The advisories are transitive and moderate (denial of
service / glob/minimatch and sigstore/TUF paths); most reported "no fix
available" under the pinned 2.2.5 tree.

**These advisories are not fixed by this change.** They are documented as a
host-provided runtime risk: the plugin uses only `Plugin.define` from
`@opencode/plugin`, and the actual OpenCode host provides the plugin runtime.
The dependency is exact-pinned and the lockfile makes the tree reproducible.
`npm audit fix` was not run because it would change the pinned tree without a
compatibility test. Re-run `npm audit --omit=dev` at every release and revisit
when a newer `@opencode/plugin` release updates the transitive stack.

## Cross-repo duplication decision (2026-11-02)

The small cache/TTL/fetch/interval helpers stay **duplicated** between
`opencode-zdr-models` and `opencode-model-pricing` for 1.0.0.

Rationale:

- The duplicated surface is small (cache freshness check, storage get/set,
  fetch fallback, interval setup and cleanup).
- The two plugins have different failure semantics (policy-page completeness
  vs. per-source AA degradation), so premature unification would either leak
  one plugin's policy into the other or add options the other does not need.
- A shared package would add a third versioned artifact, another publish/tag
  path, and another supply-chain surface for a few dozen lines.
- Revisit extraction only if a **third** plugin appears, or if the helpers grow
  past roughly 100 lines or start to diverge in behavior. Until then, keep the
  implementations side-by-side and review both repositories together.

## Shared cross-repo review checklist

Use this for every change to either plugin:

- [ ] `package.json`: exact `@opencode/plugin` pin (`2.5.1`),
      `engines.node >= 20`, `repository`, `author`, `homepage`, `bugs`,
      `publishConfig.access = public`, and a `files` allowlist.
- [ ] `package-lock.json` committed; CI uses `npm ci`; no `node_modules/`,
      `*.tgz`, or coverage output tracked.
- [ ] `tsconfig.json`: `strict`, `noEmit`, `module`/`moduleResolution`
      `NodeNext`, `allowImportingTsExtensions`, `types: ["node"]`,
      `skipLibCheck`; includes `src` and `test`.
- [ ] Scripts: `typecheck` (`tsc --noEmit`), `test` (`node --test test/`), and
      `prepublishOnly` (`npm run typecheck && npm test`).
- [ ] CI: Node 20/22/24/26 matrix, `npm ci`, typecheck, tests,
      `npm pack --dry-run`, and a packed-install smoke job. Publishing runs
      only in the tag-triggered `publish` workflow via npm trusted publishing
      (OIDC); no npm token exists anywhere.
- [ ] `LICENSE` (MIT, 2026), `CHANGELOG.md`, this `RELEASE.md`, and fixture
      provenance under `test/fixtures/README.md`.
- [ ] `NOTICE` for third-party data where required (none in this repository;
      policy fixtures are public OpenCode documentation and are not shipped).
- [ ] `npm audit --omit=dev` recorded; advisories documented, never silently
      claimed as fixed.
- [ ] Tarball contains only `package.json`, `README.md`, `LICENSE`, and `src/`;
      tests/fixtures are excluded.
- [ ] README refresh/caching/install/provider-scope claims match behavior.
- [ ] Version, changelog, and `vX.Y.Z` tag agree; publish approval recorded.
