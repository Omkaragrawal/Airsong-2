import { existsSync } from 'node:fs';
import { cp, mkdir, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * Assembles the two built web apps into the server's public/ folder: the receiver (listener) at the root
 * and sender-web under send/. Run from the server's build script before `node ace build`, so the build
 * copies public/ into the production output. Importing this file has no side effect; running it as a
 * script copies apps/receiver/dist and apps/sender-web/dist into apps/server/public.
 */
export type CopyWebAppsOptionsType = {
  readonly receiverDist: string;
  readonly senderDist: string;
  readonly publicDir: string;
};

/** True when `path` is an existing regular file; any stat error (a missing path included) is false. */
async function isRegularFile(path: string): Promise<boolean> {
  try {
    const stats = await stat(path);
    return stats.isFile();
  } catch {
    return false;
  }
}

/** Rejects, naming `dist`, unless it is a build folder with an index.html at its root. */
async function assertAppBuild(dist: string): Promise<void> {
  if (!(await isRegularFile(join(dist, 'index.html')))) {
    throw new Error(`Web app build folder ${dist} is missing or has no index.html.`);
  }
}

/**
 * Builds `publicDir` from the two app builds. Both builds are validated before anything is removed, so a
 * bad or missing build leaves an existing publicDir untouched. publicDir is replaced wholesale, so files
 * from an earlier build never linger.
 */
export async function copyWebApps(options: CopyWebAppsOptionsType): Promise<void> {
  const { receiverDist, senderDist, publicDir } = options;

  await assertAppBuild(receiverDist);
  await assertAppBuild(senderDist);
  // The receiver owns the root, so it must not ship its own `send` entry (file or folder), or it would
  // collide with sender-web, which goes under send/.
  if (existsSync(join(receiverDist, 'send'))) {
    throw new Error(`Receiver build folder ${receiverDist} has its own send entry; refusing to mix the two apps.`);
  }

  await rm(publicDir, { recursive: true, force: true });
  await mkdir(publicDir, { recursive: true });
  await cp(receiverDist, publicDir, { recursive: true });
  await cp(senderDist, join(publicDir, 'send'), { recursive: true });
}

if (import.meta.main) {
  const serverRoot = join(import.meta.dirname, '..');
  const appsRoot = join(serverRoot, '..');
  await copyWebApps({
    receiverDist: join(appsRoot, 'receiver', 'dist'),
    senderDist: join(appsRoot, 'sender-web', 'dist'),
    publicDir: join(serverRoot, 'public'),
  });
  process.stdout.write('copy-web-apps: receiver and sender-web builds copied into apps/server/public.\n');
}
