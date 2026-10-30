# OpenSlide repository split and resume migration plan

Date: 2026-10-30

Status: implementation record. The user subsequently narrowed execution to a local-only shared host: run `npm run dev` once and browse all decks at localhost. No public deployment, CI publication, or new source remotes are requested. Virtual-human uses local Git at its original project root. Publication-related items below are retained as original design context, not pending execution requirements. See [migration.md](migration.md) for actual provenance, approved scope, and exercised acceptance evidence.

## 1. Target and ownership

`~/openslide-infra` is the infrastructure-only local Git repository created for this implementation. It has no new remote or publication configured.

Keep `~/nslab-sharing` as an NSLab content repository, not as the host. Keep the resume and virtual-human content in their respective repositories. Each content repository uses `slides/<deck-id>/index.tsx`, deck-owned `assets/`, and optional non-runtime `references/`. Speaker notes remain in the deck's `notes` export.

| Owner | Tracked responsibilities |
| --- | --- |
| `openslide-infra` | OpenSlide runtime and dependency lockfile; maintained core patch; source registration and mounting; Vite/TypeScript resolution; themes and theme demos; reusable shared components, CSS, design-system sources, fonts and global assets; build/deployment; managed global OMP skill sources and installer |
| `nslab-sharing` | Existing NSLab deck sources, notes, deck-specific assets, reference documents, and content history |
| `resume` | Converted interview deck, its notes and research screenshots, retained reference material, and all unrelated resume/LaTeX/PDF work |
| `Virtual-Human-and-Telepresence` | Virtual-human deck, notes, demo/avatar assets, and the rest of that project |
| OMP user agent home | Global OpenSlide guidance in `AGENTS.md` and the installed OpenSlide skill suite |

The host can contain infrastructure examples such as theme demos, but no committed presentation decks. Its `slides/` tree, checked-out source repositories, and build output are generated and ignored by Git. Source registrations are infrastructure configuration, not copies of presentation content.

### Shared themes and assets

- Move `themes/`, reusable `components/`, reusable `css/`, canonical NSLab `design-system/` sources, shared `assets/`, and bundled fonts from NSLab into infrastructure. Preserve provenance, upstream notices, and internal asset links.
- Port the resume's reusable Oasis presentation theme into infrastructure rather than importing its Slidev stylesheet unchanged. Preserve the deck's current appearance; do not restyle it as NSLab.
- Choose global asset scope by plausible reuse, not current import count. Institutional logos, fonts, generic icons, and reusable illustrations belong in infrastructure. Talk screenshots, avatar/demo media, dated charts, and the workshop's omp logo stay with their decks.
- Preserve the literal `@assets/<filename>` import form for infrastructure-owned global artwork so OpenSlide's Assets panel can recognize usage.
- A theme being centrally available does not make it mandatory. Decks select their intended theme; NSLab rules must not become global defaults for the resume or unrelated work.
- Inventory any non-slide consumers of `resume/design-system/` before moving or deleting those original files. Extract the shared slide theme without breaking unrelated resume work or creating two divergent runtime theme implementations.

### Intended source layout and route identities

- NSLab remains under `~/nslab-sharing/slides/`, retaining IDs `20260907-workshop`, `20261015-group-meeting`, `20261105-france-cybersec`, `agentic-browser-research`, and `privacy-meter`.
- The converted resume becomes `~/resume/slides/resume/index.tsx`, with assets alongside it.
- Flatten the virtual-human project's current `slides/slides/virtual-human-midterm/` to `~/Virtual-Human-and-Telepresence/slides/virtual-human-midterm/` after checking all references.
- Preserve existing IDs, titles, `createdAt`, theme metadata, page order, and notes for migrated OpenSlide decks. The new resume route is `/s/resume`.
- One local host homepage/deck picker exposes all registered `/s/<id>` routes. Repositories remain independently maintained. The original publication design below is superseded by the local-only scope recorded above.

## 2. Established facts and constraints

