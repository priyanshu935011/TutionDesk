import "dotenv/config";
import path from "path";
import http from "http";
import { Server as SocketIOServer } from "socket.io";
import cors from "cors";
import express from "express";
import helmet from "helmet";
import compression from "compression";
import connectDB from "./config/db.js";
import protect, { initializeUptimeTracking } from "./middleware/authMiddleware.js";
import { globalLimiter, authLimiter } from "./middleware/rateLimiter.js";
import authRoutes from "./routes/authRoutes.js";
import adminRoutes from "./routes/adminRoutes.js";
import batchRoutes from "./routes/batchRoutes.js";
import dashboardRoutes from "./routes/dashboardRoutes.js";
import studentAuthRoutes from "./routes/studentAuthRoutes.js";
import studentPortalRoutes from "./routes/studentPortalRoutes.js";
import studentRoutes from "./routes/studentRoutes.js";
import teacherRoutes from "./routes/teacherRoutes.js";
import whatsappRoute from "./routes/whatsappRoute.js";
import cronRoute from "./routes/cronRoute.js";
import noticeRoutes from "./routes/noticeRoutes.js";
import publicRoutes from "./routes/publicRoutes.js";
import leadRoutes from "./routes/leadRoutes.js";
import paymentRoutes from "./routes/paymentRoutes.js";
import videoRoutes from "./routes/videoRoutes.js";
import aiRoutes from "./routes/aiRoutes.js";
import testSeriesRoutes from "./routes/testSeriesRoutes.js";
import salesRoutes from "./routes/salesRoutes.js";
import supportRoutes from "./routes/supportRoutes.js";
import storeRoutes from "./routes/storeRoutes.js";
import directRegistrationRoutes from "./routes/directRegistrationRoutes.js";
import privacyRoutes from "./routes/privacyRoutes.js";
import marketingRoutes from "./routes/marketingRoutes.js";
import studentD2cRoutes from "./routes/studentD2cRoutes.js";
import flashcardRoutes from "./routes/flashcardRoutes.js";
import careerRoutes from "./routes/careerRoutes.js";
import aiTutorRoutes from "./routes/aiTutorRoutes.js";
import mistakeBookRoutes from "./routes/mistakeBookRoutes.js";
import doubtRoutes from "./routes/doubtRoutes.js";
import agentRoutes from "./routes/agentRoutes.js";
import { registerVoiceTutorSocket } from "./sockets/voiceTutorSocket.js";
import SystemSetting from "./models/SystemSetting.js";
import { initializeSupabaseStorage } from "./utils/supabaseModel.js";
import { startAttendanceReminderScheduler } from "./services/attendanceReminderService.js";
import { startStreakMidnightResetScheduler } from "./services/streakService.js";
import { startDpdpRetentionScheduler } from "./services/dpdpRetentionService.js";
import { startTestSeriesAgentLoop } from "./services/agentService.js";
import { flushMemoryCache, clearCachePattern } from "./utils/cache.js";

import { errorLoggerMiddleware, globalErrorHandler } from "./middleware/errorLoggerMiddleware.js";
import { idempotencyMiddleware } from "./middleware/idempotencyMiddleware.js";
import { initTelemetry } from "./utils/telemetry.js";

connectDB();
initTelemetry();

const app = express();
const server = http.createServer(app);

const allowedOrigins = [
  process.env.CLIENT_URL,
  ...(process.env.ALLOWED_ORIGINS ? process.env.ALLOWED_ORIGINS.split(",") : []),
  "http://localhost:5173",
  "http://127.0.0.1:5173",
  "http://localhost:3000",
  "http://localhost:8080",
].filter(Boolean).map(url => url.trim().replace(/\/$/, ""));

const checkOrigin = (origin, callback) => {
  if (!origin) {
    return callback(null, true);
  }
  const normalized = origin.replace(/\/$/, "");
  const isStrictClassTechDomain =
    normalized === "https://classtech.in" ||
    /^https:\/\/[a-z0-9-]+\.classtech\.in$/i.test(normalized);
  const isLocalDev =
    /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(normalized);
  const isAllowed =
    allowedOrigins.includes(normalized) ||
    isLocalDev ||
    isStrictClassTechDomain;
  if (isAllowed) {
    return callback(null, true);
  }
  return callback(null, false);
};

// Ultra-Low Latency WebSocket Server for Voice Tutor & Realtime Streaming
const io = new SocketIOServer(server, {
  cors: {
    origin: checkOrigin,
    methods: ["GET", "POST"],
    credentials: true,
  },
  path: "/socket.io",
  transports: ["websocket", "polling"],
});

registerVoiceTutorSocket(io);

app.set("trust proxy", 1); // Trust first-hop proxy (e.g. Render, Nginx, Heroku)

app.use(
  helmet({
    crossOriginResourcePolicy: { policy: "cross-origin" },
    contentSecurityPolicy: false,
    frameguard: false,
  })
);
app.use(
  cors({
    origin: checkOrigin,
    credentials: true,
  })
);
app.use(compression());
app.use(express.json({
  limit: "15mb",
  verify: (req, _res, buf) => {
    if (req.originalUrl && req.originalUrl.includes("/webhook")) {
      req.rawBody = buf.toString("utf8");
    }
  },
}));
app.use(express.urlencoded({ limit: "15mb", extended: true }));
app.use(globalLimiter);
app.use(idempotencyMiddleware);
app.use(errorLoggerMiddleware);
app.use("/uploads", express.static(path.join(process.cwd(), "uploads")));

app.get("/", (_, res) => {
  res.json({ message: "Coaching CRM API is running" });
});

