import path from 'node:path';

const escapeContext = (value) => JSON.stringify(value).replaceAll('<', '\\u003c');

/** Resolve every turn against the current registry, never a generated mount. */
export function prepareAgentTurn(hostRoot, sources, session, context, text) {
  const slideId = context?.slideId ?? session.slideId;
  if (session.slideId && slideId !== session.slideId) {
    throw new Error('Start a new conversation when switching decks');
  }
  if (context?.newDeck) throw new Error('Create decks with an explicit source owner before opening the agent');
  const deck = slideId ? sources.deck(slideId) : null;
  if (slideId && !deck) throw new Error(`Deck ${slideId} is not registered`);
  const workspace = deck ? {
    slideId: deck.id,
    source: deck.source,
    sourceRoot: deck.sourceRoot,
    root: deck.root,
    entry: deck.entry,
  } : null;
  const workspaceKey = JSON.stringify({ hostRoot, workspace });
  if (session.workspaceKey !== undefined && session.workspaceKey !== workspaceKey) {
    throw new Error('This conversation belongs to a different source workspace; start a new conversation');
  }
  const systemPromptAppend = [
    'You are Oh My Pi, connected to the OpenSlide browser agent panel.',
    `The shared runtime is ${JSON.stringify(hostRoot)}. Read its AGENTS.md before working.`,
    'Decks belong to independent source repositories, not to the generated host slides/ mounts. Never author, move, or rename generated mounts.',
    'The trusted workspace below gives the canonical entry and its owning source repository. Any slides/<id>/index.tsx reference from the panel is a logical deck reference: resolve it through the host registry, not relative to your working directory.',
    `Resolve ownership with node ${JSON.stringify(path.join(hostRoot, 'scripts/sources.mjs'))} resolve <id> --json before content writes. Create or duplicate decks only through that CLI with an explicit --source owner. Never rename deck directories automatically.`,
    'Keep deck-specific assets and index-aligned presenter notes with the deck. Shared themes, modules, global assets, and fonts stay in infrastructure. Preserve @assets/ imports and use @slide-infra/ for shared modules.',
    `Run dependencies, dev, typecheck, and build commands from ${JSON.stringify(hostRoot)} only. Never install runtime dependencies or SDKs in a content repository. Runtime metadata is in the host node_modules/.open-slide/.`,
    'Read the managed global OpenSlide skills for slide work and the selected theme. Inspector comments use apply-comments. The browser hot-reloads canonical entry edits.',
    'Use the ask tool when answers are needed. Keep replies concise. Tool permissions are handled by the panel; never bypass a denied operation.',
    `<open-slide-workspace>${escapeContext(workspace)}</open-slide-workspace>`,
  ].join('\n');
  const view = context ? {
    pageNumber: context.pageNumber,
    totalPages: context.totalPages,
    slideTitle: context.slideTitle,
    selection: context.selection,
    pendingComments: context.pendingComments,
  } : null;
  return {
    cwd: deck?.root ?? hostRoot,
    writableRoots: deck ? [deck.root, path.join(hostRoot, 'assets')] : [],
    workspaceKey,
    prompt: `${text}\n\n<open-slide-view>${escapeContext(view)}</open-slide-view>`,
    systemPromptAppend,
  };
}