- NSLab currently installs `@open-slide/core` 2.2.0 with pnpm. Its presenter/projection pairing and hidden-window preload behavior depend on `patches/@open-slide__core@2.2.0.patch`, its registration in `pnpm-workspace.yaml`, and the lockfile. Move these together.
- OpenSlide currently has one `slidesDir` and discovers direct-child entries, not arbitrary nested content roots.
- Disposable checks already demonstrated linked-deck discovery in the dev registry, source serving, and inclusion in a production build. This is not proof that every editor or HMR operation is safe.
- A disposable invocation of the installed `duplicateSlideDir` helper confirmed that duplicating a directory-symlink deck copies the link and then changes the external original's title. This is a source-modification bug, not a hypothetical concern.
- Global asset-usage and unused scans filter directory entries with `isDirectory()`, which skips directory symlinks. They can miss references from mounted decks.
- Location tagging and custom slide-change handling contain lexical slide-root assumptions. Verify canonical-path behavior instead of assuming symlink support is complete.
- Two NSLab decks import `../../components/NSLabPage`; the theme also documents relative imports into `design-system/`. Those paths must change when reusable infrastructure moves out of the content repository.
- The resume's active source is `~/resume/slides/slides.md`. Its source boundaries indicate 21 active pages; confirm that count against the running Slidev deck before using it as the visual baseline.
- NSLab's existing origin is `git@git.nslab.csie.ntu.edu.tw:joshua0209/sharing.git`; the resume's is `git@github.com:Joshua0209/resume.git`.
- `~/Virtual-Human-and-Telepresence` was not a Git repository when checked. Establish its owning repository and remote before making it a pinned CI source. Do not create an accidental nested repository inside its slide directory.

## 3. Source and runtime interface

Add one infrastructure-owned source registry backed by a single committed `deck-sources.json`. It records repository origins, pinned publication revisions, logical deck IDs, and relative deck directories. The registry resolves canonical paths from ignored `deck-sources.local.json` checkout overrides during development or the CI checkout root during publication.

The same manifest drives development, build staging, and publication. Do not create a separate publication manifest or commit workstation-specific paths.

The registry is the common seam for discovery, authoring, asset scans, current-slide mapping, and build staging. Do not make each tool infer ownership independently from a lexical `slides/` prefix.

### Local authoring

- Mount individual registered deck folders as direct children of the generated infrastructure `slides/` directory. Do not mount entire repositories or their `node_modules`.
- Reject conflicting logical IDs, missing entries, or ambiguous physical ownership before modifying mounts. Use one logical registration per physical deck.
- Resolve a logical ID to the canonical content path before reading or writing. Validate mutations against registered source roots and allowed destinations, including realpaths. Do not allow the entire home directory through Vite as a shortcut.
- Source and deck-local asset edits must write to the owning content repository. Infrastructure's tracked tree must never accumulate authored deck files.
- Make deck creation, duplication, and deletion source-aware. A new or duplicated deck belongs in an explicitly resolved content repository; duplication must produce independent files and leave the original byte-for-byte unchanged. Distinguish removing a host registration from deleting source content, including the UI wording. Do not ship the existing symlink-copy behavior or silently reinterpret destructive actions.
- Keep host folder organization in the host's generated `slides/.folders.json`; it is host metadata, not a reason to move source directories. Store the persistent desired folder assignments in infrastructure configuration so regeneration does not lose them.
- Registering, unregistering, or regenerating mounts must not delete a repository-owned deck or follow an unintended link during cleanup.

### Shared imports and dependencies

- Keep `@assets` rooted at infrastructure's shared assets.
- Add an explicit `@slide-infra/` import namespace for infrastructure-owned shared modules/styles, such as `@slide-infra/components/NSLabPage`. Replace NSLab's cross-directory imports and update theme instructions to use that namespace.
- Implement this resolver in the maintained host integration; `@slide-infra` is proposed, not an alias supported by stock OpenSlide today. Keep `slidesDir` within the supported config contract rather than inventing an unsupported multiple-root field.
- Make runtime and TypeScript resolution agree for external realpaths. Resolve the host-provided `react`, `react-dom`, `@open-slide/core`, and existing `react-router-dom` dependency from the host installation. Avoid duplicate runtime instances and do not require each content repo to install slide dependencies.
- Explicitly include registered external source entries in the host's typecheck/workspace configuration. Verify that all registered sources are checked, rather than trusting a glob over symlinked folders.
- Preserve both existing NSLab canvas styles: legacy `NSLabPage` decks use the scaled 1280 x 720 design; newer theme-based decks use 1920 x 1080 directly. Do not double-scale or redesign them during extraction.
- Keep theme CSS scoped so loading NSLab and Oasis decks in the same process does not alter each other or OpenSlide's chrome.

