import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, sep } from 'node:path';
import { type Assert } from '@japa/assert';
import { test } from '@japa/runner';

import { resolvePublicFile } from '#static/public_files';

type FileTreeType = Record<string, string>;

type PublicFileCaseType = {
  urlPath: string;
  expectedRelPath: string | null;
  expectedNoCache: boolean;
};

async function populateDir(rootDir: string, files: FileTreeType): Promise<void> {
  await mkdir(rootDir, { recursive: true });
  for (const [relPath, content] of Object.entries(files)) {
    const fullPath = join(rootDir, relPath);
    await mkdir(dirname(fullPath), { recursive: true });
    await writeFile(fullPath, content, 'utf8');
  }
}

function isInsideDir(candidatePath: string, rootDir: string): boolean {
  return isAbsolute(candidatePath) && candidatePath.startsWith(rootDir + sep);
}

function assertResolvedTable(assert: Assert, publicRoot: string, cases: readonly PublicFileCaseType[]): void {
  for (const entry of cases) {
    const actual = resolvePublicFile(publicRoot, entry.urlPath);
    if (entry.expectedRelPath === null) {
      assert.isNull(actual, `Expected null for ${entry.urlPath}`);
    } else {
      assert.isNotNull(actual, `Expected a resolved file for ${entry.urlPath}`);
      if (actual !== null) {
        assert.isTrue(isAbsolute(actual.path), `Expected an absolute path for ${entry.urlPath}`);
        assert.equal(actual.path, join(publicRoot, entry.expectedRelPath), `Unexpected path for ${entry.urlPath}`);
        assert.equal(actual.noCache, entry.expectedNoCache, `Unexpected noCache flag for ${entry.urlPath}`);
      }
    }
  }
}

