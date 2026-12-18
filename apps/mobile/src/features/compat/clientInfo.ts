import Constants from 'expo-constants';
import { Platform } from 'react-native';

import { API_CONTRACT, isVersion } from './version';

export const CLIENT_HEADER = 'X-Plan-Pal-Client';
export const CONTRACT_HEADER = 'X-Plan-Pal-Api-Contract';

export type ClientInfo = Readonly<{ platform: 'ios' | 'android'; version: string; build: string | null }>;

/** This build's identity, or null where it cannot be told (tests, web preview). */
export function readClientInfo(
  platform: string = Platform.OS,
  version: unknown = Constants.expoConfig?.version,
  build: unknown = Constants.nativeBuildVersion,
): ClientInfo | null {
  if ((platform !== 'ios' && platform !== 'android') || !isVersion(version)) return null;
  return { platform, version, build: typeof build === 'string' && /^\d{1,9}$/.test(build) ? build : null };
}

/** `ios/0.1.0/12`: version strings only, never an account or device identifier. */
export const clientHeaderValue = (info: ClientInfo) => [info.platform, info.version, info.build].filter(Boolean).join('/');

/** Headers sent with every API call, including the public policy read. Empty when the build cannot identify itself. */
export function compatHeaders(info: ClientInfo | null = readClientInfo()): Record<string, string> {
  return info ? { [CLIENT_HEADER]: clientHeaderValue(info), [CONTRACT_HEADER]: String(API_CONTRACT) } : {};
}