The host's existing maintained OpenSlide patch is the initial integration point for source-aware editor behavior and resolver fixes. Keep those changes isolated and upstreamable. A plain directory move plus `ln -s` is not sufficient for the full authoring contract.

## 4. Implementation phases

The checklists below preserve the original planning document, not the current task list. Completed local implementation and measured acceptance are recorded in [migration.md](migration.md). Publication-related items are excluded by the approved scope.

### Phase A: Capture baselines and repository ownership

- [ ] Record source revisions and extraction provenance without rewriting existing repository history. Preserve unrelated working-tree changes.
- [ ] Render/export the current NSLab and virtual-human decks; capture representative screenshots, notes, route IDs, asset behavior, and presenter interactions.
- [ ] Run the current Slidev resume and capture every active page and reveal state at a consistent aspect ratio. Record note content, links, fonts, image containment, and PDF behavior.
- [ ] Resolve the virtual-human project's Git root/remote and exclude credentials, `.env`, dependencies, and generated output from its tracked slide setup.
- [ ] Create the new infrastructure repository. Keep its remote private initially; source-repo privacy does not automatically protect a deployed site.

### Phase B: Extract infrastructure and make mounts safe

- [ ] Transfer the runtime package metadata, Node/pnpm constraints, lockfile, core patch and patch registration, configuration, shared theme library, reusable styling/modules, global assets, fonts, and design-system provenance into `openslide-infra`.
- [ ] Preserve the NSLab logo link to its canonical design-system artwork and fix any relative font/image references affected by extraction. Check redistribution rights before expanding the publication audience.
- [ ] Implement source registration, ignored local roots, safe mount generation, stable shared aliases, external-source typechecking, and one host dependency context.
- [ ] Correct source-aware create/duplicate/delete behavior and global asset enumeration. Map external source realpaths back to logical slide IDs for inspector and update handling.
- [ ] Check the host's source-reading/writing changes with an independent security review, especially containment, symlink traversal, mutation destinations, and cleanup.
- [ ] Prove that one host install can render registered external content without content-local `node_modules`.

### Phase C: Globalize OpenSlide skills for OMP

Install the complete official suite, not just one entry file:

- `create-slide`
- `slide-authoring`, including its `references/` tree
- `apply-comments`
- `create-theme`
- `current-slide`

`aside-browser` is not part of OpenSlide's bundled suite and is not part of this migration.

- [ ] Resolve the active OMP user agent home before installation. The default native global destination is `~/.omp/agent/skills/<name>/SKILL.md`; named profiles can relocate the agent home. Prefer this OMP-specific root over installing duplicate suites into multiple global providers.
- [ ] Source the suite from infrastructure's lockfile-resolved `node_modules/@open-slide/core/skills/`, not a floating latest download or a wholesale copy of the current project skills directory.
- [ ] Keep minimal, versioned workspace-routing amendments in infrastructure. Install a reproducible combination of upstream skill files and those amendments, retaining upstream provenance and all nested references.
- [ ] Add infrastructure-owned install/update and drift-check commands. They are new implementation work, not existing OpenSlide CLI features. Manage only the five named skills, preserve unrelated global skills, and never overwrite differing user-owned files silently.
- [ ] Adapt `create-slide` to create content in the owning repo; `create-theme` to write into infrastructure; `apply-comments` to target canonical registered content; `current-slide` to read infrastructure runtime metadata and resolve the owning repo; and `slide-authoring` to distinguish infrastructure themes/shared imports from deck-owned content and assets.
- [ ] Remove the implicit assumption that the current working directory is both content root and runtime root. Read `server.json` and `current.json` from infrastructure's runtime metadata directory; map logical slide IDs through the registry before using their paths.
- [ ] Start fresh OMP sessions from infrastructure and every content root. Verify all five skills resolve from the global installation, their reference files load, and routing works before any source write.
- [ ] Only after those checks, remove the five duplicate project-scoped OpenSlide skill directories and their corresponding links from the affected repositories. Preserve unrelated skills such as `aside-browser`.
- [ ] Replace the host's project-scoped skill-sync workflow with the managed global workflow. Run the supported `open-slide dev --no-skills-check` after workstation skill setup/drift validation so startup does not recreate project copies or repeatedly prompt. Builds and non-OMP runtime users must not depend on an OMP installation.
- [ ] On future core upgrades, update the lockfile, runtime patch, skill-source version, routing amendments, and installed global suite together.

