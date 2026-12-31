import axios from "axios";
import { supabase } from "../utils/supabase.js";

const RANGE_DAYS_MAP = {
  "7d": 7,
  "30d": 30,
  "90d": 90,
};

export function resolvePostHogConfig() {
  const projectId = String(process.env.POSTHOG_PROJECT_ID || "").trim();
  const personalApiKey = String(process.env.POSTHOG_PERSONAL_API_KEY || "").trim();
  const publicApiKey = String(process.env.POSTHOG_API_KEY || process.env.POSTHOG_KEY || "").trim();
  const rawHost = String(process.env.POSTHOG_QUERY_HOST || process.env.POSTHOG_HOST || "https://us.posthog.com").trim();
  // PostHog ingestion host is us.i.posthog.com / eu.i.posthog.com, whereas Query API host is us.posthog.com / eu.posthog.com
  const queryHost = rawHost
    .replace(/\/+$/, "")
    .replace("://us.i.posthog.com", "://us.posthog.com")
    .replace("://eu.i.posthog.com", "://eu.posthog.com");

  return {
    projectId,
    personalApiKey,
    publicApiKey,
    ingestHost: rawHost.replace(/\/+$/, ""),
    queryHost,
    isQueryConfigured: Boolean(projectId && personalApiKey),
    isIngestConfigured: Boolean(publicApiKey),
  };
}

/**
 * Executes a HogQL query against PostHog's Query API.
 */
export async function runHogQL(query, { timeoutMs = 10000 } = {}) {
  const cfg = resolvePostHogConfig();
  if (!cfg.isQueryConfigured) return null;

  const url = `${cfg.queryHost}/api/projects/${encodeURIComponent(cfg.projectId)}/query/`;
  const res = await axios.post(
    url,
    {
      query: {
        kind: "HogQLQuery",
        query,
      },
    },
    {
      headers: {
        Authorization: `Bearer ${cfg.personalApiKey}`,
        "Content-Type": "application/json",
      },
      timeout: timeoutMs,
    }
  );
  return {
    columns: Array.isArray(res.data?.columns) ? res.data.columns : [],
    results: Array.isArray(res.data?.results) ? res.data.results : [],
  };
}

/**
 * Computes authoritative Supabase hybrid KPIs (works even before PostHog keys are configured).
 */
async function fetchSupabaseHybridMetrics(days = 30) {
  const now = new Date();
  const sinceIso = new Date(now.getTime() - days * 24 * 60 * 60 * 1000).toISOString();
  const last1dIso = new Date(now.getTime() - 1 * 24 * 60 * 60 * 1000).toISOString();
  const last7dIso = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000).toISOString();
  const last30dIso = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000).toISOString();

  const [
    dauRes,
    wauRes,
    mauRes,
    newStudentsRes,
    paidOrdersRes,
    activePassesRes,
    activePremiumRes,
    goalDistRes,
    qotdAttemptsRes,
  ] = await Promise.all([
    supabase.from("students").select("id", { count: "exact", head: true }).gte("last_active_at", last1dIso),
    supabase.from("students").select("id", { count: "exact", head: true }).gte("last_active_at", last7dIso),
    supabase.from("students").select("id", { count: "exact", head: true }).gte("last_active_at", last30dIso),
    supabase.from("students").select("id", { count: "exact", head: true }).gte("created_at", sinceIso),
    supabase
      .from("orders")
      .select("id, total_amount, payment_method, payment_status, items, created_at")
      .in("payment_status", ["paid", "completed", "success"])
      .gte("created_at", sinceIso)
      .limit(2000),
    supabase
      .from("student_passes")
      .select("id", { count: "exact", head: true })
      .eq("status", "active")
      .gt("valid_until", now.toISOString()),
    supabase
      .from("student_entitlements")
      .select("id", { count: "exact", head: true })
      .eq("tier", "premium"),
    supabase
      .from("students")
      .select("goal, target_goal")
      .is("institute_id", null)
      .limit(5000),
    supabase
      .from("qotd_attempts")
      .select("id", { count: "exact", head: true })
      .gte("created_at", sinceIso)
      .then((r) => r)
      .catch(() => ({ count: 0 })),
  ]);

  const paidOrders = paidOrdersRes.data || [];
  let storeRevenue = 0;
  let bundleClaims = 0;
  let passClaims = 0;
  let paidOrderCount = 0;

  for (const ord of paidOrders) {
    const amt = Number(ord.total_amount || 0);
    if (amt > 0) {
      storeRevenue += amt;
      paidOrderCount++;
    }
    if (ord.payment_method === "classtech_pass") {
      passClaims++;
    }
    const items = Array.isArray(ord.items) ? ord.items : [];
    if (items.some((i) => String(i?.productType || i?.product_type || "").toLowerCase() === "bundle")) {
      bundleClaims++;
    }
  }

  const goalCounts = {};
  for (const row of goalDistRes.data || []) {
    const g = String(row.goal || row.target_goal || "Unassigned").trim() || "Unassigned";
    goalCounts[g] = (goalCounts[g] || 0) + 1;
  }
  const goalBreakdown = Object.entries(goalCounts)
    .map(([goal, count]) => ({ goal, count }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 10);

  const dau = Number(dauRes.count || 0);
  const wau = Number(wauRes.count || 0);
  const mau = Number(mauRes.count || 0);

  return {
    activeUsers: {
      dau,
      wau,
      mau,
      stickinessPct: mau > 0 ? Math.round((dau / mau) * 100) : 0,
    },
    newStudents: Number(newStudentsRes.count || 0),
    storeRevenue,
    paidOrderCount,
    bundleClaims,
    passClaims,
    activePasses: Number(activePassesRes.count || 0),
    activePremium: Number(activePremiumRes.count || 0),
    qotdAttempts: Number(qotdAttemptsRes?.count || 0),
    goalBreakdown,
  };
}

