import { describe, expect, it } from 'vitest';
import { ImmichService, type ImmichTransport } from './service';
import type { HttpRequest } from '@/types';
import { IMMICH_DEFAULT_CONFIG, type ImmichConfig } from '../model/types';

const config: ImmichConfig = {
  ...IMMICH_DEFAULT_CONFIG,
  serverUrl: 'http://immich.local/',
  apiKey: '{{secret:apiKey}}',
};

function stubHttp(
  handler: (req: HttpRequest) => { ok: boolean; status: number; data: unknown },
): { transport: ImmichTransport; calls: HttpRequest[] } {
  const calls: HttpRequest[] = [];
  const transport: ImmichTransport = {
    request: (req) => {
      calls.push(req);
      const r = handler(req);
      return Promise.resolve({ status: r.status, ok: r.ok, headers: {}, data: r.data });
    },
  };
  return { transport, calls };
}

function service(transport: ImmichTransport, cfg: ImmichConfig = config): ImmichService {
  return new ImmichService(transport, cfg);
}

// Caching / staleness now live in the shared data layer (useWidgetData); the
// service is a pure API client, so we only test pool routing + parsing here.
describe('ImmichService pool routing', () => {
  it('random returns server-selected assets with metadata and revision fields intact', async () => {
    const selected = [{ id: 'a1', type: 'IMAGE', originalFileName: 'a.jpg',
      localDateTime: '2026-01-01T12:00:00', checksum: 'revision', updatedAt: '2026-01-02T12:00:00Z',
      fileModifiedAt: '2026-01-01T12:00:00Z', isEdited: true, thumbhash: 'hash',
      exifInfo: { city: 'Oslo', description: 'Trip', rating: 4 },
      people: [{ id: 'p1', name: 'Alice' }], tags: [{ id: 't1', name: 'Travel', value: 'travel' }] },
    { id: 'a2', type: 'IMAGE', originalFileName: 'b.jpg' }];
    const { transport, calls } = stubHttp(() => ({ ok: true, status: 200, data: selected }));
    const assets = await service(transport).fetchAssets(5);
    expect(assets).toEqual(selected);
    expect(calls[0]?.url).toBe('http://immich.local/api/search/random');
    expect(calls[0]?.method).toBe('POST');
    expect(calls[0]?.headers?.['x-api-key']).toBe('{{secret:apiKey}}');
    expect(calls[0]?.proxy).toBe('always');
    expect(calls[0]?.body).toEqual({ size: 5, withExif: true, withPeople: true,
      filter: { type: { in: ['IMAGE'] } } });
  });

  it('favorites selects a random batch with isFavorite in filter', async () => {
    const favConfig = { ...config, poolMode: 'favorites' as const };
    const { transport, calls } = stubHttp(() => ({
      ok: true,
      status: 200,
      data: [{ id: 'b1', type: 'IMAGE', originalFileName: 'b.jpg' }],
    }));
    const assets = await service(transport, favConfig).fetchAssets(5);
    expect(assets[0]?.id).toBe('b1');
    expect(calls[0]?.url).toBe('http://immich.local/api/search/random');
    const body = calls[0]?.body as { filter?: { isFavorite?: { eq: boolean } } };
    expect(body.filter?.isFavorite).toEqual({ eq: true });
  });

  it('layers include and exclude ids inside modern filter without top-level deprecated fields', async () => {
    const filtered = {
      ...config,
      albums: { include: ['al1'], exclude: ['al2'] },
      people: { include: ['p1'], exclude: [] },
      tags: { include: [], exclude: ['t9'] },
      rating: 4,
    };
    const { transport, calls } = stubHttp(() => ({
      ok: true,
      status: 200,
      data: [{ id: 'r1', type: 'IMAGE', originalFileName: 'r.jpg' }],
    }));
    await service(transport, filtered).fetchAssets(5);
    const body = calls[0]?.body as {
      albumIds?: string[];
      personIds?: string[];
      tagIds?: string[];
      filter?: {
        albumIds?: { any?: string[]; none?: string[] };
        personIds?: { any?: string[] };
        tagIds?: { none?: string[] };
        type?: { in?: string[] };
        rating?: { ge: number };
      };
    };
    // No top-level deprecated fields to avoid HTTP 400 withShapeExclusivity error
    expect(body.albumIds).toBeUndefined();
    expect(body.personIds).toBeUndefined();
    expect(body.tagIds).toBeUndefined();
    expect(body.filter?.albumIds).toEqual({ any: ['al1'], none: ['al2'] });
    expect(body.filter?.personIds).toEqual({ any: ['p1'] });
    expect(body.filter?.tagIds).toEqual({ none: ['t9'] });
    expect(body.filter?.rating).toEqual({ ge: 4 });
  });

  it('onlyWithPersons sets hasPeople: { eq: true } in filter', async () => {
    const withPeopleCfg = { ...config, onlyWithPersons: true };
    const { transport, calls } = stubHttp(() => ({
      ok: true,
      status: 200,
      data: [{ id: 'p1', type: 'IMAGE', originalFileName: 'p.jpg', people: [{ id: '1', name: 'Alice' }] }],
    }));
    const assets = await service(transport, withPeopleCfg).fetchAssets(5);
    expect(assets).toHaveLength(1);
    const body = calls[0]?.body as { filter?: { hasPeople?: { eq: boolean } } };
    expect(body.filter?.hasPeople).toEqual({ eq: true });
  });

  it('omits selection filters when nothing is selected and videos allowed', async () => {
    const noFilterCfg = { ...config, showVideos: true };
    const { transport, calls } = stubHttp(() => ({ ok: true, status: 200, data: [] }));
    await service(transport, noFilterCfg).fetchAssets(5);
    const body = calls[0]?.body as Record<string, unknown>;
    expect(body.albumIds).toBeUndefined();
    expect(body.personIds).toBeUndefined();
    expect(body.tagIds).toBeUndefined();
    expect(body.filter).toBeUndefined();
  });

  it('memories → GET /memories and injects a memory title', async () => {
    const memConfig = { ...config, poolMode: 'memories' as const };
    const year = new Date().getFullYear() - 3;
    const { transport } = stubHttp(() => ({
      ok: true,
      status: 200,
      data: [{ data: { year }, assets: [{ id: 'm1', type: 'IMAGE', originalFileName: 'm.jpg' }] }],
    }));
    const assets = await service(transport, memConfig).fetchAssets(5);
    expect(assets[0]?.memoryTitle).toBe('3 years ago');
  });

  it('throws on a non-ok response so the data layer can fall back to cache', async () => {
    const { transport } = stubHttp(() => ({ ok: false, status: 500, data: null }));
    await expect(service(transport).fetchAssets(5)).rejects.toMatchObject({ kind: 'response' });
  });

  it('distinguishes proxy-generated failures from upstream responses', async () => {
    const transport: ImmichTransport = { request: () => Promise.resolve({
      ok: false, status: 502, headers: { 'x-dash-proxy-error': 'upstream_unreachable', 'x-dash-request-id': 'request-123' }, data: { error: { code: 'upstream_unreachable' } },
    }) };
    await expect(service(transport).fetchAssets(5)).rejects.toMatchObject({ kind: 'unreachable' });
    const upstream = stubHttp(() => ({ ok: false, status: 502, data: 'upstream body' })).transport;
    await expect(service(upstream).fetchAssets(5)).rejects.toMatchObject({ kind: 'response' });
  });

  it.each([
    ['authentication_required', 'permission'], ['authorization_denied', 'permission'],
    ['malformed_response', 'response'], ['request_failed', 'response'], ['dependency_transport', 'unreachable'],
  ])('preserves host %s failures as %s', async (category, kind) => {
    const transport: ImmichTransport = { request: () => Promise.resolve({ ok: false, status: 0,
      headers: { 'x-plugin-request-error': category! }, data: null }) };
    await expect(service(transport).fetchAssets(5)).rejects.toMatchObject({ kind });
  });

  it('derives a stable pool key that changes with the selection', () => {
    const key = service(stubHttp(() => ({ ok: true, status: 200, data: [] })).transport).poolCacheKey();
    const albumKey = service(
      stubHttp(() => ({ ok: true, status: 200, data: [] })).transport,
      { ...config, albums: { include: ['x'], exclude: [] } },
    ).poolCacheKey();
    expect(key).not.toBe(albumKey);
  });
});

describe('ImmichService.imageRequest', () => {
  it.each([
    ['original', 'original?edited=true'],
    ['preview', 'thumbnail?size=preview&edited=true'],
    ['thumbnail', 'thumbnail?size=thumbnail&edited=true'],
  ] as const)('requests the edited %s representation with the api-key header and proxy', (size, representation) => {
    const req = service(stubHttp(() => ({ ok: true, status: 200, data: [] })).transport)
      .imageRequest('asset/1', size);
    expect(req.url).toBe(`http://immich.local/api/assets/asset%2F1/${representation}`);
    expect(req.headers?.['x-api-key']).toBe('{{secret:apiKey}}');
    expect(req.proxy).toBe('always');
    expect(req.method).toBe('GET');
  });
});
