import { afterEach, describe, expect, it, vi } from 'vitest';

import { isSharingSupported, sharingSupportNote } from '../src/support.js';

type UaBrandType = {
  brand: string;
  version: string;
};

type FakeMediaDevicesType = {
  getDisplayMedia?: () => Promise<MediaStream>;
};

const DESKTOP_FIREFOX_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:130.0) Gecko/20100101 Firefox/130.0';
const DESKTOP_SAFARI_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15';
const DESKTOP_CHROME_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';
const DESKTOP_EDGE_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36 Edg/130.0.0.0';

const originalMediaDevices = Object.getOwnPropertyDescriptor(navigator, 'mediaDevices');
const originalUserAgentData = Object.getOwnPropertyDescriptor(navigator, 'userAgentData');
const originalUserAgent = Object.getOwnPropertyDescriptor(navigator, 'userAgent');

function setMediaDevices(value: FakeMediaDevicesType | undefined): void {
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    writable: true,
    value,
  });
}

function setUserAgentData(value: { brands: UaBrandType[] } | undefined): void {
  if (value === undefined) {
    Reflect.deleteProperty(navigator, 'userAgentData');
    return;
  }
  Object.defineProperty(navigator, 'userAgentData', {
    configurable: true,
    writable: true,
    value,
  });
}

function setUserAgent(value: string): void {
  Object.defineProperty(navigator, 'userAgent', {
    configurable: true,
    writable: true,
    value,
  });
}

function restoreNavigatorProperty(key: string, descriptor: PropertyDescriptor | undefined): void {
  if (descriptor === undefined) {
    Reflect.deleteProperty(navigator, key);
    return;
  }
  Object.defineProperty(navigator, key, descriptor);
}

function assertFallbackNoteForUserAgent(userAgent: string, expectNote: boolean): void {
  setMediaDevices({ getDisplayMedia: vi.fn<() => Promise<MediaStream>>() });
  setUserAgentData(undefined);
  setUserAgent(userAgent);

  const note = sharingSupportNote();
  if (expectNote) {
    expect(note).not.toBeNull();
    expect(note?.trim().length ?? 0).toBeGreaterThan(0);
    return;
  }
  expect(note).toBeNull();
}

describe('support detection', (): void => {
  afterEach((): void => {
    restoreNavigatorProperty('mediaDevices', originalMediaDevices);
    restoreNavigatorProperty('userAgentData', originalUserAgentData);
    restoreNavigatorProperty('userAgent', originalUserAgent);
    vi.restoreAllMocks();
  });

  it('reports sharing as supported only when mediaDevices.getDisplayMedia is a function', (): void => {
    setMediaDevices(undefined);
    expect(isSharingSupported()).toBe(false);

    setMediaDevices({});
    expect(isSharingSupported()).toBe(false);

    setMediaDevices({ getDisplayMedia: vi.fn<() => Promise<MediaStream>>() });
    expect(isSharingSupported()).toBe(true);
  });

  it('returns an unsupported note when getDisplayMedia is unavailable', (): void => {
    setMediaDevices(undefined);

    const note = sharingSupportNote();
    expect(note).not.toBeNull();
    expect(note?.trim().length ?? 0).toBeGreaterThan(0);
  });

  it('shows the unsupported note when userAgentData is absent and userAgent is desktop Firefox', (): void => {
    assertFallbackNoteForUserAgent(DESKTOP_FIREFOX_UA, true);
  });

  it('shows the unsupported note when userAgentData is absent and userAgent is desktop Safari', (): void => {
    assertFallbackNoteForUserAgent(DESKTOP_SAFARI_UA, true);
  });

  it('returns null when userAgentData is absent and userAgent is desktop Chrome', (): void => {
    assertFallbackNoteForUserAgent(DESKTOP_CHROME_UA, false);
  });

  it('returns null when userAgentData is absent and userAgent is desktop Edge', (): void => {
    assertFallbackNoteForUserAgent(DESKTOP_EDGE_UA, false);
  });

  it('shows the unsupported note when userAgentData.brands is empty or has no Chromium brand', (): void => {
    setMediaDevices({ getDisplayMedia: vi.fn<() => Promise<MediaStream>>() });

    setUserAgentData({ brands: [] });
    expect(sharingSupportNote()).not.toBeNull();

    setUserAgentData({ brands: [{ brand: 'Firefox', version: '130' }] });
    expect(sharingSupportNote()).not.toBeNull();
  });

  it('returns null for Chrome and Edge client hints containing a Chromium brand', (): void => {
    setMediaDevices({ getDisplayMedia: vi.fn<() => Promise<MediaStream>>() });

    setUserAgentData({
      brands: [
        { brand: 'Chromium', version: '130' },
        { brand: 'Google Chrome', version: '130' },
      ],
    });
    expect(sharingSupportNote()).toBeNull();

    setUserAgentData({
      brands: [
        { brand: 'Microsoft Edge', version: '130' },
        { brand: 'Chromium', version: '130' },
      ],
    });
    expect(sharingSupportNote()).toBeNull();

    setUserAgentData({
      brands: [{ brand: 'Chromium', version: '130' }],
    });
    expect(sharingSupportNote()).toBeNull();
  });
});
