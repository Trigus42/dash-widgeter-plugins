import { BACKGROUND_Z, type PluginManifest, type WidgetSettingField } from '@/types';
import { FRAME_SETTINGS, FRAME_DEFAULT_CONFIG } from '@/sandbox/photoframe';
import { IMMICH_DEFAULT_CONFIG } from './model/types';
import de from './locales/de.json';
import { SOURCE_SETTINGS, MIRROR_SETTINGS, MIRROR_DEFAULT_CONFIG } from './settings';

/**
 * Host-side manifest for the Immich photo frame. The server URL is user-
 * configured, so the plugin declares two reviewable groups: "Internet" (any
 * host, any public IP) for a cloud-hosted Immich, and "Local Networks" since
 * Immich is commonly self-hosted on the home LAN. The non-overridable baseline
 * (metadata/link-local/…) is still refused, and the user may disable either
 * group. The API key is a `secret` field: kept in the host-only store and
 * referenced via a placeholder, never delivered into the sandbox frame.
 */

const settings: WidgetSettingField[] = [
  // Connection
  {
    key: 'serverUrl',
    label: 'Immich Server URL',
    type: 'text',
    placeholder: 'http://localhost:2283',
    help: 'Base URL of your Immich instance (without /api).',
    section: 'Connection',
  },
  { key: 'apiKey', label: 'API Key', type: 'password', secret: true, help: 'Immich → Account Settings → API Keys.', section: 'Connection' },
  ...SOURCE_SETTINGS,
  ...MIRROR_SETTINGS,
  ...FRAME_SETTINGS.filter((field) => field.section !== 'Caching').map((field) =>
    field.key === 'preloadCount' ? { ...field, help: 'How many upcoming photos to preload (0–5).' } : field),
];

export const immichManifest: PluginManifest = {
  id: 'immich',
  name: 'Immich Photo Frame',
  version: '1.12.17',
  description: 'Immich photo frame with a durable, filtered offline mirror and video playback',
  translations: { de: de.manifest },
  executionType: 'sandboxed',
  capabilities: [],
  proxyGrants: [
    {
      id: 'immich-home',
      label: 'Immich Server Proxy',
      purpose: 'Connect to operator-approved Immich photo libraries with server-injected API keys',
    },
  ],
  secrets: [{
    key: 'apiKey',
    access: 'injected-only',
    allowProxyPermissionOrigins: true,
    placements: ['header'],
  }],
  storage: { blobBytes: 500 * 1024 * 1024, blobEntryBytes: 50 * 1024 * 1024 },
  databaseVolumes: [{ name: 'Immich.OfflinePhotos', scope: 'retained', access: 'readwrite',
    purpose: 'Keep downloaded Immich media and metadata available offline across reinstallations and credential changes' }],
  permissions: [
    {
      name: 'Internet',
      domains: ['*'],
      publicIps: ['0.0.0.0/0', '::/0'],
      properties: { defaultOn: true },
    },
    {
      name: 'Local Networks',
      privateIps: ['127.0.0.1/32', '10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16'],
      properties: { defaultOn: true },
    },
  ],
  widgets: [
    {
      id: 'immich.photoframe',
      name: 'Photo Frame',
      description: 'ImmichFrame-style slideshow: pools, transitions, metadata, controls',
      minW: 3,
      minH: 3,
      defaultW: 30,
      defaultH: 25,
      defaultZIndex: BACKGROUND_Z,
      defaultConfig: { ...FRAME_DEFAULT_CONFIG, cacheEnabled: false, ...IMMICH_DEFAULT_CONFIG, ...MIRROR_DEFAULT_CONFIG },
      defaultAppearance: { background: 'none', backgroundOpacity: 1 },
      sandboxPolicy: ['remote-media'],
      proxyGrants: ['immich-home'],
      settings,
    },
  ],
};
