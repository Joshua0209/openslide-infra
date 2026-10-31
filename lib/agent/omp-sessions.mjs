import { randomUUID } from 'node:crypto';
import { constants, promises as fs } from 'node:fs';
import path from 'node:path';

const TOKEN_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const BINDING_NAME = '.open-slide-workspace.json';
const MAX_BINDING_BYTES = 32 * 1024;

export class OmpSessionError extends Error {
  constructor(message = 'Oh My Pi session reference is invalid or unavailable.') {
    super(message);
    this.name = 'OmpSessionError';
  }
}

function assertWorkspaceKey(workspaceKey) {
  if (typeof workspaceKey !== 'string' || workspaceKey.length === 0 || workspaceKey.length > 16 * 1024) {
    throw new OmpSessionError('Oh My Pi workspace binding is invalid.');
  }
}

async function ensurePrivateRoot(root) {
  await fs.mkdir(root, { recursive: true, mode: 0o700 });
  const info = await fs.lstat(root);
  if (!info.isDirectory() || info.isSymbolicLink()) {
    throw new OmpSessionError('Oh My Pi session storage is unavailable.');
  }
  await fs.chmod(root, 0o700);
}

function tokenDirectory(root, token) {
  if (typeof token !== 'string' || !TOKEN_PATTERN.test(token)) throw new OmpSessionError();
  return path.join(root, token.toLowerCase());
}

export function createOmpSessionStore(hostRoot) {
  const root = path.join(path.resolve(hostRoot), 'node_modules', '.open-slide', 'omp-sessions');

  return Object.freeze({
    async create(workspaceKey) {
      assertWorkspaceKey(workspaceKey);
      await ensurePrivateRoot(root);
      const token = randomUUID();
      const directory = tokenDirectory(root, token);
      await fs.mkdir(directory, { mode: 0o700 });
      let handle;
      try {
        handle = await fs.open(path.join(directory, BINDING_NAME), 'wx', 0o600);
        await handle.writeFile(`${JSON.stringify({ version: 1, workspaceKey })}\n`, 'utf8');
        await handle.sync();
      } catch {
        try {
          await fs.rm(directory, { recursive: true, force: true });
        } catch {
          throw new OmpSessionError('Could not clean up an incomplete Oh My Pi session.');
        }
        throw new OmpSessionError('Could not create a private Oh My Pi session.');
      } finally {
        if (handle) {
          try { await handle.close(); }
          catch { throw new OmpSessionError('Could not close the private Oh My Pi binding file.'); }
        }
      }
      return Object.freeze({ token, directory });
    },

    async resolve(token, workspaceKey) {
      assertWorkspaceKey(workspaceKey);
      const directory = tokenDirectory(root, token);
      let directoryInfo;
      try {
        directoryInfo = await fs.lstat(directory);
      } catch {
        throw new OmpSessionError();
      }
      if (!directoryInfo.isDirectory() || directoryInfo.isSymbolicLink() || (directoryInfo.mode & 0o077) !== 0) {
        throw new OmpSessionError();
      }

      let handle;
      try {
        handle = await fs.open(
          path.join(directory, BINDING_NAME),
          constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0),
        );
        const info = await handle.stat();
        if (!info.isFile() || info.size > MAX_BINDING_BYTES || (info.mode & 0o077) !== 0) {
          throw new OmpSessionError();
        }
        const binding = JSON.parse(await handle.readFile('utf8'));
        if (
          !binding || typeof binding !== 'object' || Array.isArray(binding) ||
          binding.version !== 1 || binding.workspaceKey !== workspaceKey
        ) {
          throw new OmpSessionError('Oh My Pi session belongs to a different workspace.');
        }
      } catch (error) {
        if (error instanceof OmpSessionError) throw error;
        throw new OmpSessionError();
      } finally {
        if (handle) {
          try { await handle.close(); }
          catch { throw new OmpSessionError('Could not close the private Oh My Pi binding file.'); }
        }
      }
      return directory;
    },
    async discard(session) {
      if (!session || typeof session.token !== 'string') return;
      const directory = tokenDirectory(root, session.token);
      if (session.directory !== directory) return;
      let info;
      try {
        info = await fs.lstat(directory);
      } catch (error) {
        if (error?.code === 'ENOENT') return;
        throw new OmpSessionError('Could not clean up an incomplete Oh My Pi session.');
      }
      if (!info.isDirectory() || info.isSymbolicLink()) {
        throw new OmpSessionError('Could not clean up an incomplete Oh My Pi session.');
      }
      try {
        await fs.rm(directory, { recursive: true, force: true });
      } catch {
        throw new OmpSessionError('Could not clean up an incomplete Oh My Pi session.');
      }
    },
  });
}
