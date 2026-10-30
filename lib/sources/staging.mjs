import fs from 'node:fs';
import path from 'node:path';
import {
  createPreparedDirectoryWithOwnership,
  discardPreparedSlides,
  finishSlidesReplacement,
  inspectExistingSlides,
  replaceSlidesTree,
  writeFolderManifest,
} from './mounts.mjs';
import { copyRuntimeDeck } from './content.mjs';
import { writeStageStamp } from './stage-stamp.mjs';

export function stageRegisteredDecks(hostRoot, registry) {
  const canonicalHost = fs.realpathSync.native(hostRoot);
  if (canonicalHost !== path.dirname(registry.manifestPath)) {
    throw new Error('Staging must use its registry host');
  }
  const records = registry.list();
  const state = { records: records.map((record) => ({ ...record, sourceDeckRoot: record.root })) };
  const previousSnapshot = inspectExistingSlides(canonicalHost, state, { allowPhysical: true });
  const { directory: preparedPath, ticket } = createPreparedDirectoryWithOwnership(canonicalHost, 'slides-stage');
  try {
    for (const record of records) {
      copyRuntimeDeck(record.root, path.join(preparedPath, record.id));
    }
    writeFolderManifest(preparedPath, registry.folderManifest());
    writeStageStamp(preparedPath, records);
  } catch (error) {
    try {
      discardPreparedSlides(preparedPath, state, { ownershipTicket: ticket });
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], `Staging failed; the owned temporary tree remains at ${preparedPath}`);
    }
    throw error;
  }
  const replacement = replaceSlidesTree(canonicalHost, preparedPath, state, previousSnapshot);
  finishSlidesReplacement(replacement);
  return records.map((record) => {
    const root = path.join(canonicalHost, 'slides', record.id);
    return {
      ...record,
      root,
      entry: path.join(root, 'index.tsx'),
      assetsRoot: record.assetsRoot ? path.join(root, 'assets') : null,
      mountPath: root,
    };
  });
}