Stock `open-slide sync:skills` copies into the current workspace's `.agents/skills/` and maintains `.claude/skills/` links. It is not a global OMP installer; there is no verified `sync:skills --global` command. The installed 2.2.0 CLI's `--no-skills-check` flag was verified with `dev --help` during planning.

### Phase D: Add global OpenSlide guidance

- [ ] Add a concise, task-conditional OpenSlide section to `~/.omp/agent/AGENTS.md`, preserving all existing global preferences. Use the active agent-home equivalent if implementation is performed under another OMP profile.
- [ ] Put detailed host commands and integration rules in infrastructure's own `AGENTS.md`; global instructions point there rather than duplicating its entire implementation guide.
- [ ] Rewrite affected content-repo instructions so they no longer direct agents to install/start their own OpenSlide runtime or look for project-local OpenSlide skills.

The global section must state:

1. For OpenSlide work, the shared runtime lives at `~/openslide-infra`; content ownership comes from its source registry. These instructions do not apply to unrelated repositories.
2. Read the relevant globally installed OpenSlide skills before creating/editing slides, themes, comments, or presenter notes.
3. Run dependency, dev, typecheck, build, and runtime-metadata operations from infrastructure. Do not initialize or reinstall a slide runtime in a content-only repository.
4. Write deck content, notes, and deck-specific assets in the owning source repository; write reusable themes, shared modules, global artwork, and fonts in infrastructure.
5. Preserve literal `@assets/` imports and use the documented `@slide-infra/` shared-module namespace. Read the selected theme; do not impose NSLab or Oasis on every deck.
6. Resolve source ownership before writes and lifecycle operations. A generated mount path is not an independent copy or a valid destination for newly authored content.
7. Commit each change in the repository that owns it. Global instructions and skill installation are workstation changes; do not accidentally commit home-directory agent files into a content repository.

### Phase E: Migrate existing OpenSlide content

- [ ] Keep all five NSLab deck folders and their references in `nslab-sharing`; update only infrastructure imports and asset paths needed by the split.
- [ ] Register all five NSLab routes in the host. Preserve the legacy wrapper and newer direct-canvas designs rather than normalizing their visual implementations.
- [ ] Flatten/register `virtual-human-midterm`, preserving its three-page content, notes, avatar artwork, and blank demo area. Update its project documentation and any output references affected by the path change.
- [ ] Update local content instructions to identify the shared host and global skill workflow without leaving a second active runtime setup.

### Phase F: Port the resume from Slidev to OpenSlide

Source of truth: `~/resume/slides/slides.md`, with `style.css` as the current visual reference. `interview.md` is a draft, `minimal.md` is a demo, and `dist/` is generated output, not an alternative source.

