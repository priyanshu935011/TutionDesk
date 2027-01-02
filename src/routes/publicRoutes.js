import express from "express";
import multer from "multer";
import Institute from "../models/Institute.js";
import { generateTuitionHTML } from "../services/netlifyService.js";
import SystemSetting from "../models/SystemSetting.js";
import { getPublicLeadForm, submitPublicLead, uploadLeadFile, getPublicLeadFormByShortId } from "../controllers/leadController.js";
import { getPublicPages, getPublicPageBySlug } from "../controllers/pageController.js";
import { submitContactMessage, getContactDetails } from "../controllers/contactController.js";
import { contactLimiter } from "../middleware/rateLimiter.js";
import { getPublicTodayTheme } from "../controllers/themeCalendarController.js";
import { getPublicPaymentOrder, verifyPublicPaymentOrder } from "../controllers/paymentController.js";
import { getPublicDpdpNotice } from "../controllers/privacyController.js";
import { getCache, setCache, getOrSetSWR } from "../utils/cache.js";

const ALLOWED_PUBLIC_UPLOAD_MIMES = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/gif",
  "application/pdf",
]);

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    if (ALLOWED_PUBLIC_UPLOAD_MIMES.has(file.mimetype)) {
      return cb(null, true);
    }
    return cb(new Error("Unsupported file type. Only images and PDFs are allowed."));
  },
});

const router = express.Router();

// GET public website metadata or full HTML for a given tuition slug
router.get("/website/:slug", async (req, res) => {
  try {
    const rawSlug = req.params.slug;
    if (!rawSlug) {
      return res.status(400).json({ message: "Slug is required." });
    }

    const sanitizedSlug = rawSlug.toLowerCase().trim();

    // Query institute by slug with Redis cache (avoids repeated full-table scans)
    const slugCacheKey = `public:website:slug:${sanitizedSlug}`;
    let institute = await getCache(slugCacheKey);
    if (!institute) {
      const institutes = await Institute.find({});
      institute = institutes.find(
        (inst) => inst.websiteConfig?.slug?.toLowerCase() === sanitizedSlug || inst.name.toLowerCase().replace(/[^a-z0-9-]/g, "-") === sanitizedSlug
      );
      if (institute) {
        await setCache(slugCacheKey, institute, 300).catch(() => {});
      }
    }

    if (!institute) {
      return res.status(404).json({ message: "Tuition website not found." });
    }

    const config = institute.websiteConfig || {};

    if (req.query.format === "html") {
      const html = generateTuitionHTML({
        instituteName: institute.name,
        ownerName: institute.ownerName,
        slug: config.slug || sanitizedSlug,
        headline: config.headline,
        subheadline: config.subheadline,
        aboutText: config.aboutText,
        bannerUrl: config.bannerUrl,
        logoUrl: institute.logoUrl,
        contactPhone: config.contactPhone || institute.adminPhone,
        adminEmail: institute.adminEmail,
        contactAddress: config.contactAddress,
        clientUrl: process.env.CLIENT_URL || "http://localhost:5173",
      });
      res.setHeader("Content-Type", "text/html");
      return res.send(html);
    }

    return res.json({
      institute: {
        _id: institute._id,
        name: institute.name,
        ownerName: institute.ownerName,
        adminEmail: institute.adminEmail,
        adminPhone: institute.adminPhone,
        logoUrl: institute.logoUrl,
        tuitionType: institute.tuitionType,
      },
      websiteConfig: config,
    });
  } catch (error) {
    console.error("Public website route error:", error);
    return res.status(500).json({ message: "Could not fetch public website." });
  }
});

// Public lead form routes
router.get("/lead-forms/short/:shortId", getPublicLeadFormByShortId);
router.get("/lead-forms/:id", getPublicLeadForm);
router.post("/lead-forms/:id/submit", submitPublicLead);
router.post("/website/upload", contactLimiter, upload.single("file"), uploadLeadFile);

// Public custom pages routes
router.get("/pages", getPublicPages);
router.get("/pages/:slug", getPublicPageBySlug);

// Public contact submission
router.post("/contact", contactLimiter, submitContactMessage);
router.get("/contact-details", getContactDetails);

