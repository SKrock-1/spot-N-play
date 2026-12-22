// Shared normalisation helpers for provider payloads.

export const normalizeNotes = (notes = {}) =>
  Object.fromEntries(
    Object.entries(notes || {})
      .filter(([, value]) => value !== undefined && value !== null && String(value).length > 0)
      .map(([key, value]) => [String(key), String(value)])
  );

/** Cashfree order_tags: at most 10, values 1-255 chars, key length 1-64. */
export const cashfreeTags = (notes = {}) => {
  const tags = {};
  for (const [key, value] of Object.entries(normalizeNotes(notes))) {
    if (Object.keys(tags).length >= 10) break;
    const cleanKey = key.slice(0, 64);
    const cleanValue = value.slice(0, 255);
    if (cleanKey && cleanValue) tags[cleanKey] = cleanValue;
  }
  return tags;
};

/** Zoho meta_data: array of { key, value }. Kept conservative at 10 items. */
export const zohoMeta = (notes = {}) =>
  Object.entries(normalizeNotes(notes))
    .slice(0, 10)
    .map(([key, value]) => ({ key: key.slice(0, 50), value: value.slice(0, 500) }));

export const notesFromZohoMeta = (meta) => {
  if (!meta) return {};
  if (Array.isArray(meta)) {
    return Object.fromEntries(
      meta
        .filter((item) => item && item.key !== undefined)
        .map((item) => [String(item.key), String(item.value ?? '')])
    );
  }
  if (typeof meta === 'object') {
    return Object.fromEntries(Object.entries(meta).map(([k, v]) => [k, String(v ?? '')]));
  }
  return {};
};

/** Provider order ids must be unique, URL-safe, and short. */
export const makeOrderId = (receipt, prefix = 'ord') => {
  const base = String(receipt || `${prefix}_${Date.now()}`)
    .replace(/[^A-Za-z0-9_-]/g, '_')
    .slice(0, 36);
  const suffix = Math.random().toString(36).slice(2, 8);
  return `${base}_${suffix}`.slice(0, 45);
};
