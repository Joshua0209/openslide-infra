# Local OpenSlide migration

## Approved execution scope

The repository split follows `openslide-refactor-plan.md`, with a subsequent explicit user clarification: one local host, `npm run dev`, a localhost picker containing every deck, no public deployment or new source remotes. The virtual-human project uses local Git at its original root. External publication, CI source fetching, access-control deployment, and new remotes are not execution requirements. Existing source origins are retained as provenance, not new remote operations.

No font substitution was requested after the local-only clarification. Preserve the existing NSLab Aptos resources and Oasis font roles for local visual parity. Local use is not a redistribution license, and future publication requires a separate licensing decision.

## Original ownership and revisions

| Source | Baseline revision / ownership | Original active source |
| --- | --- | --- |
| NSLab | `b8a70a459ed07b4c0c618158d8a658d7c0a3a804`; institutional GitLab sharing origin | Five existing `slides/<id>/index.tsx` entries |
| Resume | `a1398ea7f3dcbc1efd156841e8f3c7bfe94fa0f3`; `git@github.com:Joshua0209/resume.git` | `slides/slides.md`, with `slides/style.css` as visual reference |
| Virtual-human | Original project folder had no Git root or remote; local Git initialized at that root per user clarification | `slides/slides/virtual-human-midterm/index.tsx`, flattened without changing its bytes |

The resume's pre-existing root LaTeX/PDF and `docs/` changes are user-owned and outside the migration. No history is rewritten. The source registry's baseline revisions record extraction provenance; local development reads current canonical working trees. No publication pin is claimed for a modified working tree.

## Picker folder grouping

The picker groups all seven registered decks by their canonical source checkout:

| OpenSlide folder | Source checkout directory | Decks |
| --- | --- | ---: |
| `nslab` | `nslab-sharing/slides/` | 5 |
| `resume` | `resume/slides/` | 1 |
| `virtual-human` | `Virtual-Human-and-Telepresence/slides/` | 1 |

The existing `nslab` folder ID and red icon are preserved. Folder definitions and deck assignments live in `deck-sources.json` under `folders`; `node scripts/sources.mjs mount` regenerates the ignored `slides/.folders.json`. These are picker assignments only: canonical source directories and logical deck IDs remain unchanged. New decks still need an explicit folder assignment; this does not add automatic filesystem synchronization.

The local picker was exercised for all three folders, checking the exact deck IDs shown, and the selected virtual-human folder remained correct after reload.

## Rendered baselines

Ignored screenshots and detailed metadata are retained locally under `.migration/baseline/`. They are verification evidence, not runtime inputs or content committed to infrastructure.

| Deck | Actual pages | Baseline |
| --- | ---: | --- |
| `20260907-workshop` | 21 | `nslab/20260907-workshop-pNN.png` |
| `20261015-group-meeting` | 18 | `nslab/20261015-group-meeting-pNN.png` |
| `20261105-france-cybersec` | 13 | `nslab/20261105-france-cybersec-pNN.png` |
| `agentic-browser-research` | 5 | `nslab/agentic-browser-research-pNN.png` |
| `privacy-meter` | 15 | `nslab/privacy-meter-pNN.png` |
| `virtual-human-midterm` | 3 | `virtual-human/page-NN.png` |
| `resume` | 21 | `resume/page-NN.png`, plus all five active reveal captures |

NSLab's 72 preview pages reached OpenSlide's ready state at 1920 by 1080 and device scale factor 1, with font and image readiness recorded. Their actual viewer totals match source page counts. The virtual-human source and avatar hashes remain identical after flattening. Slidev's active picker confirmed 21 pages, including the image-only screenshot page; the inactive Agenda was excluded.

The resume baseline preserves Q & A before QR/C2PA and Selected Projects, with Asset Management System last. “Four projects” remains unchanged despite three active project-detail pages. The five active reveals are on pages 4, 7 (two), 11, and 19. Twelve pages have speaker-note comments, including the long research/Q&A guidance. DOI and external research links remain links; the cover's email/GitHub text is not silently converted into anchors.

## Extraction provenance

Infrastructure owns the transferred package constraints, pnpm lockfile and patch registration, maintained core patch, shared NSLab components/CSS/themes, canonical design-system artwork and source documents, global artwork, and font resources. The white NSLab logo remains a symlink to canonical design-system artwork. Original Beamer notices, including CC BY-SA provenance, remain with their source files. Original font/license restrictions are not broadened.

The resume's original `slides.md`, `style.css`, inactive drafts, `public/`, and `image/` are classified as non-runtime references under `slides/resume/references/slidev/`. Original tokens, design guidance, and preview are retained verbatim under `slides/resume/references/oasis-design-system/`; no non-slide consumer was found before moving them. Infrastructure contains the only active Oasis slide implementation. Unused artwork, including `tool-screen-4.png`, remains in the archive. Root LaTeX/PDF and `docs/` work was not changed.

## Acceptance evidence

### Automated and source-boundary checks

- A frozen pnpm install applies the maintained core patch. All 42 Node regressions pass: nine core integration checks, 24 source-registry cases, seven managed-skill cases, and two real-process launcher interruption cases.
- Production host library/script line coverage is 84.08%, with tests excluded and the 80% threshold enforced. Vendored runtime patch coverage is not included in that percentage.
- Registered-source typechecking passes for all seven canonical entries using host-owned dependency/type resolution. The explicit compiler file list contains the external entries and no content-local dependency type files.
- The combined build passes after removing the retired content-local installations. It stages real runtime entries/assets, excludes `references/`, produces seven deck chunks, and restores development mounts afterward.
- The production-loader regression compiles and imports the emitted staged virtual registry, loads the registered logical ID, and rejects an unknown ID. Staged entries retain their IDs; local registries do not attribute physical staged copies as source ownership.
- Filesystem and managed-installer security reviews approved the final ownership, containment, symlink, transaction, rollback, and cleanup paths. Integration review approved the staged-ID guard, launcher signals, source-event lifecycle, and final comment-refresh change.

