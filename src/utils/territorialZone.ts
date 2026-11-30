// src/utils/territorialZone.ts
export interface TerritorialAddressInput {
  city?: string | null;
  reference?: string | null;
  zipCode?: string | null;
  street?: string | null;
  latitude?: number | null;
  longitude?: number | null;
}

export interface ResolvedTerritorialZone {
  /** Unidad territorial fina: "Posadas — Itaembé Guazú" en ciudades grandes o "Caa Yarí" en interior */
  zone: string;
  /** Municipio base normalizado ("Posadas", "Caa Yarí") para cruce con calendarios fiscales/salariales */
  municipality: string;
  /** Indica si la zona fue desagregada a nivel sub-municipal */
  isMicroZone: boolean;
}

const DEFAULT_MUNICIPALITY = 'Posadas';

// Ciudades con masa urbana suficiente donde agrupar por municipio diluye señales barriales
const LARGE_MUNICIPALITIES = new Set([
  'posadas',
  'obera',
  'eldorado',
  'puerto iguazu',
  'garupa',
  'apostoles',
  'leandro n. alem',
  'leandro n alem',
  'montecarlo',
  'san vicente',
  'puerto rico',
]);

// Barrios y sectores de referencia en Posadas / área metropolitana
const POSADAS_BARRIOS_CATALOG: { pattern: RegExp; label: string }[] = [
  { pattern: /\bitaembe\s*guazu\b/, label: 'Itaembé Guazú' },
  { pattern: /\bitaembe\s*mini\b/, label: 'Itaembé Miní' },
  { pattern: /\bvilla\s*cabello\b/, label: 'Villa Cabello' },
  { pattern: /\bmiguel\s*lanus\b/, label: 'Miguel Lanús' },
  { pattern: /\bvilla\s*sarita\b/, label: 'Villa Sarita' },
  { pattern: /\bvilla\s*urquiza\b/, label: 'Villa Urquiza' },
  { pattern: /\bsanta\s*rita\b/, label: 'Santa Rita' },
  { pattern: /\bel\s*brete\b/, label: 'El Brete' },
  { pattern: /\bcostanera\b/, label: 'Costanera' },
  { pattern: /\bmicrocentro\b|\bcentro\b/, label: 'Centro' },
  { pattern: /\bpalomar\b/, label: 'El Palomar' },
  { pattern: /\brocamora\b/, label: 'Rocamora' },
  { pattern: /\bsan\s*lorenzo\b/, label: 'San Lorenzo' },
  { pattern: /\bsan\s*isidro\b/, label: 'San Isidro' },
  { pattern: /\bporvenir\b/, label: 'El Porvenir' },
  { pattern: /\bfatima\b/, label: 'Fátima' },
  { pattern: /\bnyu\s*pora\b|\bnu\s*pora\b/, label: 'Ñu Porá' },
  { pattern: /\bchacra\s*(\d{1,3})\b/, label: 'Chacra' },
];

const normalizeText = (value?: string | null): string =>
  (value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();

const toTitleCase = (raw: string): string =>
  raw
    .trim()
    .split(/\s+/)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1).toLowerCase())
    .join(' ');

const extractBarrioLabel = (address: TerritorialAddressInput): string | null => {
  const combinedRaw = `${address.reference || ''} ${address.street || ''}`.trim();
  const combinedNorm = normalizeText(combinedRaw);

  if (combinedNorm) {
    // 1. Catálogo explícito de barrios / chacras
    for (const entry of POSADAS_BARRIOS_CATALOG) {
      const match = combinedNorm.match(entry.pattern);
      if (match) {
        if (entry.label === 'Chacra' && match[1]) {
          return `Chacra ${match[1]}`;
        }
        return entry.label;
      }
    }

    // 2. Detección explícita "Barrio X" o "B° X" en referencia
    const explicitBarrioMatch = combinedRaw.match(
      /(?:barrio|b°|bo\.|b\.|villa)\s+([a-zA-ZáéíóúÁÉÍÓÚñÑ0-9\s]{3,28})/i
    );
    if (explicitBarrioMatch?.[1]) {
      const cleaned = explicitBarrioMatch[1]
        .split(/[,.;\-/()]/)[0]
        .trim();
      if (cleaned.length >= 3) {
        return `B° ${toTitleCase(cleaned)}`;
      }
    }
  }

  // 3. Código postal diferenciado (ej. 3300 vs 3304)
  const cleanZip = (address.zipCode || '').replace(/\D/g, '');
  if (cleanZip.length === 4) {
    return `CP ${cleanZip}`;
  }

  // 4. Celda espacial por coordenadas (~1,1 km de resolución barrial)
  if (
    typeof address.latitude === 'number' &&
    typeof address.longitude === 'number' &&
    Number.isFinite(address.latitude) &&
    Number.isFinite(address.longitude)
  ) {
    const latGrid = address.latitude.toFixed(2);
    const lngGrid = address.longitude.toFixed(2);
    return `Sector (${latGrid}, ${lngGrid})`;
  }

  return null;
};

export const resolveAnalyticalZone = (
  address?: TerritorialAddressInput | null
): ResolvedTerritorialZone => {
  const rawCity = (address?.city || '').trim();
  const municipality = rawCity ? toTitleCase(rawCity) : DEFAULT_MUNICIPALITY;
  const municipalityKey = normalizeText(municipality);

  if (!LARGE_MUNICIPALITIES.has(municipalityKey)) {
    return {
      zone: municipality,
      municipality,
      isMicroZone: false,
    };
  }

  const microLabel = address ? extractBarrioLabel(address) : null;
  if (microLabel) {
    return {
      zone: `${municipality} — ${microLabel}`,
      municipality,
      isMicroZone: true,
    };
  }

  return {
    zone: `${municipality} — Casco General`,
    municipality,
    isMicroZone: false,
  };
};