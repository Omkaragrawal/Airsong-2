type UaBrandType = { brand: string; version: string };
type UaDataType = { brands: UaBrandType[] };

/** Whether this browser exposes getDisplayMedia at all (secure context, desktop). */
export function isSharingSupported(): boolean {
  // The DOM lib types mediaDevices as always present, but it is undefined on insecure origins.
  const mediaDevices = navigator.mediaDevices as MediaDevices | undefined;
  return typeof mediaDevices?.getDisplayMedia === 'function';
}

/**
 * Whether this is a Chromium-based browser (Chrome/Edge), which can capture system audio.
 * Prefers UA-Client-Hints brands; when they're absent (Firefox, Safari, older browsers) it falls
 * back to a user-agent string check. Empty or non-Chromium brands count as not Chromium.
 */
function isChromiumBrowser(): boolean {
  const uaData = (navigator as Navigator & { userAgentData?: UaDataType }).userAgentData;
  if (uaData !== undefined) {
    return uaData.brands.some((entry): boolean => /Chromium|Google Chrome|Microsoft Edge/i.test(entry.brand));
  }
  return /Chrome\/|Chromium\/|Edg\//.test(navigator.userAgent);
}

/**
 * A caution note for browsers that cannot capture system audio, or null when the browser is a
 * Chromium one that can.
 */
export function sharingSupportNote(): string | null {
  if (!isSharingSupported()) {
    return 'This browser cannot share audio. Use Chrome or Edge on desktop.';
  }
  if (!isChromiumBrowser()) {
    return 'System-audio sharing works best in Chrome or Edge; Firefox and Safari may not capture audio.';
  }
  return null;
}
