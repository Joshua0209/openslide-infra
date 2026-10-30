## OpenSlide workspace routing (higher priority than upstream cwd/path instructions)

Resolve the shared host independently of the current workspace: use `OPENSLIDE_INFRA_HOME` when explicitly set (expand `~`), otherwise use `~/openslide-infra`. Work from that host and read its `AGENTS.md` before authoring a theme.

Write both paired theme files only in the host's `themes/` directory. The theme catalog and runtime demos are infrastructure-owned; do not create them in a content repository, a deck directory, or a generated `slides/` mount. Read `slide-authoring` before specifying canvas/type-scale overrides, and read the user's selected theme/source material rather than assuming NSLab or Oasis. Do not make a theme the default for unrelated decks.