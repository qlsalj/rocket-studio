import type { FetchPublicText } from '@shared/analysis/publicRules';
import { fetchText } from './tauri';

export const fetchPublicText: FetchPublicText = async (url, maxBytes) =>
  (await fetchText({ url, maxBytes, timeoutMs: 15_000, userAgent: 'RocketStudio-Rules' })).text;