app.get(["/health", "/api/health"], (_, res) => {
  res.json({ status: "ok", uptime: process.uptime(), timestamp: new Date() });
});

app.get(["/flush-cache", "/api/flush-cache"], protect, async (req, res) => {
  if (req.user?.role !== "super_admin") {
    return res.status(403).json({ message: "Super Admin authorization required." });
  }
  try {
    flushMemoryCache();
    await clearCachePattern("*");
    return res.json({ status: "ok", message: "Memory (RAM) & Redis caches flushed successfully" });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

app.get("/ads.txt", async (req, res) => {
  try {
    const setting = await SystemSetting.findOne({ key: "ads_settings" });
    if (setting && setting.value) {
      let val = setting.value;
      if (typeof val === "string") {
        try { val = JSON.parse(val); } catch(e) { val = {}; }
      }
      if (val.adsTxtContent) {
        res.setHeader("Content-Type", "text/plain");
        return res.send(val.adsTxtContent);
      }
    }
    res.setHeader("Content-Type", "text/plain");
    return res.send("google.com, pub-0000000000000000, DIRECT, f08c47fec0942fa0");
  } catch (err) {
    res.setHeader("Content-Type", "text/plain");
    return res.send("google.com, pub-0000000000000000, DIRECT, f08c47fec0942fa0");
  }
});

app.use(["/auth", "/api/auth"], authLimiter, authRoutes);
app.use(["/admin", "/api/admin"], adminRoutes);
app.use(["/batches", "/api/batches"], batchRoutes);
app.use(["/students", "/api/students"], studentRoutes);
app.use(["/dashboard", "/api/dashboard"], dashboardRoutes);
app.use(["/teacher", "/teachers", "/api/teacher", "/api/teachers"], teacherRoutes);
app.use(["/student/auth", "/student-auth", "/api/student/auth", "/api/student-auth"], authLimiter, studentAuthRoutes);
app.use(["/student-portal", "/api/student-portal"], studentPortalRoutes);
app.use("/student", (req, res, next) => {
  if (req.path.startsWith("/auth")) {
    return studentAuthRoutes(req, res, next);
  }
  return studentPortalRoutes(req, res, next);
});
app.use("/api/student", (req, res, next) => {
  if (req.path.startsWith("/auth")) {
    return studentAuthRoutes(req, res, next);
  }
  return studentPortalRoutes(req, res, next);
});
app.use("/whatsapp", whatsappRoute);
app.use("/api/whatsapp", whatsappRoute);
app.use("/cron", cronRoute);
app.use("/api/cron", cronRoute);
app.use("/notices", noticeRoutes);
app.use("/api/notices", noticeRoutes);
app.use("/api/public", publicRoutes);
app.use("/public", publicRoutes);
app.use("/api/leads", leadRoutes);
app.use("/leads", leadRoutes);
app.use("/api/payments", paymentRoutes);
app.use("/payments", paymentRoutes);
app.use("/api/payment", paymentRoutes);
app.use("/payment", paymentRoutes);
app.use(["/videos", "/api/videos"], videoRoutes);
app.use("/ai", aiRoutes);
app.use("/api/ai", aiRoutes);
app.use(["/test-series", "/api/test-series"], testSeriesRoutes);
app.use(["/sales", "/api/sales"], salesRoutes);
app.use(["/support", "/api/support"], supportRoutes);
app.use(["/store", "/api/store"], storeRoutes);
app.use(["/direct-registration", "/api/direct-registration"], directRegistrationRoutes);
app.use(["/privacy", "/api/privacy"], privacyRoutes);
app.use(["/marketing", "/api/marketing"], marketingRoutes);
app.use(["/student-d2c", "/api/student-d2c", "/api/v2/student-d2c"], studentD2cRoutes);
app.use(["/flashcards", "/api/flashcards"], flashcardRoutes);
app.use(["/career", "/api/career", "/api/v2/career"], careerRoutes);
app.use(["/ai-tutor", "/api/ai-tutor", "/api/v2/ai-tutor"], aiTutorRoutes);
app.use(["/mistake-book", "/api/mistake-book", "/api/v2/mistake-book"], mistakeBookRoutes);
app.use(["/doubts", "/api/doubts", "/api/v2/doubts"], doubtRoutes);
app.use(["/agents", "/api/agents"], agentRoutes);

app.get("/debug-sentry", protect, function mainHandler(req, res) {
  if (process.env.NODE_ENV === "production" || req.user?.role !== "super_admin") {
    return res.status(403).json({ message: "Forbidden" });
  }
  throw new Error("My first Sentry error!");
});

app.use(globalErrorHandler);

const PORT = process.env.PORT || 8080;

initializeSupabaseStorage().then(() => {
  server.listen(PORT, () => {
    console.log(`Server running on port ${PORT}`);
    flushMemoryCache();
    clearCachePattern("*").catch(() => {});
    startAttendanceReminderScheduler();
    startDpdpRetentionScheduler();
    startStreakMidnightResetScheduler();
    if (process.env.DISABLE_INPROCESS_TEST_SERIES_AGENT !== "true") {
      startTestSeriesAgentLoop();
    }
  });
}).catch(err => {
  console.error("Failed to initialize Supabase storage sync:", err);
  server.listen(PORT, () => {
    console.log(`Server running on port ${PORT}`);
    startAttendanceReminderScheduler();
    startDpdpRetentionScheduler();
    startStreakMidnightResetScheduler();
    if (process.env.DISABLE_INPROCESS_TEST_SERIES_AGENT !== "true") {
      startTestSeriesAgentLoop();
    }
  });
});

initializeUptimeTracking();
