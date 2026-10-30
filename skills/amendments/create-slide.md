## OpenSlide workspace routing (higher priority than upstream cwd/path instructions)

Resolve the shared host independently of the current workspace: use `OPENSLIDE_INFRA_HOME` when explicitly set (expand `~`), otherwise use `~/openslide-infra`. Work from that host and read its `AGENTS.md` before authoring. A content repository is not a slide runtime.

Before creating or editing deck content, use the host source registry. Run `node scripts/sources.mjs list --json` to inspect registered source owners and decks. Ask which registered `source` should own a new deck when the user has not chosen one; never silently default to NSLab, Oasis, or another source. Read the chosen theme from the host's `themes/` directory when one is selected, but do not impose a host theme by default.

For a new deck, run `node scripts/sources.mjs create --source <source> --id <id> --title <title>`, then `node scripts/sources.mjs resolve <id> --json`. For a copy, first resolve the original, then run `node scripts/sources.mjs duplicate <original-id> --source <destination-source> --id <new-id>` and resolve the new id. For an existing deck, run `node scripts/sources.mjs resolve <id> --json` before opening or editing it. Use the returned canonical `entry` path; never edit a generated host `slides/<id>` mount or trust a path inferred from the current workspace.

Create and edit the deck only in the canonical source returned by `resolve`. The registry owns deck identity and source selection; do not create a second copy or register a logical id by writing files directly.