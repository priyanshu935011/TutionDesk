import { getOrSetSWR, deleteCache } from "../utils/cache.js";
import {
  getPostHogCustomerIntelligence,
  getStudentPostHogTimeline,
  resolvePostHogConfig,
} from "../services/posthogAnalyticsService.js";

/**
 * GET /api/admin/analytics/posthog?range=7d|30d|90d&refresh=true
 */
export const getAdminPostHogAnalytics = async (req, res) => {
  try {
    const rawRange = String(req.query.range || "30d").toLowerCase();
    const range = ["7d", "30d", "90d"].includes(rawRange) ? rawRange : "30d";
    const forceRefresh = req.query.refresh === "true";
    const cacheKey = `admin:analytics:posthog:${range}`;

    if (forceRefresh) {
      await deleteCache(cacheKey);
    }

    const data = await getOrSetSWR(
      cacheKey,
      () => getPostHogCustomerIntelligence(range),
      { ttlSeconds: 180, staleSeconds: 600 }
    );

    return res.json({ success: true, data });
  } catch (err) {
    console.error("[posthogAnalyticsController] getAdminPostHogAnalytics error:", err.message);
    return res.status(500).json({
      success: false,
      message: "Could not load PostHog customer intelligence",
    });
  }
};

/**
 * GET /api/admin/analytics/posthog/student/:studentId
 */
export const getAdminStudentPostHogTimeline = async (req, res) => {
  try {
    const { studentId } = req.params;
    const cacheKey = `admin:analytics:posthog:student:${studentId}`;
    const data = await getOrSetSWR(
      cacheKey,
      () => getStudentPostHogTimeline(studentId),
      { ttlSeconds: 60, staleSeconds: 180 }
    );
    return res.json({ success: true, data });
  } catch (err) {
    console.error("[posthogAnalyticsController] getAdminStudentPostHogTimeline error:", err.message);
    return res.status(500).json({
      success: false,
      message: "Could not load student activity timeline",
    });
  }
};

/**
 * GET /api/student-d2c/public-telemetry-config
 * Returns only the public write-only PostHog ingestion key (phc_...) and host
 * so Flutter can initialize PostHog without baking secrets or needing a rebuild on key rotation.
 */
export const getPublicTelemetryConfig = async (_req, res) => {
  const cfg = resolvePostHogConfig();
  return res.json({
    success: true,
    posthogApiKey: cfg.publicApiKey || "",
    posthogHost: cfg.ingestHost || "https://us.i.posthog.com",
  });
};