/**
 * Fetches full PostHog HogQL behavioral intelligence + merges Supabase hybrid KPIs.
 */
export async function getPostHogCustomerIntelligence(rangeKey = "30d") {
  const cleanRange = RANGE_DAYS_MAP[rangeKey] ? rangeKey : "30d";
  const days = RANGE_DAYS_MAP[cleanRange];
  const cfg = resolvePostHogConfig();

  const supabaseMetrics = await fetchSupabaseHybridMetrics(days);

  if (!cfg.isQueryConfigured) {
    return {
      range: cleanRange,
      days,
      posthogConnected: false,
      ingestConfigured: cfg.isIngestConfigured,
      setupMissing: [
        !cfg.projectId ? "POSTHOG_PROJECT_ID" : null,
        !cfg.personalApiKey ? "POSTHOG_PERSONAL_API_KEY" : null,
        !cfg.publicApiKey ? "POSTHOG_API_KEY" : null,
      ].filter(Boolean),
      kpis: {
        ...supabaseMetrics.activeUsers,
        totalEvents: 0,
        paywallConversionPct: 0,
      },
      supabase: supabaseMetrics,
      dailyTrend: [],
      funnels: {
        onboarding: [],
        monetization: [],
      },
      paywallSources: [],
      featureAdoption: [],
      topSearches: [],
      zeroResultSearches: [],
      peakHoursIst: Array.from({ length: 24 }, (_, hour) => ({ hour, events: 0 })),
      generatedAt: new Date().toISOString(),
    };
  }

  // Run 6 compact HogQL queries in parallel
  const [
    activityRes,
    dailyTrendRes,
    funnelCountsRes,
    featureRes,
    searchRes,
    hourlyRes,
  ] = await Promise.all([
    // 1. DAU / WAU / MAU + Total Events
    runHogQL(`
      SELECT
        countDistinctIf(distinct_id, timestamp >= now() - INTERVAL 1 DAY) AS dau,
        countDistinctIf(distinct_id, timestamp >= now() - INTERVAL 7 DAY) AS wau,
        countDistinctIf(distinct_id, timestamp >= now() - INTERVAL 30 DAY) AS mau,
        countIf(timestamp >= now() - INTERVAL ${days} DAY) AS total_events
      FROM events
      WHERE timestamp >= now() - INTERVAL ${Math.max(days, 30)} DAY
    `).catch(() => null),

    // 2. Daily Active Users trend
    runHogQL(`
      SELECT
        toDate(toTimeZone(timestamp, 'Asia/Kolkata')) AS day,
        countDistinct(distinct_id) AS users,
        count() AS events
      FROM events
      WHERE timestamp >= now() - INTERVAL ${days} DAY
      GROUP BY day
      ORDER BY day ASC
    `).catch(() => null),

    // 3. Funnel step unique-user counts + paywall sources
    runHogQL(`
      SELECT
        event,
        coalesce(properties.source, '') AS source,
        countDistinct(distinct_id) AS unique_users,
        count() AS total_count
      FROM events
      WHERE timestamp >= now() - INTERVAL ${days} DAY
        AND event IN (
          'onboarding_started',
          'onboarding_completed',
          'welcome_offer_viewed',
          'mystery_card_flipped',
          'welcome_offer_checkout_started',
          'paywall_viewed',
          'checkout_started',
          'payment_succeeded',
          'server_premium_activated',
          'server_pass_activated'
        )
      GROUP BY event, source
    `).catch(() => null),

    // 4. Feature adoption & AI quota exhaustion
    runHogQL(`
      SELECT
        event,
        coalesce(properties.tool, properties.feature, '') AS sub_feature,
        countDistinct(distinct_id) AS unique_users,
        count() AS total_events
      FROM events
      WHERE timestamp >= now() - INTERVAL ${days} DAY
        AND event IN (
          'note_opened',
          'note_saved_offline',
          'note_starred',
          'test_started',
          'test_submitted',
          'flashcard_session_started',
          'qotd_attempted',
          'ai_tool_used',
          'ai_quota_exhausted',
          'server_quota_exhausted',
          'bundle_claimed',
          'server_bundle_claimed',
          'share_card_shared'
        )
      GROUP BY event, sub_feature
      ORDER BY unique_users DESC
      LIMIT 30
    `).catch(() => null),

    // 5. Store search queries + zero-result searches
    runHogQL(`
      SELECT
        lower(trim(coalesce(properties.query, ''))) AS q,
        count() AS searches,
        countDistinct(distinct_id) AS users,
        countIf(toInt64OrZero(toString(properties.results_count)) = 0) AS zero_results
      FROM events
      WHERE timestamp >= now() - INTERVAL ${days} DAY
        AND event = 'store_search'
        AND length(trim(coalesce(properties.query, ''))) >= 2
      GROUP BY q
      ORDER BY searches DESC
      LIMIT 40
    `).catch(() => null),

    // 6. Peak study hours (IST)
    runHogQL(`
      SELECT
        toHour(toTimeZone(timestamp, 'Asia/Kolkata')) AS hour_ist,
        count() AS events
      FROM events
      WHERE timestamp >= now() - INTERVAL ${days} DAY
      GROUP BY hour_ist
      ORDER BY hour_ist ASC
    `).catch(() => null),
  ]);

  const actRow = activityRes?.results?.[0] || [];
  const phDau = Number(actRow[0] || 0);
  const phWau = Number(actRow[1] || 0);
  const phMau = Number(actRow[2] || 0);
  const totalEvents = Number(actRow[3] || 0);

  // Prefer PostHog active user counts when populated, else blend with Supabase
  const dau = phDau > 0 ? phDau : supabaseMetrics.activeUsers.dau;
  const wau = phWau > 0 ? phWau : supabaseMetrics.activeUsers.wau;
  const mau = phMau > 0 ? phMau : supabaseMetrics.activeUsers.mau;

  // Aggregate funnel counts
  const eventUniqueMap = new Map();
  const paywallSourceMap = new Map();
  for (const row of funnelCountsRes?.results || []) {
    const ev = String(row[0] || "");
    const src = String(row[1] || "").trim();
    const uCount = Number(row[2] || 0);
    eventUniqueMap.set(ev, (eventUniqueMap.get(ev) || 0) + uCount);
    if (ev === "paywall_viewed" && src) {
      paywallSourceMap.set(src, (paywallSourceMap.get(src) || 0) + uCount);
    }
  }

  const paidUsers = Math.max(
    eventUniqueMap.get("payment_succeeded") || 0,
    (eventUniqueMap.get("server_premium_activated") || 0) + (eventUniqueMap.get("server_pass_activated") || 0)
  );
  const paywallUsers = eventUniqueMap.get("paywall_viewed") || 0;
  const checkoutUsers = Math.max(
    eventUniqueMap.get("checkout_started") || 0,
    eventUniqueMap.get("welcome_offer_checkout_started") || 0
  );

  const onboardingFunnel = [
    { step: "Onboarding Completed", users: eventUniqueMap.get("onboarding_completed") || supabaseMetrics.newStudents },
    { step: "Mystery Vault Viewed", users: eventUniqueMap.get("welcome_offer_viewed") || 0 },
    { step: "Mystery Card Flipped", users: eventUniqueMap.get("mystery_card_flipped") || 0 },
    { step: "Direct Checkout Started", users: eventUniqueMap.get("welcome_offer_checkout_started") || 0 },
  ];

  const monetizationFunnel = [
    { step: "Paywall Viewed", users: paywallUsers },
    { step: "Checkout Started", users: checkoutUsers },
    { step: "Payment Succeeded", users: paidUsers },
  ];

  const featureLabels = {
    note_opened: "Notes & PDFs",
    note_saved_offline: "Offline Note Downloads",
    note_starred: "Starred Notes",
    test_started: "Test Series Started",
    test_submitted: "Test Series Completed",
    flashcard_session_started: "Revision Flashcards",
    qotd_attempted: "Question of the Day",
    ai_tool_used: "AI Tools",
    ai_quota_exhausted: "AI Quota Exhausted (Hot Leads)",
    server_quota_exhausted: "AI Quota Exhausted (Server)",
    bundle_claimed: "Bundle Claimed",
    server_bundle_claimed: "Bundle Claimed (Server)",
    share_card_shared: "Viral Share Cards",
  };

  const featureAdoption = (featureRes?.results || []).map((row) => {
    const ev = String(row[0] || "");
    const sub = String(row[1] || "").trim();
    const baseLabel = featureLabels[ev] || ev;
    return {
      event: ev,
      label: sub ? `${baseLabel} · ${sub}` : baseLabel,
      uniqueUsers: Number(row[2] || 0),
      totalEvents: Number(row[3] || 0),
      isHotLead: ev.includes("quota_exhausted"),
    };
  });

  const searchRows = (searchRes?.results || []).map((row) => ({
    query: String(row[0] || ""),
    searches: Number(row[1] || 0),
    users: Number(row[2] || 0),
    zeroResults: Number(row[3] || 0),
  }));

  const topSearches = searchRows.slice(0, 15);
  const zeroResultSearches = searchRows
    .filter((s) => s.zeroResults > 0)
    .sort((a, b) => b.zeroResults - a.zeroResults)
    .slice(0, 15);

  const hourMap = new Map();
  for (const row of hourlyRes?.results || []) {
    hourMap.set(Number(row[0]), Number(row[1] || 0));
  }
  const peakHoursIst = Array.from({ length: 24 }, (_, hour) => ({
    hour,
    events: hourMap.get(hour) || 0,
  }));

  const dailyTrend = (dailyTrendRes?.results || []).map((row) => ({
    day: String(row[0] || ""),
    users: Number(row[1] || 0),
    events: Number(row[2] || 0),
  }));

  const paywallSources = Array.from(paywallSourceMap.entries())
    .map(([source, users]) => ({ source, users }))
    .sort((a, b) => b.users - a.users)
    .slice(0, 8);

  return {
    range: cleanRange,
    days,
    posthogConnected: true,
    ingestConfigured: cfg.isIngestConfigured,
    setupMissing: [],
    kpis: {
      dau,
      wau,
      mau,
      stickinessPct: mau > 0 ? Math.round((dau / mau) * 100) : 0,
      totalEvents,
      paywallConversionPct: paywallUsers > 0 ? Math.round((paidUsers / paywallUsers) * 100) : 0,
    },
    supabase: supabaseMetrics,
    dailyTrend,
    funnels: {
      onboarding: onboardingFunnel,
      monetization: monetizationFunnel,
    },
    paywallSources,
    featureAdoption,
    topSearches,
    zeroResultSearches,
    peakHoursIst,
    generatedAt: new Date().toISOString(),
  };
}

/**
 * Fetches last 50 pseudonymous PostHog events for a specific student UUID.
 */
export async function getStudentPostHogTimeline(studentId) {
  const cleanId = String(studentId || "").replace(/[^a-zA-Z0-9_-]/g, "").trim();
  if (!cleanId) return { posthogConnected: false, events: [] };

  const cfg = resolvePostHogConfig();
  if (!cfg.isQueryConfigured) {
    return { posthogConnected: false, events: [] };
  }

  const res = await runHogQL(`
    SELECT
      event,
      timestamp,
      properties.$screen_name AS screen,
      properties.source AS source,
      properties.goal AS goal,
      properties.tool AS tool,
      properties.query AS search_query
    FROM events
    WHERE distinct_id = '${cleanId}'
    ORDER BY timestamp DESC
    LIMIT 50
  `).catch(() => null);

  const events = (res?.results || []).map((row) => ({
    event: String(row[0] || ""),
    timestamp: row[1],
    screen: row[2] || null,
    source: row[3] || null,
    goal: row[4] || null,
    tool: row[5] || null,
    searchQuery: row[6] || null,
  }));

  return {
    posthogConnected: true,
    studentId: cleanId,
    events,
  };
}
