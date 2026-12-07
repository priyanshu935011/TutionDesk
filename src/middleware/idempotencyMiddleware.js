import { getCache, setCache } from "../utils/cache.js";

// Tracks currently executing idempotent requests so concurrent retries coalesce cleanly
const inFlightRequests = new Map();

/**
 * Lightweight Idempotency Middleware for resilient mobile create/update retries.
 *
 * When a client sends an `X-Idempotency-Key` header on POST / PUT / PATCH / DELETE:
 * 1. If a completed response is already cached (10 min TTL), replays the exact
 *    status + JSON payload without executing the mutation twice.
 * 2. If the same key is still in flight, awaits the original execution and returns
 *    its result.
 * 3. Otherwise executes the route, caches 2xx JSON responses, and responds normally.
 */
export const idempotencyMiddleware = async (req, res, next) => {
  const method = String(req.method || "").toUpperCase();
  if (!["POST", "PUT", "PATCH", "DELETE"].includes(method)) {
    return next();
  }

  const rawKey = (req.headers["x-idempotency-key"] || "").toString().trim();
  if (!rawKey || rawKey.length < 8 || rawKey.length > 128) {
    return next();
  }

  const authSig = (req.headers.authorization || "").toString().slice(-16);
  const cacheKey = `idem:${method}:${req.originalUrl}:${authSig}:${rawKey}`;

  try {
    const cached = await getCache(cacheKey);
    if (cached && typeof cached === "object" && cached.statusCode) {
      res.setHeader("X-Idempotent-Replay", "true");
      return res.status(cached.statusCode).json(cached.body);
    }
  } catch (_) {}

  if (inFlightRequests.has(cacheKey)) {
    try {
      const existingResult = await inFlightRequests.get(cacheKey);
      if (existingResult && !res.headersSent) {
        res.setHeader("X-Idempotent-Replay", "true");
        return res.status(existingResult.statusCode).json(existingResult.body);
      }
    } catch (_) {
      // Fall through if original request threw
    }
  }

  let resolveInFlight;
  const inFlightPromise = new Promise((resolve) => {
    resolveInFlight = resolve;
  });
  inFlightRequests.set(cacheKey, inFlightPromise);

  const originalJson = res.json.bind(res);
  res.json = (body) => {
    const statusCode = res.statusCode || 200;
    if (statusCode >= 200 && statusCode < 300) {
      setCache(cacheKey, { statusCode, body }, 600).catch(() => {});
      resolveInFlight({ statusCode, body });
    } else {
      resolveInFlight(null);
    }
    inFlightRequests.delete(cacheKey);
    return originalJson(body);
  };

  res.on("close", () => {
    if (inFlightRequests.has(cacheKey)) {
      resolveInFlight(null);
      inFlightRequests.delete(cacheKey);
    }
  });

  return next();
};

export default idempotencyMiddleware;