// Public AdSense configuration (SWR cached 5m)
router.get("/ads-config", async (req, res) => {
  try {
    const payload = await getOrSetSWR(
      "public:ads_config:v1",
      async () => {
        const setting = await SystemSetting.findOne({ key: "ads_settings" });
        if (!setting) {
          return { enableAds: false, adsenseClientId: "", adsenseCodeSnippet: "" };
        }
        let val = setting.value;
        if (typeof val === "string") {
          try { val = JSON.parse(val); } catch (e) { val = {}; }
        }
        return {
          enableAds: !!val.enableAds,
          adsenseClientId: val.adsenseClientId || "",
          adsenseCodeSnippet: val.adsenseCodeSnippet || "",
        };
      },
      { ttlSeconds: 300, staleSeconds: 3600 }
    );
    return res.json(payload);
  } catch (error) {
    console.error("Public ads-config route error:", error);
    return res.status(500).json({ message: "Could not fetch public ads config." });
  }
});

// Public website settings (SWR cached 5m)
router.get("/website-settings", async (req, res) => {
  try {
    const payload = await getOrSetSWR(
      "public:website_settings:v1",
      async () => {
        const setting = await SystemSetting.findOne({ key: "website_settings" });
        if (!setting) {
          return { customMetaTags: "" };
        }
        let val = setting.value;
        if (typeof val === "string") {
          try { val = JSON.parse(val); } catch (e) { val = {}; }
        }
        return {
          customMetaTags: val.customMetaTags || "",
        };
      },
      { ttlSeconds: 300, staleSeconds: 3600 }
    );
    return res.json(payload);
  } catch (error) {
    console.error("Public website-settings route error:", error);
    return res.status(500).json({ message: "Could not fetch public website settings." });
  }
});

// Public DPDP Rule 3 notice (English / Hindi)
router.get("/dpdp-notice", getPublicDpdpNotice);

// Public active Student AI Theme Calendar (IST date-resolved)
router.get("/theme-calendar/today", getPublicTodayTheme);

// Public Android/Mobile app version & remote force-update policy (SWR cached 2m)
router.get("/app-version", async (_req, res) => {
  try {
    const payload = await getOrSetSWR(
      "public:app_version:v1",
      async () => {
        let dbVal = {};
        try {
          const setting = await SystemSetting.findOne({ key: "app_version_config" });
          if (setting?.value) {
            dbVal = typeof setting.value === "string" ? JSON.parse(setting.value) : setting.value;
          }
        } catch (_) {}

        const envMin = Number(process.env.ANDROID_MIN_VERSION_CODE);
        const envLatest = Number(process.env.ANDROID_LATEST_VERSION_CODE);
        const minVersionCode =
          Number.isFinite(envMin) && envMin > 0
            ? envMin
            : Number(dbVal.minVersionCode || 1);
        const latestVersionCode =
          Number.isFinite(envLatest) && envLatest > 0
            ? envLatest
            : Number(dbVal.latestVersionCode || 105);
        const forceUpdate =
          process.env.ANDROID_FORCE_UPDATE === "true" || dbVal.forceUpdate === true;

        return {
          success: true,
          android: {
            minVersionCode,
            latestVersionCode,
            latestVersionName:
              process.env.ANDROID_LATEST_VERSION_NAME ||
              dbVal.latestVersionName ||
              "3.0.0",
            forceUpdate,
            updateMessage:
              process.env.ANDROID_UPDATE_MESSAGE ||
              dbVal.updateMessage ||
              "A newer, faster version of ClassTech is available on Google Play.",
            playStoreUrl:
              process.env.ANDROID_PLAY_STORE_URL ||
              dbVal.playStoreUrl ||
              "https://play.google.com/store/apps/details?id=com.classtech.classtech_tuition",
          },
        };
      },
      { ttlSeconds: 120, staleSeconds: 1800 }
    );
    return res.json(payload);
  } catch (error) {
    console.error("Public app-version route error:", error);
    return res.status(200).json({
      success: false,
      android: {
        minVersionCode: 1,
        latestVersionCode: 105,
        latestVersionName: "3.0.0",
        forceUpdate: false,
        playStoreUrl:
          "https://play.google.com/store/apps/details?id=com.classtech.classtech_tuition",
      },
    });
  }
});

// Public payment checkout & verification routes
router.get("/pay/:orderId", getPublicPaymentOrder);
router.post("/pay/:orderId/verify", verifyPublicPaymentOrder);

export default router;
