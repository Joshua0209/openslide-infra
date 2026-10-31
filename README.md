# OpenSlide shared local host

One installation and one localhost deck picker for NSLab, the interview resume, and virtual-human content. Deck sources remain in their own repositories. This setup does not publish a site or create source remotes.

## Run

Requires Node 22.12 or newer and the pinned pnpm version (Corepack).

```sh
cd ~/openslide-infra
corepack pnpm install --frozen-lockfile
npm run dev
```

Open the printed localhost URL. The homepage lists all registered decks; direct routes are `/s/<id>`. Only this host installs OpenSlide, React, and router dependencies. Do not run npm install in a content repository.

## Local checkout roots

The committed `deck-sources.json` stores logical IDs, owners, relative deck paths, original source origins/revisions, and persistent folder assignments. Workstation checkout locations belong only in the ignored `deck-sources.local.json`:

```json
{
  "checkouts": {
    "nslab": "/absolute/path/to/nslab-sharing",
    "resume": "/absolute/path/to/resume",
    "virtual-human": "/absolute/path/to/Virtual-Human-and-Telepresence"
  }
}
```

`node scripts/sources.mjs list --json` lists registered canonical paths. `node scripts/sources.mjs resolve <id> --json` identifies a deck's owner before writing. `npm run sources -- mount` validates all registrations and regenerates ignored direct-child mounts. Do not author new files in the generated `slides/` tree.

Deck content, notes, local assets, and non-runtime `references/` stay with their owner. Shared themes, scoped CSS/modules, canonical design-system sources, artwork, and fonts live here. Use literal `@assets/<filename>` for global artwork and `@slide-infra/` for shared modules. NSLab and Oasis are independent opt-in themes.

## Commands

| Command | Behavior |
| --- | --- |
| `npm run dev` | Validate installed managed OMP skills, generate mounts, and run the local editor without project skill synchronization. |
| `npm run typecheck` | Generate an explicit canonical source file list and typecheck every registered deck using host dependencies. |
| `npm test` | Run disposable-fixture ownership, mutation, asset-attribution, and managed-install regressions. |
| `npm run test:coverage` | Run the Node regression suite with coverage reporting. |
| `npm run build` | Materialize runtime-only deck directories, typecheck, build one static site, and restore development mounts. |
| `npm run preview` | Preview the generated static output locally. |
| `npm run skills:install` | Install the five managed global OMP OpenSlide skills and their nested references. |
| `npm run skills:check` | Check upstream/routing version and installed-file drift without overwriting files. |

Creation and duplication require a resolved source owner. Removing a registration does not delete content. The deck picker labels registration removal and source deletion separately; destructive operations should only be exercised on disposable fixtures while validating the integration.

## Runtime maintenance

The runtime is pinned to `@open-slide/core@2.3.1`, with the five managed global OMP skills refreshed from that package. The upgrade retains canonical source ownership, presenter/projection pairing, and hidden-window preloading.

Keep the core patch, its `pnpm-workspace.yaml` registration, and the pnpm lockfile together. The patch preserves presenter/projection pairing and timer-backed hidden-window preloading, and integrates the host source registry with editing, asset scans, inspector locations, HMR, and canonical metadata. `open-slide.sources.mjs` is its optional host adapter hook; `slidesDir` remains the supported single generated root.

After updating the patch, restart the host, reload projection, and close/reopen presenter mode. Switch decks through the presenter header. The presenter follows projection's confirmed deck and preserves its timer.

## OMP agent panel

`open-slide.config.ts` enables the panel. Open a registered deck and choose **Agent** (or press **A**). `open-slide.sources.mjs` supplies the only configured provider, **Oh My Pi**, through the host-owned `lib/agent/` adapter. Hosts without this explicit adapter still fail closed.

The integration targets the installed `omp/18.14.1`, checks for version 18.14.1 or newer, and probes RPC UI capabilities before reporting connected. It spawns the installed executable using [OMP's RPC UI protocol](https://github.com/can1357/oh-my-pi/blob/v18.14.1/docs/rpc.md), with protocol-v2 framing when supported. It does not import OMP's Bun SDK into Node, install an SDK, or launch the Claude Code/Codex agents. Existing OMP sign-in, model configuration, skills, and context remain available. The **Default** model choice leaves selection to OMP; the other choices select a model endpoint inside OMP, not another coding agent.

Every turn resolves its deck through the registry and starts in the canonical deck directory. Resumed conversations are bound to the logical deck, owner, and canonical paths, including after restarting the host. OpenSlide history stays in host `node_modules/.open-slide/agent-sessions.json`; private OMP conversations stay in its `omp-sessions/` subdirectory. Neither is served through Vite's filesystem routes. Streaming, native questions, permissions, cancellation, and background-work settlement use the existing panel.

OMP runs with `--mode rpc-ui --approval-mode always-ask --no-extensions`. Ambient executable extensions are intentionally disabled; the global OpenSlide skills are not. Native policy normally permits reads and asks before writes or execution, while existing explicit per-tool policies remain authoritative. Leave the panel's auto-approve toggle off for manual decisions. Approved shell, Eval, or delegated-agent work has the user's full authority, not deck-confined access. See [OMP approval modes](https://github.com/can1357/oh-my-pi/blob/v18.14.1/docs/approval-mode.md).

Agent routes accept direct same-origin localhost browser requests and reject forwarded/proxy headers. Missing-Origin requests from trusted local processes remain supported. This is a local development integration, not multi-user authentication or a remote agent service.

Automatic SDK installation, generic blank-deck creation, and directory renaming remain disabled for registered sources. Create decks through `node scripts/sources.mjs create --source <owner> --id <id> --title '<title>'` or the managed global OMP skills. The panel and picker do not offer the ownerless blank-deck shortcut. Existing inspector, notes, duplicate, and unregister flows remain available.

Runtime metadata lives in this host's `node_modules/.open-slide/`, regardless of the content repository from which an OMP session starts. OMP guidance lives in `AGENTS.md` and the managed global skill suite. Non-OMP runtime users do not need OMP installed, and builds never install or check OMP skills.

Shared assets retain original provenance and redistribution restrictions. Local hosting is not a license grant. Public deployment, access control, remote-source credentials, and any required font licensing are deliberately outside the clarified local-host scope.

## Migration verification

See [docs/migration.md](docs/migration.md) for source ownership, preserved archives, actual route/render/HMR/presenter/export checks, global-skill verification, security review, and the local-only scope. The original cross-repository plan is retained at [docs/openslide-refactor-plan.md](docs/openslide-refactor-plan.md).
