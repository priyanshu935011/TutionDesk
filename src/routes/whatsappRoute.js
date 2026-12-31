import express from "express";
import protect from "../middleware/authMiddleware.js";
import requireInstituteStaff from "../middleware/instituteStaffMiddleware.js";
import Institute from "../models/Institute.js";
import { getSessionStatus, initializeSession, logoutSession, sendMessage } from "../services/whatsappService.js";
import { getCache, setCache, clearCachePattern } from "../utils/cache.js";

const router = express.Router();

// Public Webhook receiver for Meta WhatsApp Cloud API (not protected by auth)
router.get("/webhook", (req, res) => {
  const mode = req.query["hub.mode"];
  const token = req.query["hub.verify_token"];
  const challenge = req.query["hub.challenge"];

  // Default to a fallback verification token if not set in environment
  const verifyToken = process.env.META_WHATSAPP_VERIFY_TOKEN || "classtech_verify_token";

  if (mode && token) {
    if (mode === "subscribe" && token === verifyToken) {
      console.log("Meta WhatsApp Webhook verified successfully.");
      return res.status(200).send(challenge);
    } else {
      console.warn("Meta WhatsApp Webhook verification failed: verify_token mismatch.");
      return res.sendStatus(403);
    }
  }
  return res.sendStatus(400);
});

router.post("/webhook", (req, res) => {
  const body = req.body;
  console.log("Meta WhatsApp Webhook event received:", JSON.stringify(body));

  // Meta expects a 200 OK response to avoid retry loops
  return res.sendStatus(200);
});

router.use(protect, requireInstituteStaff);

const getInstId = (req) => {
  const rawInst = req.user?.institute;
  let id = "";
  if (rawInst) {
    if (typeof rawInst === "object") {
      id = String(rawInst._id || rawInst.id || "").trim();
    } else {
      id = String(rawInst).trim();
    }
  }
  if (!id || id === "[object Object]") {
    if (req.user?.institute_id) {
      id = String(req.user.institute_id).trim();
    }
  }
  if ((!id || id === "[object Object]") && req.user?._id) {
    id = String(req.user._id).trim();
  }
  return (id && id !== "[object Object]") ? id : null;
};

const handleGetStatusAndSettings = async (req, res) => {
  try {
    let instituteId = getInstId(req);
    if (!instituteId) {
      return res.status(400).json({ message: "No institute associated with this account." });
    }

    let inst = await Institute.findById(instituteId);
    if (!inst) {
      inst = await Institute.findOne({ adminUser: instituteId });
    }
    if (inst) {
      instituteId = String(inst._id || inst.id);
    }

    const statusObj = await getSessionStatus(String(instituteId));

    let settings = await getCache(`institute:whatsapp_settings:${instituteId}`);
    if (!settings || Object.keys(settings).length === 0 || settings.absentAlertsEnabled === undefined) {
      if (!inst) {
        inst = await Institute.findById(instituteId);
      }
      settings = inst?.whatsappSettings || {
        absentAlertsEnabled: false,
        feeRemindersEnabled: false,
        feeReminderDaysBefore: 3,
        customMessageTemplate: "Dear Parent, your child {studentName} was marked absent on {date}.",
        feeReminderTemplate: "Dear {parentName}, this is a friendly reminder that INR {pendingAmount} is outstanding for student {studentName}'s tuition fee. Due date: {dueDate}. Thank you!",
      };
    }

    return res.json({
      ...statusObj,
      ...settings,
      settings,
    });
  } catch (error) {
    return res.status(500).json({ message: "Could not fetch WhatsApp status" });
  }
};

router.get("/status", handleGetStatusAndSettings);
router.get("/settings", handleGetStatusAndSettings);

router.post("/initialize", async (req, res) => {
  try {
    const instituteId = getInstId(req);
    if (!instituteId) {
      return res.status(400).json({ message: "No institute associated with this account." });
    }
    const status = await initializeSession(String(instituteId));
    return res.json(status);
  } catch (error) {
    console.error("WhatsApp initialization error:", error);
    return res.status(500).json({ message: "Could not initialize WhatsApp" });
  }
});

