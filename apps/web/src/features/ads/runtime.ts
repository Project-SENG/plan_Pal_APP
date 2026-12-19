import { readAdsConfig } from './config';

/** The build's ad settings, read once. */
export const config = readAdsConfig(import.meta.env as unknown as Record<string, unknown>);
