import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative, sep } from 'node:path';
import { type Assert } from '@japa/assert';
import { test } from '@japa/runner';

import { copyWebApps } from '../../scripts/copy_web_apps.js';

type FileTreeType = Record<string, string>;

type FailureScenarioType = {
  tempRoot: string;
  receiverFiles: FileTreeType | null;
  senderFiles: FileTreeType | null;
  failingSide: 'receiver' | 'sender';
};

async function populateDir(rootDir: string, files: FileTreeType): Promise<void> {
  await mkdir(rootDir, { recursive: true });
  for (const [relPath, content] of Object.entries(files)) {
    const fullPath = join(rootDir, relPath);
    await mkdir(dirname(fullPath), { recursive: true });
    await writeFile(fullPath, content, 'utf8');
  }
}

async function collectFiles(rootDir: string, currentDir: string, out: FileTreeType): Promise<void> {
  const entries = await readdir(currentDir, { withFileTypes: true });

  for (const entry of entries) {
    const fullPath = join(currentDir, entry.name);
    if (entry.isDirectory()) {
      await collectFiles(rootDir, fullPath, out);
    } else if (entry.isFile()) {
      const normalizedRelPath = relative(rootDir, fullPath).split(sep).join('/');
      out[normalizedRelPath] = await readFile(fullPath, 'utf8');
    }
  }
}

async function snapshotDir(rootDir: string): Promise<FileTreeType> {
  const collected: FileTreeType = {};
  await collectFiles(rootDir, rootDir, collected);

  const sorted: FileTreeType = {};
  for (const key of Object.keys(collected).sort()) {
    const value = collected[key];
    if (value !== undefined) {
      sorted[key] = value;
    }
  }
  return sorted;
}

async function captureRejection(promise: Promise<void>): Promise<Error> {
  try {
    await promise;
  } catch (error: unknown) {
    if (error instanceof Error) {
      return error;
    }
    throw new Error(`Expected rejection with an Error, received ${String(error)}`, { cause: error });
  }
  throw new Error('Expected copyWebApps to reject, but it resolved');
}

function buildExpectedOutput(receiverFiles: FileTreeType, senderFiles: FileTreeType): FileTreeType {
  const expected: FileTreeType = {};
  for (const [relPath, content] of Object.entries(receiverFiles)) {
    expected[relPath] = content;
  }
  for (const [relPath, content] of Object.entries(senderFiles)) {
    expected[`send/${relPath}`] = content;
  }

  const sorted: FileTreeType = {};
  for (const key of Object.keys(expected).sort()) {
    const value = expected[key];
    if (value !== undefined) {
      sorted[key] = value;
    }
  }
  return sorted;
}

async function verifyFailureLeavesPublicUnchanged(assert: Assert, scenario: FailureScenarioType): Promise<void> {
  const receiverDist = join(scenario.tempRoot, 'receiver-dist');
  const senderDist = join(scenario.tempRoot, 'sender-dist');
  const publicDir = join(scenario.tempRoot, 'public');

  if (scenario.receiverFiles !== null) {
    await populateDir(receiverDist, scenario.receiverFiles);
  }
  if (scenario.senderFiles !== null) {
    await populateDir(senderDist, scenario.senderFiles);
  }

  await populateDir(publicDir, {
    'index.html': 'existing receiver',
    'assets/keep.js': 'existing asset',
    'send/index.html': 'existing sender',
  });

  const beforeSnapshot = await snapshotDir(publicDir);
  const error = await captureRejection(copyWebApps({ receiverDist, senderDist, publicDir }));
  const expectedFolder = scenario.failingSide === 'receiver' ? receiverDist : senderDist;
  assert.include(error.message, expectedFolder);

  const afterSnapshot = await snapshotDir(publicDir);
  assert.deepEqual(afterSnapshot, beforeSnapshot);
}

