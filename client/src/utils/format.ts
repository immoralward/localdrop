import type { ConnectionPhase, DeviceType } from '@localdrop/shared';

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KiB', 'MiB', 'GiB', 'TiB'];
  let val = bytes / 1024;
  let idx = 0;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx += 1;
  }
  return `${val >= 100 ? val.toFixed(0) : val >= 10 ? val.toFixed(1) : val.toFixed(2)} ${units[idx]}`;
}

export function formatSpeed(bytesPerSec: number): string {
  if (!Number.isFinite(bytesPerSec) || bytesPerSec <= 0) return '—';
  return `${formatBytes(bytesPerSec)}/s`;
}

export function formatEta(seconds: number | null): string {
  if (seconds === null || !Number.isFinite(seconds)) return '—';
  if (seconds <= 0) return '0s';
  if (seconds < 60) return `${seconds}s`;
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  if (mins < 60) return `${mins}m ${secs}s`;
  const hrs = Math.floor(mins / 60);
  return `${hrs}h ${mins % 60}m`;
}

export function formatManualCode(code: string): string {
  const clean = code.toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (clean.length === 6) {
    return `${clean.slice(0, 3)}-${clean.slice(3)}`;
  }
  return clean;
}

export function formatDeviceTypeLabel(type: DeviceType): string {
  switch (type) {
    case 'android-phone':
      return 'Android Phone';
    case 'android-tablet':
      return 'Android Tablet';
    case 'windows-pc':
      return 'Windows PC';
    case 'mac':
      return 'Mac';
    case 'linux-pc':
      return 'Linux PC';
    case 'ios-device':
      return 'iOS Device';
    default:
      return 'Device';
  }
}

export function formatConnectionPhase(phase: ConnectionPhase): string {
  switch (phase) {
    case 'idle':
      return 'Ready';
    case 'creating_session':
      return 'Creating session';
    case 'waiting_for_device':
      return 'Waiting for device';
    case 'joining_session':
      return 'Joining session';
    case 'negotiating':
      return 'Negotiating connection';
    case 'establishing_direct':
      return 'Establishing direct connection';
    case 'connected':
      return 'Connected';
    case 'reconnecting':
      return 'Reconnecting';
    case 'disconnected':
      return 'Disconnected';
    case 'failed':
      return 'Connection failed';
  }
}