router.post("/logout", async (req, res) => {
  try {
    const instituteId = getInstId(req);
    if (!instituteId) {
      return res.status(400).json({ message: "No institute associated with this account." });
    }
    await logoutSession(String(instituteId));
    return res.json({ message: "WhatsApp logged out successfully." });
  } catch (error) {
    return res.status(500).json({ message: "Could not logout WhatsApp session" });
  }
});

const handleSaveSettings = async (req, res) => {
  try {
    let instituteId = getInstId(req);
    if (!instituteId) {
      return res.status(400).json({ message: "No institute associated with this account." });
    }
    const { absentAlertsEnabled, feeRemindersEnabled, feeReminderDaysBefore, customMessageTemplate, feeReminderTemplate, sendCredentialsEnabled } = req.body;
    let inst = await Institute.findById(instituteId);
    if (!inst) {
      inst = await Institute.findOne({ adminUser: instituteId });
    }
    if (!inst) {
      return res.status(404).json({ message: "Institute not found." });
    }
    instituteId = String(inst._id || inst.id);

    const updatedSettings = {
      absentAlertsEnabled: typeof absentAlertsEnabled === "boolean" ? absentAlertsEnabled : Boolean(inst.whatsappSettings?.absentAlertsEnabled),
      feeRemindersEnabled: typeof feeRemindersEnabled === "boolean" ? feeRemindersEnabled : Boolean(inst.whatsappSettings?.feeRemindersEnabled),
      feeReminderDaysBefore: feeReminderDaysBefore !== undefined ? Number(feeReminderDaysBefore) : Number(inst.whatsappSettings?.feeReminderDaysBefore ?? 3),
      customMessageTemplate: customMessageTemplate !== undefined ? String(customMessageTemplate) : (inst.whatsappSettings?.customMessageTemplate || ""),
      feeReminderTemplate: feeReminderTemplate !== undefined ? String(feeReminderTemplate) : (inst.whatsappSettings?.feeReminderTemplate || "Dear {parentName}, this is a friendly reminder that INR {pendingAmount} is outstanding for student {studentName}'s tuition fee. Due date: {dueDate}. Thank you!"),
      sendCredentialsEnabled: typeof sendCredentialsEnabled === "boolean" ? sendCredentialsEnabled : Boolean(inst.whatsappSettings?.sendCredentialsEnabled),
    };

    inst.whatsappSettings = updatedSettings;

    try {
      await inst.save();
    } catch (saveErr) {
      console.warn("Institute DB save warning:", saveErr);
    }

    try {
      await setCache(`institute:whatsapp_settings:${instituteId}`, updatedSettings, 315360000);
      await clearCachePattern("teacher:dashboard:*");
      await clearCachePattern("student:dashboard:*");
    } catch (cacheErr) {
      console.error("Cache update error in whatsapp settings:", cacheErr);
    }

    return res.json({
      message: "WhatsApp configuration saved successfully.",
      ...updatedSettings,
      settings: updatedSettings,
    });
  } catch (error) {
    console.error("Save WhatsApp settings error:", error);
    return res.status(500).json({ message: error?.message || "Could not save settings." });
  }
};

router.post("/settings", handleSaveSettings);
router.put("/settings", handleSaveSettings);

router.post("/test", async (req, res) => {
  try {
    const instituteId = getInstId(req);
    if (!instituteId) {
      return res.status(400).json({ message: "No institute associated with this account." });
    }
    const { phone, text } = req.body;
    if (!phone || !text) {
      return res.status(400).json({ message: "Phone and text are required." });
    }
    const result = await sendMessage(String(instituteId), phone, text);
    if (!result || !result.success) {
      return res.status(400).json({ message: result?.message || "Failed to send test message via Meta API." });
    }
    return res.json({ message: "Test message sent successfully." });
  } catch (error) {
    return res.status(400).json({ message: error.message || "Failed to send test message." });
  }
});

export default router;
