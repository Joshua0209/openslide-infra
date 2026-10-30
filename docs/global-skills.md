# Managed global OMP skills

The host manages exactly five official OpenSlide skills in the active OMP agent home:

- `create-slide`
- `slide-authoring`, including every nested file under `references/`
- `apply-comments`
- `create-theme`
- `current-slide`

`aside-browser` and every other skill are outside this manager's ownership and are left untouched.

## Source and reproducibility

The installer reads the actual installed `node_modules/@open-slide/core/skills/` tree. It requires the installed package version to have a matching registry resolution in the host `pnpm-lock.yaml`, then hashes each complete official skill tree, the patched package provenance, and all versioned routing amendments under `skills/amendments/`. It does not source or wholesale copy project-local `.agents/skills` files. The upstream skill content and nested references are preserved; only the routing amendment is appended to each generated `SKILL.md`.

`pnpm-lock.yaml` is parsed document-by-document. The installer requires one project document whose `.` importer selects `@open-slide/core`, then checks the installed package version and pnpm-store `patch_hash` directory identity against that importer and its package/patch records.

When changing any routing amendment, increment `skills/amendments/REVISION` in the same change; the manifest also hashes amendment bytes so accidental edits cannot be mistaken for an installed version.

The home-level `.open-slide-skills-manifest.json` is the ownership record. It stores the core version and lockfile integrity/patch hash, aggregate upstream source integrity, routing revision and integrity, and hashes for every installed file and directory in each managed skill. Drift checks compare complete trees, so missing, extra, nested, or edited reference files are detected as well as upstream and routing changes.

## Commands

Run from the infrastructure host:

```sh
node scripts/skills.mjs --check
node scripts/skills.mjs --install
node scripts/skills.mjs --check --if-installed
```

`--check` is read-only and exits nonzero for a missing manifest, outdated upstream/routing material, or any managed-tree drift. `--install` creates the manifest and skills when the five target names are unclaimed, and updates previously managed, unchanged trees after an upstream or routing upgrade.

`--check --if-installed` is for the host's local dev wrapper: it prints a clear skip and exits 0 when the active OMP agent home is absent, or when its skills directory contains none of the five managed names and no ownership manifest exists. If the manifest or any one of the five names is present, drift/ownership failures are enforced rather than skipped. This lets host dev run for users who do not use OMP while still checking a managed workstation install. Builds and typechecking do not invoke the global manager.

If a same-named skill already exists without this manager's ownership manifest, or a managed tree has been edited, the installer refuses to overwrite it. Preserve and replace those conflicts only with an explicit backup request:

```sh
node scripts/skills.mjs --install --backup
```

Conflicting skill directories, and an invalid ownership manifest if present, are moved intact under the active agent home at `open-slide-skill-backups/<timestamp>/`; they are not deleted. A valid managed manifest is refreshed only after installation succeeds. The installer changes only the five named skill directories and its own ownership manifest. Do not use `--backup` as a routine upgrade flag; an unmodified managed install updates in place.

Installer transactions use an exclusive `.open-slide-skills.lock` in the active agent home. A crash can leave a stale lock; it is never removed automatically. Confirm no install is running before manually removing one.

The Node regression suite covers installer ownership/race safety, lockfile provenance, and OMP home resolution:

```sh
node --test tests/skills.test.mjs
```

## Active OMP home

The resolver follows OMP's directory rules (`packages/utils/src/dirs.ts` and `docs/config-usage.md` in [oh-my-pi](https://github.com/can1357/oh-my-pi)):

- `--profile <name>` on this installer takes precedence over environment selection.
- Otherwise `OMP_PROFILE` wins when defined, including an empty value; `PI_PROFILE` is the legacy fallback. Empty, whitespace, or `default` selects the default profile.
- Named profiles use `~/<PI_CONFIG_DIR>/profiles/<name>/agent` and ignore `PI_CODING_AGENT_DIR`.
- The default profile uses `PI_CODING_AGENT_DIR` when set; otherwise it uses `~/<PI_CONFIG_DIR>/agent`, where `PI_CONFIG_DIR` defaults to `.omp`.

Examples:

```sh
node scripts/skills.mjs --check --profile work
node scripts/skills.mjs --install --profile work
OMP_PROFILE=work node scripts/skills.mjs --check
PI_CODING_AGENT_DIR="$HOME/.omp/agent-alt" node scripts/skills.mjs --install
```

## Host routing in installed skills

Each generated skill contains a small, versioned workspace-routing amendment. Instructions resolve the host from `OPENSLIDE_INFRA_HOME` when explicitly set, otherwise `~/openslide-infra`, and read the host `AGENTS.md` before authoring. The amendment sends deck creation, duplication, and edits through `scripts/sources.mjs` and its canonical owner resolution; themes go to host `themes/`; current-slide state comes from host `node_modules/.open-slide/`; and apply-comments scans registered canonical entries. `slide-authoring` distinguishes host `@assets/` and `@slide-infra/` imports from deck-owned `assets/` and non-runtime `references/` without imposing NSLab or Oasis as a default.

For a clean host clone outside the default location, set `OPENSLIDE_INFRA_HOME=/absolute/path/to/openslide-infra` in the OMP session environment; that override is used by the installed workflows, not to change which host package the installer reads.

The host's `npm run dev` wrapper runs `node scripts/skills.mjs --check --if-installed` before starting `open-slide dev --no-skills-check`, skipping only when no managed suite is present and checking drift on managed workstations.
