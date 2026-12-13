import crypto from "crypto";

/**
 * Edge Cache + Weak ETag middleware for read-heavy GET endpoints.
 * - Sets CDN-friendly `Cache-Control` headers (`s-maxage` + `stale-while-revalidate`)
 * - Computes a fast weak ETag on JSON responses and returns `304 Not Modified` when matched.
 *
 * @param {object} options
 * @param {number} [options.maxAge=30] Browser cache max-age in seconds
 * @param {number} [options.sMaxAge=300] Shared CDN/Edge cache TTL in seconds (0 = private)
 * @param {number} [options.staleWhileRevalidate=3600] Stale-while-revalidate window in seconds
 * @param {boolean} [options.isPrivate=false] Set true for authenticated/per-user endpoints
 */
export const edgeCache = ({
  maxAge = 30,
  sMaxAge = 300,
  staleWhileRevalidate = 3600,
  isPrivate = false,
} = {}) => {
  return (req, res, next) => {
    if (req.method !== "GET") return next();
    if (req.query.nocache === "true" || req.query.refresh === "true") {
      res.set("Cache-Control", "no-store");
      return next();
    }

    const originalJson = res.json.bind(res);
    res.json = (body) => {
      if (res.statusCode >= 200 && res.statusCode < 300 && body !== undefined) {
        try {
          const serialized = JSON.stringify(body);
          const hash = crypto.createHash("sha1").update(serialized).digest("base64url").slice(0, 20);
          const etag = `W/"${hash}"`;
          res.set("ETag", etag);

          const cacheControl = isPrivate
            ? `private, max-age=${maxAge}, stale-while-revalidate=${staleWhileRevalidate}`
            : `public, max-age=${maxAge}, s-maxage=${sMaxAge}, stale-while-revalidate=${staleWhileRevalidate}`;
          res.set("Cache-Control", cacheControl);
          res.set("Vary", isPrivate ? "Authorization, Accept-Encoding" : "Accept-Encoding");

          const ifNoneMatch = req.headers["if-none-match"];
          if (ifNoneMatch && ifNoneMatch.trim() === etag) {
            return res.status(304).end();
          }
        } catch (_) {}
      }
      return originalJson(body);
    };

    return next();
  };
};

export default edgeCache;
