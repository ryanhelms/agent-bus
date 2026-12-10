/// <reference types="vite/client" />
/// <reference types="@ryanhelms/docs/virtual" />
import type { PluginVersionMeta } from './types';

declare global {
  const __PLUGIN_META__: PluginVersionMeta;
}
