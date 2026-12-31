const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEX24_RE = /^[0-9a-f]{24}$/i;

/**
 * Drop-in replacement for mongoose.Types.ObjectId.isValid() on Supabase Postgres.
 * Accepts both standard Postgres UUIDs and legacy 24-char hex IDs.
 */
export const isValidId = (val) => {
  if (!val) return false;
  const s = String(val).trim();
  return UUID_RE.test(s) || HEX24_RE.test(s);
};

export default { Types: { ObjectId: { isValid: isValidId } }, isValidId };
