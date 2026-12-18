import { sanitizeDeviceName, type DeviceType } from '@localdrop/shared';

export interface DeviceIdentity {
  deviceType: DeviceType;
  browserName: string;
  platformLabel: string;
  defaultName: string;
  displayName: string;
}

interface NavigatorUAData {
  mobile?: boolean;
  platform?: string;
  brands?: Array<{ brand: string; version: string }>;
}

const SESSION_NAME_KEY = 'localdrop_device_name';

function detectBrowserName(ua: string, brands?: Array<{ brand: string; version: string }>): string {
  if (brands && brands.length > 0) {
    const names = brands.map((b) => b.brand);
    if (names.some((n) => n.includes('Microsoft Edge'))) return 'Edge';
    if (names.some((n) => n.includes('Opera'))) return 'Opera';
    if (names.some((n) => n.includes('Google Chrome'))) return 'Chrome';
    if (names.some((n) => n.includes('Chromium'))) return 'Chromium';
  }
  if (/EdgA?|Edge\//i.test(ua)) return 'Edge';
  if (/OPR\/|Opera/i.test(ua)) return 'Opera';
  if (/Firefox\//i.test(ua)) return 'Firefox';
  if (/CriOS|Chrome\//i.test(ua)) return 'Chrome';
  if (/Safari\//i.test(ua) && !/Chrome\//i.test(ua)) return 'Safari';
  return 'Browser';
}

export function detectDeviceIdentity(): DeviceIdentity {
  const nav = typeof navigator !== 'undefined' ? navigator : undefined;
  const ua = nav?.userAgent ?? '';
  const uaData = (nav as (Navigator & { userAgentData?: NavigatorUAData }) | undefined)
    ?.userAgentData;

  const browserName = detectBrowserName(ua, uaData?.brands);
  const platformRaw = (uaData?.platform || nav?.platform || '').toLowerCase();
  const isMobile = uaData?.mobile ?? /Android|iPhone|iPod|Mobile/i.test(ua);

  let deviceType: DeviceType = 'unknown';
  let platformLabel = 'Device';

  if (/android/i.test(ua) || platformRaw.includes('android')) {
    if (isMobile || /Mobile/i.test(ua)) {
      deviceType = 'android-phone';
      platformLabel = 'Android Phone';
    } else {
      deviceType = 'android-tablet';
      platformLabel = 'Android Tablet';
    }
  } else if (/iphone|ipod|ipad/i.test(ua) || platformRaw.includes('ios')) {
    deviceType = 'ios-device';
    platformLabel = /ipad/i.test(ua) ? 'iPad' : 'iPhone';
  } else if (/windows/i.test(ua) || platformRaw.includes('win')) {
    deviceType = 'windows-pc';
    platformLabel = 'Windows PC';
  } else if (/macintosh|mac os/i.test(ua) || platformRaw.includes('mac')) {
    deviceType = 'mac';
    platformLabel = 'Mac';
  } else if (/linux/i.test(ua) || platformRaw.includes('linux')) {
    deviceType = 'linux-pc';
    platformLabel = 'Linux PC';
  }

  const defaultName = `${platformLabel} (${browserName})`;
  let savedName: string | null = null;
  try {
    savedName = typeof sessionStorage !== 'undefined' ? sessionStorage.getItem(SESSION_NAME_KEY) : null;
  } catch {
    savedName = null;
  }

  return {
    deviceType,
    browserName,
    platformLabel,
    defaultName,
    displayName: savedName ? sanitizeDeviceName(savedName, defaultName) : defaultName,
  };
}

export function saveDeviceDisplayName(name: string, fallback: string): string {
  const sanitized = sanitizeDeviceName(name, fallback);
  try {
    if (typeof sessionStorage !== 'undefined') {
      sessionStorage.setItem(SESSION_NAME_KEY, sanitized);
    }
  } catch {
    // Ignore storage access errors in restricted contexts.
  }
  return sanitized;
}
