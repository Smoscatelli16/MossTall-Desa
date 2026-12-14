// src/services/kycStorageService.ts
const SIGNED_URL_TTL_SECONDS = 300; // 5 minutos estricto

const getSupabaseStorageConfig = () => {
  const supabaseUrl = (
    process.env.SUPABASE_URL ||
    process.env.NEXT_PUBLIC_SUPABASE_URL ||
    ''
  )
    .trim()
    .replace(/\/$/, '');
  const serviceRoleKey = (process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
  const privateBucket = (process.env.SUPABASE_KYC_BUCKET || 'kyc-private').trim();

  return { supabaseUrl, serviceRoleKey, privateBucket };
};

/**
 * Extrae bucket y path relativo desde una ruta almacenada (ej. "kyc-private/uid/front.jpg"
 * o URL completa de Supabase Storage).
 */
export const parseKycStorageReference = (
  rawRef: string | null | undefined,
  defaultBucket: string
): { bucket: string; objectPath: string; fallbackHttpUrl: string | null } | null => {
  if (!rawRef || typeof rawRef !== 'string') return null;
  const trimmed = rawRef.trim();
  if (!trimmed) return null;

  // Formato storage://bucket/path o bucket/path sin http
  if (!/^https?:\/\//i.test(trimmed)) {
    const cleaned = trimmed.replace(/^storage:\/\//i, '').replace(/^\/+/, '');
    const slashIdx = cleaned.indexOf('/');
    if (slashIdx > 0) {
      return {
        bucket: cleaned.slice(0, slashIdx),
        objectPath: cleaned.slice(slashIdx + 1),
        fallbackHttpUrl: null,
      };
    }
    return {
      bucket: defaultBucket,
      objectPath: cleaned,
      fallbackHttpUrl: null,
    };
  }

  // URL de Supabase Storage: .../storage/v1/object/(public|sign|authenticated)/<bucket>/<path>
  const match = trimmed.match(
    /\/storage\/v1\/object\/(?:public|sign|authenticated)\/([^/]+)\/(.+?)(?:\?.*)?$/i
  );
  if (match) {
    return {
      bucket: decodeURIComponent(match[1]),
      objectPath: decodeURIComponent(match[2]),
      fallbackHttpUrl: trimmed,
    };
  }

  return {
    bucket: defaultBucket,
    objectPath: '',
    fallbackHttpUrl: trimmed,
  };
};

export const createTemporarySignedKycUrl = async (
  rawRef: string | null | undefined,
  ttlSeconds = SIGNED_URL_TTL_SECONDS
): Promise<string | null> => {
  const { supabaseUrl, serviceRoleKey, privateBucket } = getSupabaseStorageConfig();
  const parsed = parseKycStorageReference(rawRef, privateBucket);
  if (!parsed) return null;

  if (!parsed.objectPath) {
    return parsed.fallbackHttpUrl;
  }

  if (!supabaseUrl || !serviceRoleKey) {
    return parsed.fallbackHttpUrl;
  }

  try {
    const encodedPath = parsed.objectPath
      .split('/')
      .map((seg) => encodeURIComponent(seg))
      .join('/');

    const signEndpoint = `${supabaseUrl}/storage/v1/object/sign/${encodeURIComponent(
      parsed.bucket
    )}/${encodedPath}`;

    const res = await fetch(signEndpoint, {
      method: 'POST',
      signal: AbortSignal.timeout(8000),
      headers: {
        Authorization: `Bearer ${serviceRoleKey}`,
        apikey: serviceRoleKey,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ expiresIn: ttlSeconds }),
    });

    if (!res.ok) {
      return parsed.fallbackHttpUrl;
    }

    const data = (await res.json()) as { signedURL?: string; signedUrl?: string };
    const signedPath = data.signedURL || data.signedUrl;
    if (!signedPath) {
      return parsed.fallbackHttpUrl;
    }

    if (/^https?:\/\//i.test(signedPath)) {
      return signedPath;
    }

    const normalizedSigned = signedPath.startsWith('/storage/v1')
      ? signedPath
      : `/storage/v1${signedPath.startsWith('/') ? '' : '/'}${signedPath}`;

    return `${supabaseUrl}${normalizedSigned}`;
  } catch (err) {
    console.error('⚠️ [KycStorageService]: Error generando URL firmada temporal:', err);
    return parsed.fallbackHttpUrl;
  }
};