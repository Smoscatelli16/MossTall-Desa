// src/services/storageCleanupService.ts
import prisma from '../lib/prisma';

const SUPABASE_URL = (process.env.SUPABASE_URL || '').trim().replace(/\/$/, '');
const SUPABASE_SERVICE_KEY = (
  process.env.SUPABASE_SERVICE_ROLE_KEY ||
  process.env.SUPABASE_SERVICE_KEY ||
  ''
).trim();

const DEFAULT_PUBLIC_BUCKET = (
  process.env.SUPABASE_PUBLIC_BUCKET ||
  process.env.SUPABASE_STORAGE_BUCKET ||
  'public-assets'
).trim();

export interface ParsedStorageAsset {
  bucket: string;
  objectPath: string;
}

export const parseManagedPublicStorageUrl = (rawUrl: string | null | undefined): ParsedStorageAsset | null => {
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!/^https?:\/\/.+/i.test(trimmed)) return null;

  try {
    const parsed = new URL(trimmed);
    if (SUPABASE_URL) {
      const expectedHost = new URL(SUPABASE_URL).host;
      if (parsed.host !== expectedHost) return null;
    } else if (!parsed.host.endsWith('.supabase.co')) {
      return null;
    }

    // Formato estándar: /storage/v1/object/public/<bucket>/<path>
    const match = parsed.pathname.match(/^\/storage\/v1\/object\/public\/([^/]+)\/(.+)$/);
    if (!match) return null;

    const bucket = decodeURIComponent(match[1]);
    const objectPath = decodeURIComponent(match[2]).replace(/^\/+/, '');
    if (!bucket || !objectPath || objectPath.includes('..')) return null;

    return { bucket, objectPath };
  } catch {
    return null;
  }
};

const isAssetStillReferenced = async (url: string): Promise<boolean> => {
  const [productRefs, storeRefs, userRefs] = await Promise.all([
    prisma.product.count({
      where: { images: { has: url } },
    }),
    prisma.store.count({
      where: { logoUrl: url },
    }),
    prisma.user.count({
      where: { avatarUrl: url },
    }),
  ]);

  return productRefs + storeRefs + userRefs > 0;
};

const deleteFromSupabaseStorage = async (asset: ParsedStorageAsset): Promise<void> => {
  if (!SUPABASE_URL || !SUPABASE_SERVICE_KEY) return;

  const encodedPath = asset.objectPath
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');

  const endpoint = `${SUPABASE_URL}/storage/v1/object/${encodeURIComponent(asset.bucket || DEFAULT_PUBLIC_BUCKET)}/${encodedPath}`;

  try {
    await fetch(endpoint, {
      method: 'DELETE',
      headers: {
        Authorization: `Bearer ${SUPABASE_SERVICE_KEY}`,
        apikey: SUPABASE_SERVICE_KEY,
      },
      signal: AbortSignal.timeout(4000),
    });
  } catch (err) {
    console.warn('⚠️ [StorageCleanup]: No se pudo eliminar objeto huérfano:', asset.objectPath, err);
  }
};

/**
 * Evalúa una lista de URLs candidatas a quedar huérfanas tras editar o borrar un registro.
 * Ejecuta la verificación y limpieza de forma segura y no bloqueante.
 */
export const scheduleOrphanStorageCleanup = (candidateUrls: Array<string | null | undefined>): void => {
  const uniqueUrls = Array.from(
    new Set(
      candidateUrls
        .map((u) => (typeof u === 'string' ? u.trim() : ''))
        .filter((u) => Boolean(parseManagedPublicStorageUrl(u)))
    )
  ).slice(0, 20);

  if (uniqueUrls.length === 0) return;

  void (async () => {
    for (const url of uniqueUrls) {
      try {
        const stillUsed = await isAssetStillReferenced(url);
        if (stillUsed) continue;

        const asset = parseManagedPublicStorageUrl(url);
        if (asset) {
          await deleteFromSupabaseStorage(asset);
        }
      } catch (err) {
        console.warn('⚠️ [StorageCleanup]: Error verificando referencia de archivo:', err);
      }
    }
  })();
};