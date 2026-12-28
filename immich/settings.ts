import type { WidgetSettingField } from '@/types';

/** One selector vocabulary; the mirror and view store independent values. */
export const SOURCE_SETTINGS: WidgetSettingField[] = [
  { key: 'poolMode', label: 'Photo source', type: 'select', section: 'Source', options: [
    { label: 'All photos', value: 'random' }, { label: 'Favorites', value: 'favorites' },
    { label: 'Memories (on this day)', value: 'memories' },
  ] },
  ...['albums', 'people', 'tags'].map((key): WidgetSettingField => ({
    key, label: key[0]!.toUpperCase() + key.slice(1), type: 'multiselect3', section: 'Source',
    help: 'Tap once to include (✓), again to exclude (−). Albums, people and tags are combined.',
    dynamicOptions: true, subpage: true,
  })),
  { key: 'rating', label: 'Minimum rating (0 = any)', type: 'number', section: 'Source' },
  { key: 'showVideos', label: 'Include videos', type: 'boolean', section: 'Source' },
  { key: 'onlyWithPersons', label: 'Only photos with people', type: 'boolean', section: 'Source' },
];

export const MIRROR_DEFAULT_CONFIG = {
  mirrorEnabled: false, mirrorWarnOffline: true, mirrorLimitMode: 'count', mirrorLimitValue: 1000,
  mirrorQuality: 'original', mirrorPoolMode: 'random', mirrorAlbums: { include: [], exclude: [] },
  mirrorPeople: { include: [], exclude: [] }, mirrorTags: { include: [], exclude: [] },
  mirrorRating: 0, mirrorShowVideos: false, mirrorOnlyWithPersons: false, mirrorDownloadConcurrency: 1,
};

export const MIRROR_SETTINGS: WidgetSettingField[] = [
  { key: 'mirrorEnabled', label: 'Enable synchronization', type: 'boolean', section: 'Offline mirror',
    requiresDatabaseVolume: { scope: 'retained', name: 'Immich.OfflinePhotos' },
    help: 'Disabling synchronization keeps downloaded media. Offline view filters apply on top of these download filters.' },
  { key: 'mirrorWarnOffline', label: 'Warn when Immich is unreachable', type: 'boolean', section: 'Offline mirror',
    help: 'Turn off for expected disconnects. Missing offline media, permission and storage errors still appear.' },
  { key: 'mirrorStatus', label: 'Synchronization', type: 'info', dynamicOptions: true, section: 'Offline mirror' },
  { key: 'mirrorLimitMode', label: 'Limit by', type: 'select', section: 'Offline mirror', group: 'Download limit', options: [
    { label: 'All matching media', value: 'all' }, { label: 'Media count', value: 'count' },
    { label: 'Percentage of matching media', value: 'percent' }, { label: 'Stored media size (MB)', value: 'bytes' },
  ] },
  { key: 'mirrorLimitValue', label: 'Limit value', type: 'number', section: 'Offline mirror', group: 'Download limit',
    help: 'Count, percent (0–100), or MB according to Download limit. The subset stays stable across synchronizations.' },
  { key: 'mirrorQuality', label: 'Download quality', type: 'select', section: 'Offline mirror',
    help: 'Full resolution downloads photos with Immich edits applied. Reduced resolution uses the smaller image from Immich’s photo viewer; its size and quality follow your server settings.', options: [
    { label: 'Full resolution', value: 'original' }, { label: 'Reduced resolution', value: 'preview' },
  ] },
  { key: 'mirrorDownloadConcurrency', label: 'Fallback parallel downloads', type: 'select', section: 'Offline mirror',
    help: 'Used in browsers and apps without automatic resource budgeting. Supported native apps automatically adjust parallel downloads and ignore this setting. Stored-size limits always download one at a time.',
    options: [1, 2, 3, 4].map((value) => ({ label: String(value), value: String(value) })) },
  ...SOURCE_SETTINGS.map((field) => ({ ...field, key: `mirror${field.key[0]!.toUpperCase()}${field.key.slice(1)}`,
    section: 'Offline mirror', group: 'Download filters' })),
];