test.group('copyWebApps', (group): void => {
  let tempRoot = '';

  group.each.setup(async (): Promise<void> => {
    tempRoot = await mkdtemp(join(tmpdir(), 'airsong-copy-web-apps-'));
  });

  group.each.teardown(async (): Promise<void> => {
    if (tempRoot.length > 0) {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  test('copies receiverDist to publicDir and senderDist to publicDir/send while removing stale files', async ({
    assert,
  }): Promise<void> => {
    const receiverDist = join(tempRoot, 'receiver-dist');
    const senderDist = join(tempRoot, 'sender-dist');
    const publicDir = join(tempRoot, 'public');

    const receiverFiles: FileTreeType = {
      'index.html': '<html>receiver</html>',
      'sw.js': 'export const sw = 1;',
      'assets/receiver-aaa.js': 'export const receiver = 1;',
      'assets/nested/chunk.css': 'body { color: #000; }',
    };
    const senderFiles: FileTreeType = {
      'index.html': '<html>sender</html>',
      'assets/sender-bbb.js': 'export const sender = 2;',
      'assets/nested/worker.js': 'export const worker = 3;',
    };

    await populateDir(receiverDist, receiverFiles);
    await populateDir(senderDist, senderFiles);
    await populateDir(publicDir, {
      'stale.html': 'old root file',
      'assets/old-receiver.js': 'old receiver asset',
      'send/old-sender.html': 'old sender file',
      'send/assets/old-sender.js': 'old sender asset',
    });

    await copyWebApps({ receiverDist, senderDist, publicDir });

    const actualSnapshot = await snapshotDir(publicDir);
    assert.deepEqual(actualSnapshot, buildExpectedOutput(receiverFiles, senderFiles));
  });

  test('creates publicDir when it does not exist yet', async ({ assert }): Promise<void> => {
    const receiverDist = join(tempRoot, 'receiver-dist');
    const senderDist = join(tempRoot, 'sender-dist');
    const publicDir = join(tempRoot, 'public');

    const receiverFiles: FileTreeType = {
      'index.html': '<html>receiver</html>',
      'assets/app.js': 'export const app = 1;',
    };
    const senderFiles: FileTreeType = {
      'index.html': '<html>sender</html>',
      'assets/sender.js': 'export const sender = 2;',
    };

    await populateDir(receiverDist, receiverFiles);
    await populateDir(senderDist, senderFiles);

    await copyWebApps({ receiverDist, senderDist, publicDir });

    const actualSnapshot = await snapshotDir(publicDir);
    assert.deepEqual(actualSnapshot, buildExpectedOutput(receiverFiles, senderFiles));
  });

  test('rejects and leaves publicDir unchanged when receiverDist is missing', async ({ assert }): Promise<void> => {
    await verifyFailureLeavesPublicUnchanged(assert, {
      tempRoot,
      receiverFiles: null,
      senderFiles: {
        'index.html': '<html>sender</html>',
        'assets/sender.js': 'export const sender = 1;',
      },
      failingSide: 'receiver',
    });
  });

  test('rejects and leaves publicDir unchanged when senderDist is missing', async ({ assert }): Promise<void> => {
    await verifyFailureLeavesPublicUnchanged(assert, {
      tempRoot,
      receiverFiles: {
        'index.html': '<html>receiver</html>',
        'assets/receiver.js': 'export const receiver = 1;',
      },
      senderFiles: null,
      failingSide: 'sender',
    });
  });

  test('rejects and leaves publicDir unchanged when receiverDist has no index.html', async ({
    assert,
  }): Promise<void> => {
    await verifyFailureLeavesPublicUnchanged(assert, {
      tempRoot,
      receiverFiles: {
        'assets/receiver.js': 'export const receiver = 1;',
      },
      senderFiles: {
        'index.html': '<html>sender</html>',
        'assets/sender.js': 'export const sender = 1;',
      },
      failingSide: 'receiver',
    });
  });

  test('rejects and leaves publicDir unchanged when senderDist has no index.html', async ({
    assert,
  }): Promise<void> => {
    await verifyFailureLeavesPublicUnchanged(assert, {
      tempRoot,
      receiverFiles: {
        'index.html': '<html>receiver</html>',
        'assets/receiver.js': 'export const receiver = 1;',
      },
      senderFiles: {
        'assets/sender.js': 'export const sender = 1;',
      },
      failingSide: 'sender',
    });
  });

  test('rejects and leaves publicDir unchanged when receiverDist has its own send/ folder', async ({
    assert,
  }): Promise<void> => {
    await verifyFailureLeavesPublicUnchanged(assert, {
      tempRoot,
      receiverFiles: {
        'index.html': '<html>receiver</html>',
        'assets/receiver.js': 'export const receiver = 1;',
        'send/index.html': '<html>receiver-send</html>',
      },
      senderFiles: {
        'index.html': '<html>sender</html>',
        'assets/sender.js': 'export const sender = 1;',
      },
      failingSide: 'receiver',
    });
  });

  test('rejects and leaves publicDir unchanged when receiverDist has a regular file named send', async ({
    assert,
  }): Promise<void> => {
    await verifyFailureLeavesPublicUnchanged(assert, {
      tempRoot,
      receiverFiles: {
        'index.html': '<html>receiver</html>',
        'assets/receiver.js': 'export const receiver = 1;',
        'send': 'a regular file, not a folder',
      },
      senderFiles: {
        'index.html': '<html>sender</html>',
        'assets/sender.js': 'export const sender = 1;',
      },
      failingSide: 'receiver',
    });
  });

  test('rejects and leaves publicDir unchanged when receiverDist index.html is a folder', async ({
    assert,
  }): Promise<void> => {
    await verifyFailureLeavesPublicUnchanged(assert, {
      tempRoot,
      receiverFiles: {
        'index.html/chunk.js': 'export const chunk = 1;',
        'assets/receiver.js': 'export const receiver = 1;',
      },
      senderFiles: {
        'index.html': '<html>sender</html>',
        'assets/sender.js': 'export const sender = 1;',
      },
      failingSide: 'receiver',
    });
  });
});
