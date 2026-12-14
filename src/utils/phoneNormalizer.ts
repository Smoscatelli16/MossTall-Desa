// src/utils/phoneNormalizer.ts

/**
 * Normaliza un número móvil argentino a formato internacional canónico (+549 + 10 dígitos).
 * Ejemplos aceptados: "3764123456", "03764123456", "+5493764123456", "+54 376 15-4123456".
 */
export const normalizeArgentineMobile = (rawPhone: unknown): string | null => {
  if (typeof rawPhone !== 'string' && typeof rawPhone !== 'number') return null;
  let digits = String(rawPhone).replace(/\D/g, '');
  if (!digits) return null;

  if (digits.startsWith('549') && digits.length >= 13) {
    digits = digits.slice(3);
  } else if (digits.startsWith('54') && digits.length >= 12) {
    digits = digits.slice(2);
  }

  if (digits.startsWith('0')) {
    digits = digits.slice(1);
  }

  // Remueve prefijo '15' local tras código de área de 3 o 4 dígitos si el total es 12
  if (digits.length === 12) {
    if (digits.slice(3, 5) === '15') {
      digits = digits.slice(0, 3) + digits.slice(5);
    } else if (digits.slice(4, 6) === '15') {
      digits = digits.slice(0, 4) + digits.slice(6);
    }
  }

  if (digits.startsWith('9') && digits.length === 11) {
    digits = digits.slice(1);
  }

  if (digits.length !== 10) return null;
  return `+549${digits}`;
};

/**
 * Devuelve variantes posibles almacenadas históricamente para búsquedas de unicidad.
 */
export const buildPhoneLookupVariants = (canonicalPhone: string): string[] => {
  const digits = canonicalPhone.replace(/\D/g, '');
  const local10 = digits.startsWith('549') ? digits.slice(3) : digits.slice(-10);
  if (local10.length !== 10) return [canonicalPhone];

  return Array.from(
    new Set([
      `+549${local10}`,
      `+54${local10}`,
      `549${local10}`,
      `54${local10}`,
      local10,
    ])
  );
};