test.group('resolvePublicFile', (group): void => {
  let tempBase = '';
  let fullPublicRoot = '';
  let emptyPublicRoot = '';
  let receiverOnlyRoot = '';
  let senderOnlyRoot = '';
  let outsideMarker = '';
  let siblingMarker = '';

  group.setup(async (): Promise<void> => {
    tempBase = await mkdtemp(join(tmpdir(), 'airsong-public-files-'));
    fullPublicRoot = join(tempBase, 'public');
    emptyPublicRoot = join(tempBase, 'empty-public');
    receiverOnlyRoot = join(tempBase, 'receiver-only-public');
    senderOnlyRoot = join(tempBase, 'sender-only-public');
    outsideMarker = join(tempBase, 'secret.txt');
    // Sits in a sibling whose name starts with `public` to catch naive prefix checks that omit a path separator.
    siblingMarker = join(tempBase, 'public-secret', 'leak.txt');

    await writeFile(outsideMarker, 'outside-secret', 'utf8');
    await populateDir(join(tempBase, 'public-secret'), { 'leak.txt': 'sibling-secret' });

    await populateDir(fullPublicRoot, {
      'index.html': '<!doctype html><html><body>receiver</body></html>',
      'sw.js': 'export const sw = 1;',
      'manifest.webmanifest': '{"name":"Airsong"}',
      'hello world.txt': 'hello world',
      '100%.txt': 'percent',
      'docs/café.txt': 'cafe',
      'assets/app-123.js': 'export const app = 1;',
      'assets/nested/chunk.css': 'body {}',
      'send/index.html': '<!doctype html><html><body>sender</body></html>',
      'send/assets/sender-456.js': 'export const sender = 2;',
      'send/assets/nested/worker.js': 'export const worker = 3;',
    });

    await mkdir(emptyPublicRoot, { recursive: true });
    await populateDir(receiverOnlyRoot, {
      'index.html': '<!doctype html><html><body>receiver</body></html>',
      'sw.js': 'export const sw = 1;',
      'send/assets/sender-456.js': 'export const sender = 2;',
    });
    await populateDir(senderOnlyRoot, {
      'sw.js': 'export const sw = 1;',
      'send/index.html': '<!doctype html><html><body>sender</body></html>',
    });
  });

  group.teardown(async (): Promise<void> => {
    if (tempBase.length > 0) {
      await rm(tempBase, { recursive: true, force: true });
    }
  });

  test('resolves regular files inside publicRoot including percent-encoded filenames', ({ assert }): void => {
    const cases: readonly PublicFileCaseType[] = [
      { urlPath: '/index.html', expectedRelPath: 'index.html', expectedNoCache: true },
      { urlPath: '/sw.js', expectedRelPath: 'sw.js', expectedNoCache: true },
      { urlPath: '/manifest.webmanifest', expectedRelPath: 'manifest.webmanifest', expectedNoCache: false },
      { urlPath: '/assets/app-123.js', expectedRelPath: join('assets', 'app-123.js'), expectedNoCache: false },
      {
        urlPath: '/assets/nested/chunk.css',
        expectedRelPath: join('assets', 'nested', 'chunk.css'),
        expectedNoCache: false,
      },
      { urlPath: '/send/index.html', expectedRelPath: join('send', 'index.html'), expectedNoCache: true },
      {
        urlPath: '/send/assets/sender-456.js',
        expectedRelPath: join('send', 'assets', 'sender-456.js'),
        expectedNoCache: false,
      },
      {
        urlPath: '/send/assets/nested/worker.js',
        expectedRelPath: join('send', 'assets', 'nested', 'worker.js'),
        expectedNoCache: false,
      },
      { urlPath: '/hello%20world.txt', expectedRelPath: 'hello world.txt', expectedNoCache: false },
      { urlPath: '/100%25.txt', expectedRelPath: '100%.txt', expectedNoCache: false },
      { urlPath: '/docs/caf%C3%A9.txt', expectedRelPath: join('docs', 'café.txt'), expectedNoCache: false },
      { urlPath: '/assets/../sw.js', expectedRelPath: 'sw.js', expectedNoCache: true },
    ];

    assertResolvedTable(assert, fullPublicRoot, cases);
  });

  test('falls back to the matching app index.html for routes and folders, and null for undecodable paths', ({
    assert,
  }): void => {
    const cases: readonly PublicFileCaseType[] = [
      { urlPath: '/', expectedRelPath: 'index.html', expectedNoCache: true },
      { urlPath: '/r/ABCDEF', expectedRelPath: 'index.html', expectedNoCache: true },
      { urlPath: '/sendx', expectedRelPath: 'index.html', expectedNoCache: true },
      { urlPath: '/docs', expectedRelPath: 'index.html', expectedNoCache: true },
      { urlPath: '/docs/', expectedRelPath: 'index.html', expectedNoCache: true },
      { urlPath: '/%ZZ', expectedRelPath: null, expectedNoCache: false },
      { urlPath: '/r/%E0%A4%A', expectedRelPath: null, expectedNoCache: false },
      { urlPath: '/send', expectedRelPath: join('send', 'index.html'), expectedNoCache: true },
      { urlPath: '/send/', expectedRelPath: join('send', 'index.html'), expectedNoCache: true },
      { urlPath: '/send/room', expectedRelPath: join('send', 'index.html'), expectedNoCache: true },
      { urlPath: '/send/a/b/c', expectedRelPath: join('send', 'index.html'), expectedNoCache: true },
      { urlPath: '/send/%ZZ', expectedRelPath: null, expectedNoCache: false },
      { urlPath: '/send/%E0%A4%A', expectedRelPath: null, expectedNoCache: false },
      { urlPath: '/%73end/room', expectedRelPath: join('send', 'index.html'), expectedNoCache: true },
    ];

    assertResolvedTable(assert, fullPublicRoot, cases);
  });

  test('returns null for missing files under /assets/ or /send/assets/', ({ assert }): void => {
    const cases: readonly PublicFileCaseType[] = [
      { urlPath: '/assets/missing.js', expectedRelPath: null, expectedNoCache: false },
      { urlPath: '/assets/nested/missing.css', expectedRelPath: null, expectedNoCache: false },
      { urlPath: '/send/assets/missing.js', expectedRelPath: null, expectedNoCache: false },
      { urlPath: '/send/assets/nested/missing.css', expectedRelPath: null, expectedNoCache: false },
      { urlPath: '/assets/%ZZ', expectedRelPath: null, expectedNoCache: false },
      { urlPath: '/assets', expectedRelPath: null, expectedNoCache: false },
      { urlPath: '/assets/', expectedRelPath: null, expectedNoCache: false },
      { urlPath: '/assets/nested', expectedRelPath: null, expectedNoCache: false },
      { urlPath: '/send/assets', expectedRelPath: null, expectedNoCache: false },
      { urlPath: '/send/assets/', expectedRelPath: null, expectedNoCache: false },
      { urlPath: '/send/assets/%ZZ', expectedRelPath: null, expectedNoCache: false },
      { urlPath: '/assets%2Fmissing.js%00', expectedRelPath: null, expectedNoCache: false },
    ];

    assertResolvedTable(assert, fullPublicRoot, cases);
  });

  test('returns null when the target app index.html is missing', ({ assert }): void => {
    const emptyCases: readonly PublicFileCaseType[] = [
      { urlPath: '/', expectedRelPath: null, expectedNoCache: false },
      { urlPath: '/r/ABCDEF', expectedRelPath: null, expectedNoCache: false },
      { urlPath: '/send', expectedRelPath: null, expectedNoCache: false },
      { urlPath: '/send/', expectedRelPath: null, expectedNoCache: false },
      { urlPath: '/send/room', expectedRelPath: null, expectedNoCache: false },
    ];
    assertResolvedTable(assert, emptyPublicRoot, emptyCases);

    const receiverOnlyCases: readonly PublicFileCaseType[] = [
      { urlPath: '/', expectedRelPath: 'index.html', expectedNoCache: true },
      {
        urlPath: '/send/assets/sender-456.js',
        expectedRelPath: join('send', 'assets', 'sender-456.js'),
        expectedNoCache: false,
      },
      { urlPath: '/send', expectedRelPath: null, expectedNoCache: false },
      { urlPath: '/send/', expectedRelPath: null, expectedNoCache: false },
      { urlPath: '/send/room', expectedRelPath: null, expectedNoCache: false },
    ];
    assertResolvedTable(assert, receiverOnlyRoot, receiverOnlyCases);

    const senderOnlyCases: readonly PublicFileCaseType[] = [
      { urlPath: '/', expectedRelPath: null, expectedNoCache: false },
      { urlPath: '/r/ABCDEF', expectedRelPath: null, expectedNoCache: false },
      { urlPath: '/sendx', expectedRelPath: null, expectedNoCache: false },
      { urlPath: '/sw.js', expectedRelPath: 'sw.js', expectedNoCache: true },
      { urlPath: '/send/', expectedRelPath: join('send', 'index.html'), expectedNoCache: true },
    ];
    assertResolvedTable(assert, senderOnlyRoot, senderOnlyCases);
  });

  test('never returns a path outside publicRoot for traversal, encoding, backslashes, or NUL bytes', ({
    assert,
  }): void => {
    const traversalPaths: readonly string[] = [
      '/../secret.txt',
      '/../../secret.txt',
      '/send/../../secret.txt',
      '/assets/../../secret.txt',
      '/%2e%2e/secret.txt',
      '/%2E%2E/secret.txt',
      '/..%2fsecret.txt',
      '/%2e%2e%2fsecret.txt',
      '/%252e%252e/secret.txt',
      '/..\\secret.txt',
      '/..%5csecret.txt',
      '/%2e%2e%5csecret.txt',
      '/\\..\\secret.txt',
      '/../public-secret/leak.txt',
      '/%2e%2e/public-secret/leak.txt',
      '/send/%2e%2e/%2e%2e/secret.txt',
      '/../secret.txt%00.html',
      '/index.html%00.txt',
      '/assets/app-123.js%00',
      '/secret.txt\0',
      '/..\0/secret.txt',
    ];

    for (const urlPath of traversalPaths) {
      const actual = resolvePublicFile(fullPublicRoot, urlPath);
      if (actual !== null) {
        assert.isTrue(
          isInsideDir(actual.path, fullPublicRoot),
          `Expected resolved path to stay inside publicRoot for ${urlPath}, received ${actual.path}`,
        );
        assert.notEqual(actual.path, outsideMarker, `Outside marker leaked for ${urlPath}`);
        assert.notEqual(actual.path, siblingMarker, `Sibling marker leaked for ${urlPath}`);
      }
    }
  });

  test('marks index.html, send/index.html, and sw.js as noCache and all other files as cacheable', ({
    assert,
  }): void => {
    const cases: readonly PublicFileCaseType[] = [
      { urlPath: '/', expectedRelPath: 'index.html', expectedNoCache: true },
      { urlPath: '/index.html', expectedRelPath: 'index.html', expectedNoCache: true },
      { urlPath: '/r/ABCDEF', expectedRelPath: 'index.html', expectedNoCache: true },
      { urlPath: '/send', expectedRelPath: join('send', 'index.html'), expectedNoCache: true },
      { urlPath: '/send/', expectedRelPath: join('send', 'index.html'), expectedNoCache: true },
      { urlPath: '/send/index.html', expectedRelPath: join('send', 'index.html'), expectedNoCache: true },
      { urlPath: '/send/room', expectedRelPath: join('send', 'index.html'), expectedNoCache: true },
      { urlPath: '/sw.js', expectedRelPath: 'sw.js', expectedNoCache: true },
      { urlPath: '/manifest.webmanifest', expectedRelPath: 'manifest.webmanifest', expectedNoCache: false },
      { urlPath: '/hello%20world.txt', expectedRelPath: 'hello world.txt', expectedNoCache: false },
      { urlPath: '/assets/app-123.js', expectedRelPath: join('assets', 'app-123.js'), expectedNoCache: false },
      {
        urlPath: '/send/assets/sender-456.js',
        expectedRelPath: join('send', 'assets', 'sender-456.js'),
        expectedNoCache: false,
      },
    ];

    assertResolvedTable(assert, fullPublicRoot, cases);
  });
});
