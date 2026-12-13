# Cloudflare Edge & Direct Postgres Pooler Setup for `api.classtech.in`

These two infrastructure steps activate the full Phase 3 speedups already wired into the backend code.

## 1. Cloudflare Edge Proxy (5 minutes — cuts Indian mobile latency by 40–70%)

1. In Cloudflare DNS for `classtech.in`, ensure the `api` CNAME record pointing to Railway is **Proxied (Orange Cloud)**.
2. Under **Speed → Optimization → Protocol Optimization**:
   - Enable **HTTP/3 (with QUIC)**
   - Enable **0-RTT Connection Resumption**
   - Enable **Brotli**
   - Enable **Early Hints**
3. Under **Caching → Tiered Cache**:
   - Enable **Smart Tiered Caching Topology**.
4. Under **Caching → Cache Rules**, add these 2 rules:

### Rule 1: Cache Public Store Catalog & Settings at Edge
- **When incoming requests match**:
  - Hostname equals `api.classtech.in`
  - AND URI Path starts with `/api/store/products` OR URI Path equals `/api/store/settings` OR URI Path equals `/api/store/pass/details`
  - AND Request Method equals `GET`
- **Then**:
  - Cache eligibility: **Eligible for cache**
  - Edge TTL: **Use cache-control header if present** (backend sends `s-maxage=300, stale-while-revalidate=3600`)

### Rule 2: Bypass Cache on All Mutations & Auth Routes
- **When incoming requests match**:
  - Request Method is NOT `GET`
  - OR Header `Authorization` is present (except public catalog paths above)
- **Then**:
  - Cache eligibility: **Bypass cache**

---

## 2. Supabase Direct Transaction Pooler (`SUPABASE_DB_URL`)

1. In Supabase Dashboard → **Project Settings → Database → Connection String → Transaction Pooler (Port 6543)**.
2. Copy the URI (`postgresql://postgres.<ref>:<password>@aws-0-<region>.pooler.supabase.com:6543/postgres`).
3. Add it as `SUPABASE_DB_URL` in Railway environment variables for the backend service.
4. `backend/src/config/pgPool.js` automatically detects `SUPABASE_DB_URL` on boot and routes hot read queries directly through Postgres (5–15 ms) while safely falling back to `@supabase/supabase-js` whenever unset.
