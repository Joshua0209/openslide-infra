## OpenSlide workspace routing (higher priority than upstream cwd/path instructions)

Resolve the shared host independently of the current workspace: use `OPENSLIDE_INFRA_HOME` when explicitly set (expand `~`), otherwise use `~/openslide-infra`. Work from that host and read its `AGENTS.md` before processing comments.

Do not scan a workspace's lexical `slides/` directory. Run `node scripts/sources.mjs list --json` and scan only the registered canonical entries reported there. Before reading or editing a candidate, run `node scripts/sources.mjs resolve <id> --json` and use its canonical `entry`; this excludes generated mounts and unregistered files. If the user names a deck, resolve that id directly. Make every edit in the canonical source, never in host `slides/<id>`.

The source registry is authoritative for which decks are eligible. Preserve the upstream marker procedure and comment behavior after resolving each owner.