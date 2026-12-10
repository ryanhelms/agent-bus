/// <reference types="vite/client" />
import type { PluginVersionMeta } from './types';

declare global {
  const __PLUGIN_META__: PluginVersionMeta;
}