- [ ] Convert the active source into `~/resume/slides/resume/index.tsx` with a non-empty page array, metadata, design tokens, and index-aligned `notes`.
- [ ] Preserve the source-derived 21-page sequence, including the image-only Privacy Meter page. Keep the commented-out Agenda inactive. Confirm the baseline in Phase A; do not silently add, reorder, or rewrite content.
- [ ] Preserve the existing unusual order: Q & A appears before the QR/C2PA page and the Selected Projects section. The final active page is Asset Management System, not a newly invented closing slide.
- [ ] Port the reusable Oasis theme into infrastructure using current rendered CSS behavior. Its token JSON and CSS overrides differ; copying the JSON alone is not a faithful theme migration. Keep the existing cream/orange/rose/mint treatment and Open Sans, Bitter, and JetBrains Mono roles/fallbacks.
- [ ] Translate Slidev's HTML/utility styling and cover/section layouts into the OpenSlide 1920 x 1080 canvas. Do not import `.slidev-layout` or viewer/print selectors as working OpenSlide CSS.
- [ ] Map all five active `v-click` directives to OpenSlide stepped reveals, preserving sequence and states. Map slide-left transitions and reduced-motion behavior to the target runtime.
- [ ] Preserve all active speaker-note comments as presenter notes, including the longer research/Q&A guidance. Do not display them as body text or treat the inactive Agenda block as notes.
- [ ] Move `pivot-illustration.png` and `tool-screen-1.png` through `tool-screen-3.png` from Slidev `public/` into the resume deck's `assets/` and replace root-absolute image paths with deck-relative imports. Preserve the screenshot page's contain/aspect behavior.
- [ ] Preserve external research/DOI links as clickable links. Provision reusable font resources through infrastructure, with explicit fallbacks and no repeated per-page font registration.
- [ ] Keep draft-only Kademlia material and unresolved draft prompts out of the converted deck. Record, but do not silently correct, the existing “Four projects” wording versus three active project-detail pages.
- [ ] Preserve unused images and draft/reference documents until their ownership is classified; do not promote them into runtime dependencies or delete them just because the main deck does not import them.
- [ ] Leave root resume LaTeX sources, generated resume PDFs, and unrelated resume work untouched. No content redesign is part of this port.

### Phase G: One reproducible build and deployment

- [ ] Finalize publication revisions in the same `deck-sources.json` source manifest. Keep workstation checkout roots in ignored local overrides and credentials outside both files; do not add a second publication registry.
- [ ] Configure CI to fetch the required institutional GitLab and GitHub sources using scoped read-only credentials. Establish the virtual-human remote first. Never commit access tokens or copy `.env`/repository metadata into staging.
- [ ] In CI, materialize real deck directories in the ignored build input tree instead of depending on workstation symlinks. Stage the entry and required runtime assets, not entire repositories, old outputs, or reference archives.
- [ ] Use one frozen pnpm install, the maintained patch, registered-source typecheck, and one OpenSlide static build. Include infrastructure-owned themes, global assets, and shared modules in that build.
- [ ] Publish the generated static site under one entry with working `/s/<id>` navigation and deep-link rewrites. Do not expose the development editor server as the sharing deployment.
- [ ] Choose deployment access explicitly. Combining decks into one static site can make every included deck reachable; private source repos and a hidden deck picker are not access control.
- [ ] A fresh checkout plus registered source access must reproduce the site without any pre-existing `~/...` content paths or content-local dependency installations. Submodules are optional source-pinning machinery, not a substitute for materializing nested deck folders.

### Phase H: Clean cutover

After acceptance, remove the obsolete slide-runtime package/config/lockfiles, runtime deployment files, duplicate shared theme/assets, and slide-specific dependencies from content repositories. Preserve unrelated package managers, build tools, source documents, and project data.

For the resume, remove the retired Slidev runtime and generated Slidev output only after parity. Retain Markdown/CSS only if deliberately classified as non-runtime references; otherwise Git history is the archive. Do not leave a second active entrypoint or scripts that imply Slidev is still supported.

For NSLab, transfer the patch registration and shared library completely; do not leave forwarding modules, compatibility re-exports, or a second host. For virtual-human, remove its old nested OpenSlide project runtime while retaining the actual project and content.

Update all affected instructions, README paths, package commands, theme examples, deployment references, and skill installation guidance. Move this cross-repository plan into infrastructure documentation when that repository becomes its owner. Keep checkpoints and the previous deployment available for rollback until the new site passes acceptance; rollback uses explicit commits/deployment revisions, not parallel permanent runtimes.

## 5. Acceptance and verification

The original acceptance checklist is retained below as design context. Executed checks and evidence are recorded in [migration.md](migration.md); the local static-copy check replaces the deferred CI/publication scenario.

### Repository and source safety

- [ ] Infrastructure has no tracked authored deck sources or deck-specific media; generated mounts/build inputs are ignored. Content sources and their commits remain in their owning repositories.
- [ ] A duplicate creates independent content in the correct source repo, with its own ID. The original source and assets remain unchanged. Keep a regression test for the confirmed write-through bug.
- [ ] Register/unregister/delete and invalid-path cases cannot remove unrelated content or escape registered roots. Exercise these only with disposable fixtures and obtain independent review of filesystem mutations.
- [ ] A global asset used only by an external deck has correct usage attribution and is not classified unused. Keep a regression test for this consumer-visible classification bug.
- [ ] All registered source entries are actually typechecked with the one host installation. There are no missing source types or accidental second React/core/router runtimes.

