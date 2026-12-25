import { describe, expect, it } from 'vitest';

import indexHtml from '../index.html?raw';

describe('sender-web index.html', (): void => {
  it('has exactly one main landmark containing the app root', (): void => {
    const doc = new DOMParser().parseFromString(indexHtml, 'text/html');
    const mains = doc.querySelectorAll('main');
    const mainLandmarks = doc.querySelectorAll('main, [role="main"]');
    const appRoot = doc.getElementById('app');

    expect(mains).toHaveLength(1);
    expect(mainLandmarks).toHaveLength(1);
    expect(appRoot).not.toBeNull();
    expect(appRoot?.closest('main')).not.toBeNull();
  });
});