### Routes, HMR, and visual comparison

- All seven decks load from the picker and from a directly entered, reloaded second-page URL in both dev and a separately served copy of the static output: 28 exercised route states. Page counts, current index, font readiness, and displayed image readiness pass. The static copy makes no `/@fs/` requests. NSLab, Oasis, and virtual-human display fonts remain distinct while viewer chrome retains Geist.
- Actual external source edits in all three owners update the displayed second page without changing its URL or active index. Canonical inspector locations remain usable. The temporary edits were reverted and original SHA-256 values restored.
- All 75 existing non-resume pages reached ready state. Sixty-eight screenshots are pixel-identical to the baseline; seven legacy NSLab pages have small logo/image-raster differences, with maximum mean channel delta 0.2845 on a 0–255 scale. No deck content or artwork was rewritten to hide those differences.
- The resume's 21 pages and five additional reveal states were rendered and compared. Normalized visible text, headings, links, and image geometry match the source captures. Layout fixes were checked against the original cover, blockquotes, screenshot containment, and project pages, then independently reviewed. This is a faithful port, not a claim of pixel-identical rendering between Slidev and OpenSlide.

Detailed local evidence: `.migration/verification/routes.json`, `hmr.json`, `non-resume-parity.json`, and `resume/comparison.json`.

### Presenter and exports

- Native Chrome 156, rather than a simulated visibility getter, confirmed `document.visibilityState === 'hidden'` for minimized projection and presenter windows.
- With the projection minimized and the virtual-human avatar request deliberately held, the old resume page remained displayed and the presenter retained its confirmed resume deck. Releasing the image completed handoff with fonts/images ready; the elapsed timer advanced from `00:39` to `00:44` without resetting.
- A minimized presenter completed the 21-page NSLab warmup. Presenter navigation advanced the projection, then a virtual-human → NSLab → Oasis round trip preserved the timer (`01:54` to `01:56`) and restored resume page 2 with its speaker notes.
- Native resume PDF and standalone HTML exports both contain 21 intended pages. The PDF cover was rasterized and visually checked, including its gradient English title. A renderer fix preserves text-clipped gradients while still removing decorative gradients for print.
- The HTML ZIP was opened from an independent static server without the authoring server. All four deck images and local font resources loaded; End navigated to Asset Management System (`21 / 21`). Four active research-link anchors remain links. Notes, inactive Agenda, draft-only material, and workstation paths are not exported.
- The old Slidev PDF attempt produced blank pages even with the installed Chrome executable. It is recorded as a baseline-export limitation, not used as evidence of PDF parity; the source screenshots and successful native OpenSlide exports are the exercised references.

Evidence: `.migration/verification/presenter.json`, `presenter-roundtrip.json`, presenter screenshots, and `exports/`.

### Global OMP workflow and cutover

- Four fresh OMP model sessions, started from infrastructure and each content root, loaded the five global skills and seven reference files, read host metadata, and resolved the active resume page to its canonical owner.
- After the final runtime patch and cutover, 48 native `omp read` invocations again resolved every main skill/reference from the managed global installation across those four roots. Drift rejection was exercised before a managed update; the final drift check passes.
- A disposable deck was created in the explicitly selected resume owner while the command ran from NSLab. A second content root resolved it to the same canonical entry. A native inspector comment persisted there; the global comment workflow applied and removed its marker, and the displayed heading, notes, and comment badge updated without reloading. The probe was explicitly deleted afterward.
- Oasis documentation and its three-page runnable demo load from infrastructure's Themes view. Detailed theme guidance remains opt-in and does not become a default for unrelated decks.
- The five project-scoped OpenSlide suites and corresponding links are removed. NSLab and virtual-human's unrelated Aside skills and the resume's career/mail skills remain. Dev uses the supported `--no-skills-check` path after managed drift validation and does not recreate project copies.
- Content-local runtime package/config/lockfiles, deployment files, dependencies, outputs, and duplicate shared libraries are removed. The virtual-human project remains at its original Git root, with its tools, photos, avatar/project data, credentials exclusions, and three-page deck retained. Resume source archives are deliberately non-runtime.
- The cross-repository plan now belongs to infrastructure documentation. Source history is not rewritten; no public deployment, source fetch automation, or new remote was created.

Evidence: `.migration/verification/omp-fresh-sessions.json`, `omp-discovery-final.json`, `global-skill-workflow.json`, and `comment-hmr-after.json`.

### Remaining constraints

The upstream application bundle still emits Vite's advisory chunk-size warning (about 1.37 MB before gzip). It is not suppressed or treated as a migration failure. Public redistribution, font licensing for a broader audience, remote credentials, and deployment access control remain outside the explicitly local-only scope.

The legacy NSLab stylesheet retains its original Google Fonts import for Inter, STIX Two Text, and JetBrains Mono. Final copied-static checks allow those font hosts, not the original authoring server or filesystem paths; fully offline legacy rendering is not claimed. Aptos and the Oasis font resources remain bundled locally. The final static-route evidence is `.migration/verification/routes-final-static.json`. Reduced-motion resume navigation also reached page 2 with no running animations observed.

A fresh browser and a separate empty-Vite-cache startup both rendered all seven development routes, including the footer hook consumers, with no React hook/context or dependency-identity errors. Evidence is in `fresh-dev.json` and `cold-startup.json` under `.migration/verification/`. Nonfatal React development warnings about script tags and nested thumbnail links remain visible; they were not suppressed.