### Runtime and visual behavior

- [ ] Every registered route loads from the single deck picker and from a direct URL in both dev and the static build, including after a page reload.
- [ ] Inspector edits and deck-local asset operations write to the correct content repo. Shared-theme and global-asset edits write to infrastructure. A diff outside the intended owning paths is a failure.
- [ ] Editing each external source updates the actual displayed page through HMR while preserving the intended active-page state; canonical realpaths still produce usable inspector locations.
- [ ] NSLab pages, virtual-human pages, and all resume pages match their recorded baselines. Verify fonts, images, overflow, clickable links, page numbering, notes, and each resume reveal state on the actual rendered surface.
- [ ] Load decks from different themes in one session and verify no theme/CSS leakage into other decks or viewer chrome.
- [ ] Projection and presenter remain paired across cross-repo deck switches. Test the existing hidden/covered-window preload scenario, image/font readiness, confirmed-deck handoff, and timer continuity. After installing the moved patch, restart/reload the runtime and reopen presenter mode as the current patch instructions require.
- [ ] PDF/HTML export and any previously used presentation export flow still produce the intended pages, notes policy, and assets. No Draft/Agenda/demo pages appear accidentally.

### OMP and clean checkout

- [ ] Fresh OMP sessions in infrastructure and all content roots discover the five global OpenSlide skills and their reference files, without same-named project copies shadowing them.
- [ ] Skill-driven content creation/editing, theme authoring, comment application, and current-slide resolution all route to the correct owner and infrastructure runtime metadata.
- [ ] Global `AGENTS.md` retains the existing preferences, adds only task-conditional OpenSlide guidance, and does not impose slide behavior on unrelated repositories.
- [ ] Infrastructure dev neither creates project-local skill copies nor repeatedly prompts for workspace skill sync; the managed global skill drift check still detects outdated installed skills.
- [ ] A clean CI build succeeds with pinned source access, and the resulting static site works without the original workstation paths.
- [ ] Content repositories no longer retain obsolete OpenSlide/Slidev runtime installs, duplicate infrastructure, or stale authoring/deployment instructions.

Keep permanent tests for the plausible source-mutation, path-containment, asset-classification, and state-transition regressions. Use disposable smoke scenarios and actual rendered comparisons for migration/parity checks; do not add tests that merely assert copied files or source wording. Run narrow checks first, then the full affected host checks, and request independent review before cutover.

## 6. Execution dependencies

```mermaid
flowchart TD
    A[Baselines and source repository ownership] --> B[Infrastructure extraction and safe source interface]
    B --> C[Global OMP skills and instructions]
    C --> D[NSLab content cutover]
    C --> E[Virtual-human content cutover]
    C --> F[Resume Slidev conversion and Oasis theme port]
    D --> G[Combined build and cross-theme verification]
    E --> G
    F --> G
    G --> H[Publish one entry and remove obsolete setups]
```

The three content migrations can proceed independently after the shared source/import and skill contracts are fixed. Assign one integration owner to infrastructure, its shared themes/assets, and its manifests; content work must not independently redefine those contracts.

## 7. Primary references

- [OpenSlide config and direct-child deck organization](https://open-slide.dev/docs/reference/config)
- [OpenSlide static build](https://open-slide.dev/docs/cli/build)
- [OpenSlide dev and the supported skill-check flag](https://open-slide.dev/docs/cli/dev)
- [OpenSlide workspace skill sync](https://open-slide.dev/docs/cli/sync-skills)
- [OMP skill discovery and global skill directories](https://github.com/can1357/oh-my-pi/blob/main/docs/skills.md)

Local planning evidence: the existing package/patch registration; deck and theme import inventories; resume `slides.md`, `style.css`, and asset inventory; repository-origin checks; installed CLI help; and the disposable OpenSlide 2.2.0 mount/duplication probes. Source-derived counts and proposed implementation interfaces are distinguished from exercised runtime behavior above.
