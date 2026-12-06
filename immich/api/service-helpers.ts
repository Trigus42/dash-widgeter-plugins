import type { FaceBox, ImmichAsset, SelectOption } from '../model/types';
import type { HttpRequest, HttpResponse } from '@/types';
import { MirrorSyncError } from '../mirror/errors';

interface MemoryResponse {
  data?: { year?: number };
  assets?: ImmichAsset[];
}

interface FaceResponse {
  imageWidth: number;
  imageHeight: number;
  boundingBoxX1: number;
  boundingBoxX2: number;
  boundingBoxY1: number;
  boundingBoxY2: number;
}

export async function fetchFaceBoxHelper(
  req: <T>(r: HttpRequest) => Promise<HttpResponse<T>>,
  url: string,
  headers: Record<string, string>,
): Promise<FaceBox | null> {
  const res = await req({
    url,
    method: 'GET',
    headers,
    proxy: 'always',
  });
  if (!res.ok) throw new MirrorSyncError('response');
  return parseFaceBox(res.data);
}

/** Only the normalized first-face center enters display or durable metadata. */
export function parseFaceBox(value: unknown): FaceBox | null {
  if (!Array.isArray(value)) throw new MirrorSyncError('integrity');
  if (value.length === 0) return null;
  if (!value[0] || typeof value[0] !== 'object' || Array.isArray(value[0])) throw new MirrorSyncError('integrity');
  const f = value[0] as FaceResponse;
  if (!Number.isFinite(f.imageWidth) || !Number.isFinite(f.imageHeight)
    || f.imageWidth <= 0 || f.imageHeight <= 0
    || !Number.isFinite(f.boundingBoxX1) || !Number.isFinite(f.boundingBoxX2)
    || !Number.isFinite(f.boundingBoxY1) || !Number.isFinite(f.boundingBoxY2)
    || f.boundingBoxX1 < 0 || f.boundingBoxY1 < 0
    || f.boundingBoxX2 < f.boundingBoxX1 || f.boundingBoxY2 < f.boundingBoxY1
    || f.boundingBoxX2 > f.imageWidth || f.boundingBoxY2 > f.imageHeight) {
    throw new MirrorSyncError('integrity');
  }
  return {
    cx: (f.boundingBoxX1 + f.boundingBoxX2) / 2 / f.imageWidth,
    cy: (f.boundingBoxY1 + f.boundingBoxY2) / 2 / f.imageHeight,
  };
}

export async function fetchMemoriesHelper(
  req: <T>(r: HttpRequest) => Promise<HttpResponse<T>>,
  url: string,
  headers: Record<string, string>,
): Promise<ImmichAsset[]> {
  const today = new Date().toISOString().slice(0, 10);
  const res = await req<MemoryResponse[]>({
    url: `${url}?for=${today}`,
    method: 'GET',
    headers,
    proxy: 'always',
  });
  if (!res.ok) throw new Error(`Immich memories failed (${res.status})`);
  const now = new Date().getFullYear();
  return (res.data ?? []).flatMap((memory) => {
    const years = memory.data?.year ? now - memory.data.year : 0;
    const title = years > 0 ? `${years} year${years > 1 ? 's' : ''} ago` : 'Memory';
    return (memory.assets ?? []).map((a) => ({ ...a, memoryTitle: title }));
  });
}

export async function fetchAssetAlbumsHelper(
  req: <T>(r: HttpRequest) => Promise<HttpResponse<T>>,
  url: string,
  headers: Record<string, string>,
): Promise<string[]> {
  try {
    const res = await req<Array<{ id: string; albumName: string }>>({
      url,
      method: 'GET',
      headers,
      proxy: 'always',
    });
    if (!res.ok || !Array.isArray(res.data)) return [];
    return res.data.map((a) => a.albumName).filter(Boolean);
  } catch {
    return [];
  }
}

export async function listAlbumsHelper(
  req: <T>(r: HttpRequest) => Promise<HttpResponse<T>>,
  url: string,
  headers: Record<string, string>,
): Promise<SelectOption[]> {
  const res = await req<Array<{ id: string; albumName: string }>>({
    url,
    method: 'GET',
    headers,
    proxy: 'always',
  });
  if (!res.ok) throw new Error(`Immich albums failed (${res.status})`);
  return (res.data ?? []).map((a) => ({ label: a.albumName, value: a.id }));
}

export async function listPeopleHelper(
  req: <T>(r: HttpRequest) => Promise<HttpResponse<T>>,
  url: string,
  headers: Record<string, string>,
): Promise<SelectOption[]> {
  const res = await req<{ people?: Array<{ id: string; name: string }> }>({
    url,
    method: 'GET',
    headers,
    proxy: 'always',
  });
  if (!res.ok) throw new Error(`Immich people failed (${res.status})`);
  return (res.data.people ?? [])
    .filter((p) => p.name)
    .map((p) => ({ label: p.name, value: p.id }));
}

export async function listTagsHelper(
  req: <T>(r: HttpRequest) => Promise<HttpResponse<T>>,
  url: string,
  headers: Record<string, string>,
): Promise<SelectOption[]> {
  const res = await req<Array<{ id: string; value: string }>>({
    url,
    method: 'GET',
    headers,
    proxy: 'always',
  });
  if (!res.ok) throw new Error(`Immich tags failed (${res.status})`);
  return (res.data ?? []).map((t) => ({ label: t.value, value: t.id }));
}
