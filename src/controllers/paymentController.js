import mongoose from "../utils/idValidator.js";
import SystemSetting from "../models/SystemSetting.js";
import { getInstituteWalletBalance, getInstituteMessageCharge, getSupabaseInstituteRow } from "../services/whatsappService.js";
import { supabase, updateInstituteWalletBalanceMetadata, updateInstituteAiWalletBalanceMetadata, readInstitutesMetadata, writeInstitutesMetadata } from "../utils/supabaseModel.js";
import { clearCachePattern } from "../utils/cache.js";
import { sendRenewalReceiptEmail, invalidateSmtpConfigCache } from "../utils/mailer.js";
import nodemailer from "nodemailer";
import CashfreePayment from "../models/CashfreePayment.js";
import Institute from "../models/Institute.js";
import User from "../models/User.js";
import { resolveSubscriptionEnd } from "../utils/subscription.js";
import WhatsappLog from "../models/WhatsappLog.js";
import AiUsageLog from "../models/AiUsageLog.js";
import Order from "../models/Order.js";
import Note from "../models/Note.js";
import { getInstituteAiDetails } from "../services/aiService.js";
import axios from "axios";
import crypto from "crypto";

export const getClientBaseUrl = (req) => {
  const origin = req?.headers?.origin || req?.headers?.referer;
  if (origin && !origin.includes("railway.app")) {
    try {
      const u = new URL(origin);
      let proto = u.protocol;
      if (!u.hostname.includes("localhost") && !u.hostname.includes("127.0.0.1") && proto === "http:") {
        proto = "https:";
      }
      return `${proto}//${u.host}`;
    } catch (_) {}
  }
  let base = process.env.CLIENT_URL || "https://classtech.in";
  if (!base.includes("localhost") && !base.includes("127.0.0.1") && base.startsWith("http://")) {
    base = base.replace(/^http:\/\//i, "https://");
  }
  return base;
};

export const getCashfreeConfig = async () => {
  const setting = await SystemSetting.findOne({ key: "cashfree_settings" });
  if (!setting || !setting.value) {
    if (process.env.CASHFREE_APP_ID && process.env.CASHFREE_SECRET_KEY) {
      return {
        appId: process.env.CASHFREE_APP_ID,
        secretKey: process.env.CASHFREE_SECRET_KEY,
        environment: process.env.CASHFREE_ENVIRONMENT || "sandbox",
      };
    }
    throw new Error("Cashfree API credentials are not configured by the super admin.");
  }
  let val = setting.value;
  if (typeof val === "string") {
    try {
      val = JSON.parse(val);
    } catch (e) {
      val = {};
    }
  }
  return val; // { appId, secretKey, environment }
};

export const getBaseUrl = (environment) => {
  const env = String(environment || "").trim().toLowerCase();
  return env === "production" || env === "live"
    ? "https://api.cashfree.com/pg"
    : "https://sandbox.cashfree.com/pg";
};

export const creditInstituteWallet = async (instituteId, amount) => {
  const addAmount = Number(amount || 0);
  if (addAmount <= 0) return 0;

  const cleanInstId = String(instituteId?._id || instituteId?.id || instituteId || "").trim();
  if (!cleanInstId) return 0;

  let institute = null;
  try {
    institute = await Institute.findById(cleanInstId);
  } catch (_) {}
  if (!institute) {
    try {
      institute = await Institute.findOne({
        $or: [{ _id: cleanInstId }, { id: cleanInstId }, { adminUser: cleanInstId }]
      });
    } catch (_) {}
  }

  const currentBal = await getInstituteWalletBalance(cleanInstId, institute?.walletBalance || 0);
  const newBal = Number((currentBal + addAmount).toFixed(2));

  // 1. Direct update to Supabase 'institutes' table
  try {
    const sbRow = await getSupabaseInstituteRow(cleanInstId);
    const targetSbId = sbRow?.id || cleanInstId;
    await supabase
      .from("institutes")
      .update({
        wallet_balance: newBal,
        walletbalance: newBal,
        walletBalance: newBal
      })
      .eq("id", targetSbId);
  } catch (sbErr) {
    console.error("[creditInstituteWallet] Supabase balance update error:", sbErr.message);
  }

  // 2. Update MongoDB / Model Institute document
  try {
    if (institute) {
      institute.walletBalance = newBal;
      if (typeof institute.save === "function") {
        await institute.save();
      }
    } else {
      await Institute.updateOne({ _id: cleanInstId }, { $set: { walletBalance: newBal } });
    }
  } catch (mErr) {
    console.error("[creditInstituteWallet] Institute document update error:", mErr.message);
  }

  // 3. Update metadata JSON
  updateInstituteWalletBalanceMetadata(cleanInstId, newBal);
  if (institute && institute._id) updateInstituteWalletBalanceMetadata(institute._id, newBal);
  if (institute && institute.id) updateInstituteWalletBalanceMetadata(institute.id, newBal);

  // 4. Invalidate caches
  await clearCachePattern("teacher:dashboard:*").catch(() => {});
  await clearCachePattern("institute:*").catch(() => {});

  return newBal;
};

export const creditInstituteAiWallet = async (instituteId, amount) => {
  const addAmount = Number(amount || 0);
  if (addAmount <= 0) return 0;

  const cleanInstId = String(instituteId?._id || instituteId?.id || instituteId || "").trim();
  if (!cleanInstId) return 0;

  let institute = null;
  try {
    institute = await Institute.findById(cleanInstId);
  } catch (_) {}
  if (!institute) {
    try {
      institute = await Institute.findOne({
        $or: [{ _id: cleanInstId }, { id: cleanInstId }, { adminUser: cleanInstId }]
      });
    } catch (_) {}
  }

  const currentBal = Number(institute?.aiWalletBalance || 0);
  const newBal = Number((currentBal + addAmount).toFixed(2));

  // 1. Direct update to Supabase 'institutes' table
  try {
    const sbRow = await getSupabaseInstituteRow(cleanInstId);
    const targetSbId = sbRow?.id || cleanInstId;
    await supabase
      .from("institutes")
      .update({
        ai_wallet_balance: newBal,
        aiwalletbalance: newBal,
        aiWalletBalance: newBal
      })
      .eq("id", targetSbId);
  } catch (sbErr) {
    console.error("[creditInstituteAiWallet] Supabase AI balance update error:", sbErr.message);
  }

  // 2. Update Model Institute document
  try {
    if (institute) {
      institute.aiWalletBalance = newBal;
      if (typeof institute.save === "function") {
        await institute.save();
      }
    } else {
      await Institute.updateOne({ _id: cleanInstId }, { $set: { aiWalletBalance: newBal } });
    }
  } catch (mErr) {
    console.error("[creditInstituteAiWallet] Institute document update error:", mErr.message);
  }

  // 3. Update metadata JSON
  updateInstituteAiWalletBalanceMetadata(cleanInstId, newBal);
  if (institute && institute._id) updateInstituteAiWalletBalanceMetadata(institute._id, newBal);
  if (institute && institute.id) updateInstituteAiWalletBalanceMetadata(institute.id, newBal);

  // 4. Invalidate caches
  await clearCachePattern("teacher:dashboard:*").catch(() => {});
  await clearCachePattern("institute:*").catch(() => {});

  return newBal;
};

export const checkCashfreeOrderStatus = async (cfOrderId, config) => {
  if (!cfOrderId) return { status: "pending", rawData: {} };
  const { appId, secretKey, environment } = config;
  const cleanEnv = String(environment || "").trim().toLowerCase();
  const primaryBaseUrl = (cleanEnv === "production" || cleanEnv === "live")
    ? "https://api.cashfree.com/pg"
    : "https://sandbox.cashfree.com/pg";
  const alternateBaseUrl = primaryBaseUrl.includes("sandbox")
    ? "https://api.cashfree.com/pg"
    : "https://sandbox.cashfree.com/pg";

  const headers = {
    "Content-Type": "application/json",
    "x-api-version": "2023-08-01",
    "x-client-id": appId,
    "x-client-secret": secretKey,
  };

  const tryUrls = [primaryBaseUrl, alternateBaseUrl];

  for (const baseUrl of tryUrls) {
    try {
      // 1. Check main order entity FIRST (only fall over to alternate env if order itself is 404)
      const orderRes = await axios.get(`${baseUrl}/orders/${cfOrderId}`, { headers, timeout: 10000 });
      const orderData = orderRes.data || {};
      const orderStatus = String(orderData.order_status || "").toUpperCase();

      // 2. Check order payments list (v2023-08-01); never abort primary check if /payments 404s briefly
      let paymentsData = [];
      try {
        const payRes = await axios.get(`${baseUrl}/orders/${cfOrderId}/payments`, { headers, timeout: 10000 });
        paymentsData = Array.isArray(payRes.data) ? payRes.data : [];
      } catch (_) {
        paymentsData = [];
      }

      const hasSuccessPayment = paymentsData.some(
        (p) => String(p?.payment_status || "").toUpperCase() === "SUCCESS"
      );

      if (orderStatus === "PAID" || hasSuccessPayment) {
        return {
          status: "success",
          rawData: { ...orderData, payments: paymentsData },
        };
      } else if (["EXPIRED", "CANCELLED", "FAILED"].includes(orderStatus)) {
        return {
          status: "failed",
          rawData: { ...orderData, payments: paymentsData },
        };
      } else {
        return {
          status: "pending",
          rawData: { ...orderData, payments: paymentsData },
        };
      }
    } catch (err) {
      if (err.response?.status === 404) {
        continue;
      }
      console.error(`checkCashfreeOrderStatus error on ${baseUrl}:`, err.response?.data || err.message);
    }
  }

  return { status: "pending", rawData: {} };
};

/**
 * Polls Cashfree order status with short backoff to absorb UPI / NPCI settlement
 * latency (2–5s) when the native SDK returns immediately after payment.
 * Returns immediately on "success" or terminal "failed".
 */
export const verifyCashfreeOrderWithRetry = async (
  cfOrderId,
  config,
  { maxAttempts = 4, delayMs = 1500 } = {}
) => {
  let result = await checkCashfreeOrderStatus(cfOrderId, config);
  for (let attempt = 1; attempt < maxAttempts; attempt++) {
    if (result?.status !== "pending") break;
    await new Promise((r) => setTimeout(r, delayMs));
    result = await checkCashfreeOrderStatus(cfOrderId, config);
  }
  return result;
};

const getCoveragePlan = (planStr) => {
  if (!planStr) return "monthly";
  const str = String(planStr).toLowerCase();
  if (str.includes("half_yearly") || str.includes("halfyearly")) {
    return "half_yearly";
  }
  if (str.includes("yearly") || str.includes("annual")) {
    return "yearly";
  }
  if (str.includes("quarterly")) {
    return "quarterly";
  }
  return "monthly";
};

const getNextStartDate = (institute) => {
  if (institute?.subscriptionEnd) {
    const currentEnd = new Date(institute.subscriptionEnd);
    if (!isNaN(currentEnd.getTime()) && currentEnd.getTime() > Date.now()) {
      return currentEnd;
    }
  }

  const history = Array.isArray(institute?.subscriptionHistory) ? institute.subscriptionHistory : [];
  const lastHistory = history.slice().sort(
    (a, b) => new Date(b?.endDate).getTime() - new Date(a?.endDate).getTime()
  )[0];

  const lastEndDate = lastHistory ? new Date(lastHistory.endDate) : (institute?.subscriptionStart ? new Date(institute.subscriptionStart) : new Date());

  if (!lastEndDate || isNaN(lastEndDate.getTime()) || lastEndDate.getTime() < Date.now()) {
    return new Date();
  }
  return lastEndDate;
};

// Create dynamic payment order or recurring subscription mandate
export const createPaymentSession = async (req, res) => {
  try {
    const { plan, tier, type, billingDetails } = req.body;
    const instituteId = req.user.institute?._id || req.user.institute;

    if (!instituteId) {
      return res.status(400).json({ message: "Institute context is required." });
    }

    const institute = await Institute.findById(instituteId);
    if (!institute) {
      return res.status(404).json({ message: "Institute not found." });
    }

    // Trial exclusion check: "Dont give an option to renew in trial"
    if (institute.subscriptionPlan === "trial" || institute.status === "trial") {
      return res.status(400).json({
        message: "Subscription renewals are disabled for trial accounts. Please contact administrative support to transition your account."
      });
    }

    const config = await getCashfreeConfig();
    const { appId, secretKey, environment } = config;
    const baseUrl = getBaseUrl(environment);

    // Calculate billing amount based on institute subscriptionAmount and config default base price
    const basePrice = Number(institute.subscriptionAmount) || Number(config.defaultMonthlyPrice) || 1999;
    const { defaultMonthlyPrice, enableOffers, sixMonthsFreeMonths, twelveMonthsFreeMonths } = config;

    let amount = basePrice;
    let coveragePlan = "monthly";

    if (plan === "half_yearly" || plan === "quarterly") { // quarterly maps to 6 months here per UI
      coveragePlan = "half_yearly";
      const freeMonths = enableOffers !== false ? Number(sixMonthsFreeMonths || 1) : 0;
      amount = basePrice * (6 - freeMonths);
    } else if (plan === "yearly") {
      coveragePlan = "yearly";
      const freeMonths = enableOffers !== false ? Number(twelveMonthsFreeMonths || 2) : 0;
      amount = basePrice * (12 - freeMonths);
    } else {
      coveragePlan = "monthly";
      amount = basePrice;
    }

    const cfOrderId = "order_" + crypto.randomUUID().replace(/-/g, "");

    const headers = {
      "Content-Type": "application/json",
      "x-api-version": "2023-08-01",
      "x-client-id": appId,
      "x-client-secret": secretKey,
    };

    if (type === "recurring") {
      // Auto-renew subscription flow using Cashfree Subscriptions APIs
      const planId = `plan_${coveragePlan}_recurring`;
      
      // Attempt to ensure subscription plan exists
      try {
        await axios.post(`${baseUrl}/plans`, {
          plan_id: planId,
          plan_name: `Tuition ${coveragePlan.toUpperCase()} Auto-Renew`,
          plan_type: "PERIODIC",
          plan_currency: "INR",
          plan_intervals: 1,
          plan_interval_type: coveragePlan === "yearly" ? "YEAR" : (coveragePlan === "half_yearly" ? "HALF_YEAR" : "MONTH"),
          plan_amount: amount,
        }, { headers });
      } catch (err) {
        // Plan might already exist, which is safe to ignore
      }

      const subId = "sub_" + crypto.randomUUID().replace(/-/g, "");
      const subscriptionPayload = {
        subscription_id: subId,
        plan_details: { plan_id: planId },
        customer_details: {
          customer_id: String(instituteId),
          customer_phone: req.user.phone || "9999999999",
          customer_email: req.user.email || "support@classtech.com",
          customer_name: institute.name || "Tuition Admin",
        },
        notification_channels: ["EMAIL", "SMS"],
      };

      const response = await axios.post(`${baseUrl}/subscriptions`, subscriptionPayload, { headers });
      
      await CashfreePayment.create({
        institute: instituteId,
        instituteName: institute?.name || "Tuition",
        plan: coveragePlan,
        amount,
        type: "recurring",
        status: "pending",
        cfOrderId: subId,
        subscriptionId: subId,
        autoRenew: true,
        cfPaymentDetails: { billingDetails },
      });

      return res.json({
        type: "recurring",
        cfOrderId: subId,
        subscriptionId: subId,
        paymentLink: response.data.sub_payment_link || response.data.payment_link,
        environment,
      });

    } else {
      // One-time payment flow
      const clientBaseUrl = getClientBaseUrl(req);
      const returnUrl = (req.headers.origin || "").includes("8080")
        ? `${clientBaseUrl}/#/subscription-expired?verify_id=${cfOrderId}`
        : `${clientBaseUrl}/pay/${cfOrderId}?verify=true`;

      const orderPayload = {
        order_id: cfOrderId,
        order_amount: amount,
        order_currency: "INR",
        customer_details: {
          customer_id: String(instituteId),
          customer_name: institute.name || "Tuition Admin",
          customer_email: req.user.email || "support@classtech.com",
          customer_phone: req.user.phone || "9999999999",
        },
        order_meta: {
          return_url: returnUrl,
        },
      };

      const response = await axios.post(`${baseUrl}/orders`, orderPayload, { headers });

      await CashfreePayment.create({
        institute: instituteId,
        instituteName: institute?.name || "Tuition",
        plan: coveragePlan,
        amount,
        type: "one_time",
        status: "pending",
        cfOrderId,
        paymentSessionId: response.data.payment_session_id,
        autoRenew: false,
        cfPaymentDetails: { billingDetails },
      });

      return res.json({
        type: "one_time",
        cfOrderId,
        paymentSessionId: response.data.payment_session_id,
        paymentLink: `${clientBaseUrl}/pay/${cfOrderId}`,
        environment,
      });
    }
  } catch (error) {
    console.error("createPaymentSession error:", error.response?.data || error.message);
    return res.status(500).json({ message: error.response?.data?.message || "Could not generate payment session." });
  }
};

// Verify payment status (standard order check or subscription mandate status check)
export const verifyPayment = async (req, res) => {
  try {
    const { cfOrderId } = req.body;
    if (!cfOrderId) {
      return res.status(400).json({ message: "cfOrderId is required." });
    }
    const cleanOrderId = String(cfOrderId).trim();

    const payment = await CashfreePayment.findOne({
      $or: [
        { cfOrderId: cleanOrderId },
        { paymentSessionId: cleanOrderId },
        { _id: cleanOrderId }
      ]
    });

    if (!payment) {
      return res.status(404).json({ message: "Payment transaction record not found." });
    }

    const getPopulatedUser = async () => {
      if (req.user && (req.user._id || req.user.id)) {
        try {
          return await User.findById(req.user._id || req.user.id).populate("institute").select("-password");
        } catch (_) {}
      }
      return null;
    };

    // If already verified and marked as success, return immediately
    if (payment.status === "success") {
      const populatedUser = await getPopulatedUser();
      return res.json({ status: "success", payment, user: populatedUser });
    }

    const config = await getCashfreeConfig();
    let status = "pending";
    let rawData = {};

    if (payment.type === "recurring") {
      const { appId, secretKey, environment } = config;
      const baseUrl = getBaseUrl(environment);
      const headers = {
        "Content-Type": "application/json",
        "x-api-version": "2023-08-01",
        "x-client-id": appId,
        "x-client-secret": secretKey,
      };
      try {
        const response = await axios.get(`${baseUrl}/subscriptions/${payment.cfOrderId || cleanOrderId}`, { headers, timeout: 10000 });
        rawData = response.data;
        if (response.data.subscription_status === "ACTIVE") {
          status = "success";
        } else if (["CANCELLED", "COMPLETED", "SUSPENDED"].includes(response.data.subscription_status)) {
          status = "cancelled";
        }
      } catch (subErr) {
        console.error("verifyPayment recurring error:", subErr.response?.data || subErr.message);
      }
    } else {
      const result = await verifyCashfreeOrderWithRetry(payment.cfOrderId || cleanOrderId, config);
      status = result.status;
      rawData = result.rawData;
    }

    payment.status = status;
    if (rawData && Object.keys(rawData).length > 0) {
      payment.cfPaymentDetails = rawData;
    }
    await payment.save();

    if (status === "success") {
      const institute = await Institute.findById(payment.institute);
      if (institute) {
        const coveragePlan = getCoveragePlan(payment.plan);

        const nextStart = getNextStartDate(institute);
        const nextEnd = resolveSubscriptionEnd({
          subscriptionPlan: coveragePlan,
          subscriptionStart: nextStart,
          trialDays: 0,
        });

        institute.subscriptionPlan = coveragePlan;
        institute.subscriptionAmount = payment.amount;
        institute.subscriptionStart = nextStart;
        institute.subscriptionEnd = nextEnd;
        institute.status = "active";
        institute.subscriptionPaymentStatus = "paid";
        institute.subscriptionPaymentLink = "";
        institute.subscriptionPaidAt = new Date();
        institute.subscriptionPaidAmount = Number(payment.amount || institute.subscriptionAmount || 0);
        if (!institute.payoutApprovalStatus) {
          institute.payoutApprovalStatus = "pending";
        }

        if (!Array.isArray(institute.subscriptionHistory)) {
          institute.subscriptionHistory = [];
        }

        const alreadyAdded = institute.subscriptionHistory.some(
          (h) => String(h.note).includes(payment.cfOrderId || cleanOrderId)
        );

        if (!alreadyAdded) {
          institute.subscriptionHistory.unshift({
            plan: coveragePlan,
            amount: payment.amount,
            startDate: nextStart,
            endDate: nextEnd,
            trialDays: 0,
            note: `Paid Cashfree transaction Order ID: ${payment.cfOrderId || cleanOrderId}`,
          });
        }

        await institute.save();

        // Direct update to Supabase 'institutes' table
        try {
          const sbRow = await getSupabaseInstituteRow(String(payment.institute));
          const targetSbId = sbRow?.id || String(payment.institute);
          await supabase
            .from("institutes")
            .update({
              status: "active",
              subscription_plan: coveragePlan,
              subscriptionplan: coveragePlan,
              subscription_start: nextStart,
              subscriptionstart: nextStart,
              subscription_end: nextEnd,
              subscriptionend: nextEnd,
            })
            .eq("id", targetSbId);
        } catch (sbInstErr) {
          console.error("Supabase institute subscription update error:", sbInstErr.message);
        }

        try {
          await sendRenewalReceiptEmail(institute.adminEmail, institute.name, payment);
        } catch (receiptErr) {
          console.error("Receipt email error in verifyPayment:", receiptErr);
        }
        try {
          await clearCachePattern("teacher:dashboard:*");
          await clearCachePattern("student:dashboard:*");
          await clearCachePattern("institute:*");
        } catch (cacheErr) {
          console.error("Cache clear error in payment verify:", cacheErr);
        }
      }
    }

    const populatedUser = await getPopulatedUser();
    return res.json({ status, payment, user: populatedUser });
  } catch (error) {
    console.error("verifyPayment error:", error.response?.data || error.message);
    return res.status(500).json({ message: error.response?.data?.message || error.message || "Could not verify subscription transaction." });
  }
};

// Webhook endpoint for async updates from Cashfree
export const handleCashfreeWebhook = async (req, res) => {
  try {
    // 1. Verify Cashfree Webhook HMAC-SHA256 signature (x-webhook-signature + x-webhook-timestamp)
    const signature = req.headers["x-webhook-signature"];
    const timestamp = req.headers["x-webhook-timestamp"];
    const config = await getCashfreeConfig();
    if (!config?.secretKey || !signature || !timestamp) {
      return res.status(401).json({ message: "Missing webhook signature" });
    }
    const rawPayloadStr =
      typeof req.rawBody === "string"
        ? req.rawBody
        : Buffer.isBuffer(req.rawBody)
        ? req.rawBody.toString("utf8")
        : JSON.stringify(req.body || {});
    const expectedSig = crypto
      .createHmac("sha256", config.secretKey)
      .update(`${timestamp}${rawPayloadStr}`)
      .digest("base64");
    const sigBuf = Buffer.from(String(signature), "utf8");
    const expBuf = Buffer.from(expectedSig, "utf8");
    if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
      return res.status(401).json({ message: "Invalid webhook signature" });
    }

    const rawBody = req.body;
    const cfOrderId = rawBody?.data?.order?.order_id || rawBody?.data?.subscription?.subscription_id;
    if (cfOrderId) {
      const cleanOrderId = String(cfOrderId).trim();
      const payment = await CashfreePayment.findOne({
        $or: [
          { cfOrderId: cleanOrderId },
          { paymentSessionId: cleanOrderId },
          { _id: cleanOrderId }
        ]
      });

      if (payment) {
        // Idempotency guard: never double-credit an already-succeeded payment
        const wasAlreadySuccess = payment.status === "success";
        const type = rawBody?.type;
        if (type === "ORDER_PAID" || type === "SUBSCRIPTION_ACTIVE") {
          payment.status = "success";
        } else if (type === "ORDER_FAILED" || type === "SUBSCRIPTION_CANCELLED") {
          if (!wasAlreadySuccess) payment.status = "failed";
        }
        payment.cfPaymentDetails = rawBody;
        await payment.save();

        if (payment.status === "success" && !wasAlreadySuccess) {
          if (payment.type === "wallet_recharge") {
            // Correctly topup wallet balance
            await creditInstituteWallet(payment.institute, payment.amount);
          } else if (payment.type === "ai_wallet_recharge") {
            // Correctly topup AI credits balance
            await creditInstituteAiWallet(payment.institute, payment.amount);
          } else if (payment.institute) {
            const institute = await Institute.findById(payment.institute);
            if (institute) {
              const coveragePlan = getCoveragePlan(payment.plan);
              const nextStart = getNextStartDate(institute);
              const nextEnd = resolveSubscriptionEnd({
                subscriptionPlan: coveragePlan,
                subscriptionStart: nextStart,
                trialDays: 0,
              });

              institute.subscriptionPlan = coveragePlan;
              institute.subscriptionAmount = payment.amount;
              institute.subscriptionStart = nextStart;
              institute.subscriptionEnd = nextEnd;
              institute.status = "active";

              if (!Array.isArray(institute.subscriptionHistory)) {
                institute.subscriptionHistory = [];
              }
              const alreadyAdded = institute.subscriptionHistory.some(
                (h) => String(h.note).includes(cleanOrderId)
              );
              if (!alreadyAdded) {
                institute.subscriptionHistory.unshift({
                  plan: coveragePlan,
                  amount: payment.amount,
                  startDate: nextStart,
                  endDate: nextEnd,
                  trialDays: 0,
                  note: `Paid Cashfree Webhook transaction Order ID: ${cleanOrderId}`,
                });
              }
              await institute.save();

              try {
                const sbRow = await getSupabaseInstituteRow(String(payment.institute));
                const targetSbId = sbRow?.id || String(payment.institute);
                await supabase
                  .from("institutes")
                  .update({
                    status: "active",
                    subscription_plan: coveragePlan,
                    subscriptionplan: coveragePlan,
                    subscription_start: nextStart,
                    subscriptionstart: nextStart,
                    subscription_end: nextEnd,
                    subscriptionend: nextEnd,
                  })
                  .eq("id", targetSbId);
              } catch (_) {}

              try {
                await sendRenewalReceiptEmail(institute.adminEmail, institute.name, payment);
              } catch (receiptErr) {
                console.error("Receipt email error in webhook:", receiptErr);
              }
              try {
                await clearCachePattern("teacher:dashboard:*");
                await clearCachePattern("student:dashboard:*");
                await clearCachePattern("institute:*");
              } catch (cacheErr) {
                console.error("Cache clear error in payment webhook:", cacheErr);
              }
            }
          }
        }
      } else if (cleanOrderId.startsWith("store_") || cleanOrderId.startsWith("ORD-")) {
        const order = await Order.findOne({
          $or: [{ cfOrderId: cleanOrderId }, { orderNumber: cleanOrderId }],
        });
        if (order && order.paymentStatus !== "paid") {
          const type = rawBody?.type;
          const orderStatus = rawBody?.data?.order?.order_status;
          if (type === "ORDER_PAID" || orderStatus === "PAID") {
            order.paymentStatus = "paid";
            order.cfPaymentId = rawBody?.data?.payment?.cf_payment_id || cleanOrderId;
            let hasOffline = false;
            for (const item of order.items || []) {
              if (item.isDigital === false || item.productType === "offline") {
                hasOffline = true;
                continue;
              }
              const digitalUrl = String(item.digitalFileUrl || item.digital_file_url || "").trim();
              if (digitalUrl.toLowerCase().startsWith("flashcard_deck:")) {
                try {
                  const { cloneStoreFlashcardDeckForStudent } = await import("../services/flashcardService.js");
                  await cloneStoreFlashcardDeckForStudent({
                    templateDeckId: digitalUrl.slice("flashcard_deck:".length).trim(),
                    studentId: order.studentId,
                    instituteId: order.instituteId || null,
                    productTitle: item.title,
                    subject: item.subject || "",
                    topic: item.topic || "",
                  });
                } catch (_) {}
                continue;
              }
              const unlockedPdfUrl =
                item.notesPdfUrl ||
                (item.productType !== "test_series" && item.productType !== "offline" && item.productType !== "flashcards"
                  ? item.digitalFileUrl
                  : "");
              if (unlockedPdfUrl) {
                try {
                  await Note.create({
                    institute: order.instituteId || null,
                    createdBy: order.studentId,
                    title: item.notesTitle || item.title,
                    pdfUrl: unlockedPdfUrl,
                    pdfPublicId: `store_purchased_${order.orderNumber}`,
                    targetType: "student",
                    students: [order.studentId],
                    category: "Store Notes",
                    type: item.notesType || (item.productType && item.productType !== "notes" ? String(item.productType).replace(/[_-]+/g, " ") : "Chapter Notes"),
                    notesType: item.notesType || (item.productType && item.productType !== "notes" ? String(item.productType).replace(/[_-]+/g, " ") : "Chapter Notes"),
                    subject: item.subject || "",
                    topic: item.topic || "",
                    isPurchased: true,
                  });
                } catch (_) {}
              }
            }
            order.fulfillmentStatus = hasOffline ? "processing" : "fulfilled";
            await order.save();
          }
        }
      }
    }
    return res.status(200).json({ received: true });
  } catch (error) {
    console.error("handleCashfreeWebhook error:", error);
    return res.status(500).json({ error: error.message });
  }
};

// Get all Cashfree payments for Super Admin / Tech Admin
export const getAllPayments = async (req, res) => {
  try {
    const payments = await CashfreePayment.find().sort({ createdAt: -1 });
    return res.json(payments || []);
  } catch (error) {
    console.error("getAllPayments error:", error);
    return res.status(500).json({ message: "Could not fetch payments." });
  }
};

// Initiate refund for transaction (Super Admin / Tech Admin)
export const initiateRefund = async (req, res) => {
  try {
    const { id } = req.params;
    const payment = await CashfreePayment.findById(id);
    if (!payment) {
      return res.status(404).json({ message: "Payment record not found." });
    }

    if (payment.status !== "success") {
      return res.status(400).json({ message: "Only successful payments can be refunded." });
    }

    const config = await getCashfreeConfig();
    const { appId, secretKey, environment } = config;
    const baseUrl = getBaseUrl(environment);

    const headers = {
      "Content-Type": "application/json",
      "x-api-version": "2023-08-01",
      "x-client-id": appId,
      "x-client-secret": secretKey,
    };

    const refundId = "ref_" + crypto.randomUUID().replace(/-/g, "").substring(0, 10);
    const refundPayload = {
      refund_amount: payment.amount,
      refund_id: refundId,
      refund_note: "Initiated from Super Admin Panel",
    };

    const response = await axios.post(`${baseUrl}/orders/${payment.cfOrderId}/refunds`, refundPayload, { headers });

    payment.status = "refunded";
    payment.cfPaymentDetails = { ...payment.cfPaymentDetails, refundResponse: response.data };
    await payment.save();

    return res.json({ message: "Refund initiated successfully.", payment });
  } catch (error) {
    console.error("initiateRefund error:", error.response?.data || error.message);
    return res.status(500).json({ message: error.response?.data?.message || "Could not process refund via Cashfree." });
  }
};

// Cancel active Auto-Renew subscription mandate
export const cancelAutoRenew = async (req, res) => {
  try {
    const { id } = req.params;
    const payment = await CashfreePayment.findById(id);
    if (!payment || !payment.subscriptionId) {
      return res.status(404).json({ message: "Subscription record not found." });
    }

    const config = await getCashfreeConfig();
    const { appId, secretKey, environment } = config;
    const baseUrl = getBaseUrl(environment);

    const headers = {
      "Content-Type": "application/json",
      "x-api-version": "2023-08-01",
      "x-client-id": appId,
      "x-client-secret": secretKey,
    };

    // Cancel subscription
    const response = await axios.patch(
      `${baseUrl}/subscriptions/${payment.subscriptionId}`,
      { action: "CANCEL" },
      { headers }
    );

    payment.status = "cancelled";
    payment.cfPaymentDetails = { ...payment.cfPaymentDetails, cancelResponse: response.data };
    await payment.save();

    // Disable auto renew status on target Tuition/Institute
    const institute = await Institute.findById(payment.institute);
    if (institute) {
      institute.autoRenew = false;
      await institute.save();
    }

    return res.json({ message: "Subscription cancelled successfully.", payment });
  } catch (error) {
    console.error("cancelAutoRenew error:", error.response?.data || error.message);
    return res.status(500).json({ message: error.response?.data?.message || "Could not cancel subscription via Cashfree." });
  }
};

export const getCashfreeSettings = async (req, res) => {
  try {
    const setting = await SystemSetting.findOne({ key: "cashfree_settings" });
    const defaults = {
      appId: "",
      secretKey: "",
      environment: "sandbox",
      defaultMonthlyPrice: 1999,
      enableOffers: true,
      sixMonthsFreeMonths: 1,
      twelveMonthsFreeMonths: 2,
      minWalletTopup: 10,
    };
    if (!setting) {
      return res.json(defaults);
    }
    let val = setting.value;
    if (typeof val === "string") {
      try {
        val = JSON.parse(val);
      } catch (e) {
        val = {};
      }
    }
    const merged = { ...defaults, ...(val || {}) };
    return res.json(merged);
  } catch (error) {
    console.error("getCashfreeSettings error:", error);
    return res.status(500).json({ message: "Could not fetch Cashfree settings." });
  }
};

export const updateCashfreeSettings = async (req, res) => {
  try {
    const { appId, secretKey, environment, defaultMonthlyPrice, enableOffers, sixMonthsFreeMonths, twelveMonthsFreeMonths, minWalletTopup } = req.body;
    if (!appId || !secretKey || !environment) {
      return res.status(400).json({ message: "App ID, Secret Key and Environment are required." });
    }

    const updatedValue = {
      appId: appId.trim(),
      secretKey: secretKey.trim(),
      environment: environment.trim().toLowerCase(),
      defaultMonthlyPrice: Number(defaultMonthlyPrice || 1999),
      enableOffers: enableOffers !== false,
      sixMonthsFreeMonths: Number(sixMonthsFreeMonths || 1),
      twelveMonthsFreeMonths: Number(twelveMonthsFreeMonths || 2),
      minWalletTopup: minWalletTopup !== undefined ? Number(minWalletTopup) : 10,
    };

    let setting = await SystemSetting.findOne({ key: "cashfree_settings" });
    if (setting) {
      setting.value = updatedValue;
      if (typeof setting.markModified === "function") {
        setting.markModified("value");
      }
      await setting.save();
    } else {
      setting = await SystemSetting.create({
        key: "cashfree_settings",
        value: updatedValue,
        description: "Cashfree API gateway configuration credentials"
      });
    }

    return res.json(updatedValue);
  } catch (error) {
    console.error("updateCashfreeSettings error:", error);
    return res.status(500).json({ message: "Could not update Cashfree settings." });
  }
};

export const testGatewayConnection = async (req, res) => {
  try {
    const config = await getCashfreeConfig();
    const { appId, secretKey, environment } = config;
    const baseUrl = getBaseUrl(environment);

    const headers = {
      "Content-Type": "application/json",
      "x-api-version": "2023-08-01",
      "x-client-id": appId,
      "x-client-secret": secretKey,
    };

    const testOrderId = "test_" + crypto.randomUUID().replace(/-/g, "").substring(0, 10);
    const testPayload = {
      order_id: testOrderId,
      order_amount: 1,
      order_currency: "INR",
      customer_details: {
        customer_id: "test_customer",
        customer_name: "Test Admin",
        customer_email: "test@classtech.in",
        customer_phone: "9999999999",
      },
    };

    const response = await axios.post(`${baseUrl}/orders`, testPayload, { headers });

    if (response.data && response.data.payment_session_id) {
      return res.json({
        success: true,
        message: "Successfully authenticated with Cashfree Payment Gateway! API credentials are valid.",
        cfOrderId: testOrderId,
        paymentSessionId: response.data.payment_session_id,
        environment,
      });
    }

    return res.status(400).json({
      success: false,
      message: "Gateway responded but did not return session credentials.",
      raw: response.data,
    });
  } catch (error) {
    console.error("testGatewayConnection error:", error.response?.data || error.message);
    return res.status(400).json({
      success: false,
      message: error.response?.data?.message || error.message || "Failed to authenticate with Cashfree Gateway API.",
    });
  }
};

export const getPaymentDetailsForInstitute = async (req, res) => {
  try {
    const instituteId = req.user.institute?._id || req.user.institute;
    if (!instituteId) {
      return res.status(400).json({ message: "Institute context is required." });
    }

    const institute = await Institute.findById(instituteId);
    if (!institute) {
      return res.status(404).json({ message: "Institute not found." });
    }

    let config = { defaultMonthlyPrice: 1999, enableOffers: true, sixMonthsFreeMonths: 1, twelveMonthsFreeMonths: 2 };
    try {
      config = await getCashfreeConfig();
    } catch (e) {}

    const basePrice = Number(institute.subscriptionAmount) || Number(config.defaultMonthlyPrice) || 1999;
    
    return res.json({
      basePrice,
      enableOffers: config.enableOffers !== false,
      sixMonthsFreeMonths: Number(config.sixMonthsFreeMonths || 1),
      twelveMonthsFreeMonths: Number(config.twelveMonthsFreeMonths || 2),
      tuitionName: institute.name,
      plan: institute.subscriptionPlan,
      status: institute.status,
      allowedFeatures: institute.allowedFeatures || ["attendance", "notes", "marks", "tests", "whatsapp"],
      quizFeatureEnabled: institute.quizFeatureEnabled !== false,
    });
  } catch (error) {
    console.error("getPaymentDetailsForInstitute error:", error);
    return res.status(500).json({ message: "Could not fetch payment configuration details." });
  }
};

export const getSmtpSettings = async (req, res) => {
  try {
    const setting = await SystemSetting.findOne({ key: "smtp_settings" });
    const defaults = {
      host: process.env.SMTP_HOST || "",
      port: Number(process.env.SMTP_PORT) || 587,
      user: process.env.SMTP_USER || "",
      pass: process.env.SMTP_PASS || "",
      from: process.env.SMTP_FROM || '"Classtech" <support@classtech.in>',
      brevoApiKey: process.env.BREVO_API_KEY || "",
    };
    if (!setting) {
      return res.json(defaults);
    }
    let val = setting.value;
    if (typeof val === "string") {
      try {
        val = JSON.parse(val);
      } catch (e) {
        val = {};
      }
    }
    return res.json({
      host: val.host || defaults.host,
      port: Number(val.port) || defaults.port,
      user: val.user || defaults.user,
      pass: val.pass || defaults.pass,
      from: val.from || defaults.from,
      brevoApiKey: val.brevoApiKey || defaults.brevoApiKey,
    });
  } catch (error) {
    console.error("getSmtpSettings error:", error);
    return res.status(500).json({ message: "Could not retrieve SMTP settings." });
  }
};

export const updateSmtpSettings = async (req, res) => {
  try {
    const { host, port, user, pass, from, brevoApiKey } = req.body;

    const updatedValue = {
      host: host || "",
      port: Number(port) || 587,
      user: user || "",
      pass: pass || "",
      from: from || '"Classtech" <support@classtech.in>',
      brevoApiKey: brevoApiKey || "",
    };

    let setting = await SystemSetting.findOne({ key: "smtp_settings" });
    if (setting) {
      setting.value = updatedValue;
      if (typeof setting.markModified === "function") {
        setting.markModified("value");
      }
      await setting.save();
    } else {
      setting = await SystemSetting.create({
        key: "smtp_settings",
        value: updatedValue,
        description: "Dynamic SMTP configuration credentials for Nodemailer/Brevo API",
      });
    }

    invalidateSmtpConfigCache();

    return res.json(updatedValue);
  } catch (error) {
    console.error("updateSmtpSettings error:", error);
    return res.status(500).json({ message: "Could not update SMTP settings." });
  }
};

export const testSmtpConnection = async (req, res) => {
  try {
    const { host, port, user, pass, from, brevoApiKey, recipientEmail } = req.body;

    if (!recipientEmail) {
      return res.status(400).json({ success: false, message: "Recipient email is required for testing." });
    }

    const testHost = host || process.env.SMTP_HOST;
    const testPort = Number(port) || Number(process.env.SMTP_PORT) || 587;
    const testUser = user || process.env.SMTP_USER;
    const testPass = pass || process.env.SMTP_PASS;
    const testFrom = from || process.env.SMTP_FROM || '"Classtech" <support@classtech.in>';
    const testBrevoApiKey = brevoApiKey || process.env.BREVO_API_KEY;

    if (!testHost || !testUser || !testPass) {
      return res.status(400).json({
        success: false,
        message: "SMTP host, user, and password are required to test.",
      });
    }

    let parsedSenderName = "Classtech Test";
    let parsedSenderEmail = "support@classtech.in";
    const fromMatch = testFrom.match(/^"([^"]+)"\s*<([^>]+)>$/);
    if (fromMatch) {
      parsedSenderName = fromMatch[1];
      parsedSenderEmail = fromMatch[2];
    } else {
      const emailOnlyMatch = testFrom.match(/<([^>]+)>/);
      if (emailOnlyMatch) {
        parsedSenderEmail = emailOnlyMatch[1];
      } else if (testFrom.includes("@")) {
        parsedSenderEmail = testFrom.trim();
      }
    }

    const testHtml = `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; border: 1px solid #e2e8f0; border-radius: 16px;">
        <h2 style="color: #10b981; margin-bottom: 20px;">🧪 SMTP Configuration Test</h2>
        <p>Hello,</p>
        <p>This is a test email sent from the Classtech Super Admin dashboard to verify your SMTP settings.</p>
        <div style="background-color: #f8fafc; padding: 15px; border-radius: 10px; font-family: monospace; font-size: 13px; color: #334155; margin: 20px 0;">
          <strong>Host:</strong> ${testHost}<br/>
          <strong>Port:</strong> ${testPort}<br/>
          <strong>User:</strong> ${testUser}<br/>
          <strong>From:</strong> ${testFrom}
        </div>
        <p style="color: #059669; font-weight: bold;">If you are reading this email, your SMTP settings are working perfectly!</p>
        <hr style="border: 0; border-top: 1px solid #e2e8f0; margin: 30px 0;" />
        <p style="font-size: 12px; color: #94a3b8;">Classtech SMTP System Verification Module</p>
      </div>
    `;

    let success = false;
    let errorLog = "";

    const isBrevoApi = Boolean(testBrevoApiKey) || 
      (testPass && (testPass.startsWith("xkeysib-") || testPass.startsWith("xsmtpsib-") || testPass.includes("brevo"))) ||
      (testHost && (testHost.includes("brevo") || testHost.includes("sendinblue")));

    if (isBrevoApi) {
      try {
        console.log("Testing Brevo HTTP API connection...");
        const apiKey = testBrevoApiKey || testPass;
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 8000);

        const response = await fetch("https://api.brevo.com/v3/smtp/email", {
          method: "POST",
          headers: {
            "accept": "application/json",
            "content-type": "application/json",
            "api-key": apiKey,
          },
          body: JSON.stringify({
            sender: { name: parsedSenderName, email: parsedSenderEmail },
            to: [{ email: recipientEmail, name: "Test Recipient" }],
            subject: "🧪 Classtech SMTP Configuration Test (Brevo API)",
            htmlContent: testHtml,
          }),
          signal: controller.signal
        });
        clearTimeout(timeoutId);

        if (response.ok) {
          success = true;
        } else {
          const errText = await response.text();
          errorLog += `Brevo HTTP API status ${response.status}: ${errText}\n`;
        }
      } catch (brevoErr) {
        errorLog += `Brevo HTTP API failed: ${brevoErr.message}\n`;
      }
    }

    if (!success) {
      try {
        console.log("Testing direct SMTP transporter connection...");
        const transporter = nodemailer.createTransport({
          host: testHost,
          port: testPort,
          secure: testPort === 465,
          auth: {
            user: testUser,
            pass: testPass,
          },
          connectionTimeout: 8000,
          greetingTimeout: 8000,
          socketTimeout: 8000,
        });

        const mailOptions = {
          from: testFrom,
          to: recipientEmail,
          subject: "🧪 Classtech SMTP Configuration Test (Direct SMTP)",
          html: testHtml,
        };

        await transporter.sendMail(mailOptions);
        success = true;
      } catch (smtpErr) {
        errorLog += `SMTP transport failed: ${smtpErr.message}\n`;
      }
    }

    if (success) {
      return res.json({ success: true, message: `Test email sent successfully to ${recipientEmail}.` });
    } else {
      return res.status(400).json({
        success: false,
        message: "Failed to send email. See error logs.",
        logs: errorLog,
      });
    }
  } catch (error) {
    console.error("testSmtpConnection error:", error);
    return res.status(500).json({ success: false, message: error.message || "Failed to test SMTP connection." });
  }
};

export const getGstSettings = async (req, res) => {
  try {
    const setting = await SystemSetting.findOne({ key: "gst_settings" });
    const defaults = {
      companyName: "Classtech Private Limited",
      gstin: "",
      address: "123, Tech Suite, Mumbai",
      state: "Maharashtra",
      stateCode: "27",
      pan: "",
      cgstRate: 9,
      sgstRate: 9,
      igstRate: 18,
    };
    if (!setting) {
      return res.json(defaults);
    }
    let val = setting.value;
    if (typeof val === "string") {
      try {
        val = JSON.parse(val);
      } catch (e) {
        val = {};
      }
    }
    return res.json({
      companyName: val.companyName || defaults.companyName,
      gstin: val.gstin || "",
      address: val.address || defaults.address,
      state: val.state || defaults.state,
      stateCode: val.stateCode || defaults.stateCode,
      pan: val.pan || "",
      cgstRate: val.cgstRate !== undefined ? Number(val.cgstRate) : 9,
      sgstRate: val.sgstRate !== undefined ? Number(val.sgstRate) : 9,
      igstRate: val.igstRate !== undefined ? Number(val.igstRate) : 18,
    });
  } catch (error) {
    console.error("getGstSettings error:", error);
    return res.status(500).json({ message: "Could not retrieve GST settings." });
  }
};

export const updateGstSettings = async (req, res) => {
  try {
    const { companyName, gstin, address, state, stateCode, pan, cgstRate, sgstRate, igstRate } = req.body;

    const updatedValue = {
      companyName: companyName || "Classtech Private Limited",
      gstin: gstin || "",
      address: address || "",
      state: state || "Maharashtra",
      stateCode: stateCode || "27",
      pan: pan || "",
      cgstRate: cgstRate !== undefined ? Number(cgstRate) : 9,
      sgstRate: sgstRate !== undefined ? Number(sgstRate) : 9,
      igstRate: igstRate !== undefined ? Number(igstRate) : 18,
    };

    let setting = await SystemSetting.findOne({ key: "gst_settings" });
    if (setting) {
      setting.value = updatedValue;
      if (typeof setting.markModified === "function") {
        setting.markModified("value");
      }
      await setting.save();
    } else {
      setting = await SystemSetting.create({
        key: "gst_settings",
        value: updatedValue,
        description: "Dynamic GST Tax Invoice Seller details configurations",
      });
    }

    return res.json(updatedValue);
  } catch (error) {
    console.error("updateGstSettings error:", error);
    return res.status(500).json({ message: "Could not update GST settings." });
  }
};

export const getReceiptDesignSettings = async (req, res) => {
  try {
    const setting = await SystemSetting.findOne({ key: "receipt_design_settings" });
    const defaults = {
      logoUrl: "https://classtech.in/logo.png",
      primaryColor: "#4f46e5",
      phone: "",
      termsAndConditions: "1. Subscription payments are non-refundable.\n2. Access is valid for the selected plan tenure.",
      footerNotes: "Thank you for partnering with Classtech!",
      signatureText: "Authorized Signatory",
      signatureUrl: "",
    };
    if (!setting) {
      return res.json(defaults);
    }
    let val = setting.value;
    if (typeof val === "string") {
      try {
        val = JSON.parse(val);
      } catch (e) {
        val = {};
      }
    }
    return res.json({
      logoUrl: val.logoUrl || defaults.logoUrl,
      primaryColor: val.primaryColor || defaults.primaryColor,
      phone: val.phone || "",
      termsAndConditions: val.termsAndConditions || defaults.termsAndConditions,
      footerNotes: val.footerNotes || defaults.footerNotes,
      signatureText: val.signatureText || defaults.signatureText,
      signatureUrl: val.signatureUrl || "",
    });
  } catch (error) {
    console.error("getReceiptDesignSettings error:", error);
    return res.status(500).json({ message: "Could not retrieve Receipt design settings." });
  }
};

export const updateReceiptDesignSettings = async (req, res) => {
  try {
    const { logoUrl, primaryColor, phone, termsAndConditions, footerNotes, signatureText, signatureUrl } = req.body;

    const updatedValue = {
      logoUrl: logoUrl || "https://classtech.in/logo.png",
      primaryColor: primaryColor || "#4f46e5",
      phone: phone || "",
      termsAndConditions: termsAndConditions || "",
      footerNotes: footerNotes || "",
      signatureText: signatureText || "Authorized Signatory",
      signatureUrl: signatureUrl || "",
    };

    let setting = await SystemSetting.findOne({ key: "receipt_design_settings" });
    if (setting) {
      setting.value = updatedValue;
      if (typeof setting.markModified === "function") {
        setting.markModified("value");
      }
      await setting.save();
    } else {
      setting = await SystemSetting.create({
        key: "receipt_design_settings",
        value: updatedValue,
        description: "Dynamic Receipt/Invoice design layout and parameters",
      });
    }

    return res.json(updatedValue);
  } catch (error) {
    console.error("updateReceiptDesignSettings error:", error);
    return res.status(500).json({ message: "Could not update Receipt design settings." });
  }
};

export const getSmtpRenewalSettings = async (req, res) => {
  try {
    const setting = await SystemSetting.findOne({ key: "smtp_renewal_settings" });
    const defaults = {
      host: "",
      port: 587,
      user: "",
      pass: "",
      from: '"Classtech Billing" <support@classtech.in>',
      brevoApiKey: "",
      useDedicatedSmtp: false,
    };
    if (!setting) {
      return res.json(defaults);
    }
    let val = setting.value;
    if (typeof val === "string") {
      try {
        val = JSON.parse(val);
      } catch (e) {
        val = {};
      }
    }
    return res.json({
      host: val.host || "",
      port: val.port || 587,
      user: val.user || "",
      pass: val.pass || "",
      from: val.from || '"Classtech Billing" <support@classtech.in>',
      brevoApiKey: val.brevoApiKey || "",
      useDedicatedSmtp: !!val.useDedicatedSmtp,
    });
  } catch (error) {
    console.error("getSmtpRenewalSettings error:", error);
    return res.status(500).json({ message: "Could not retrieve SMTP renewal settings." });
  }
};

export const updateSmtpRenewalSettings = async (req, res) => {
  try {
    const { host, port, user, pass, from, brevoApiKey, useDedicatedSmtp } = req.body;

    const updatedValue = {
      host: host || "",
      port: Number(port) || 587,
      user: user || "",
      pass: pass || "",
      from: from || '"Classtech Billing" <support@classtech.in>',
      brevoApiKey: brevoApiKey || "",
      useDedicatedSmtp: !!useDedicatedSmtp,
    };

    let setting = await SystemSetting.findOne({ key: "smtp_renewal_settings" });
    if (setting) {
      setting.value = updatedValue;
      if (typeof setting.markModified === "function") {
        setting.markModified("value");
      }
      await setting.save();
    } else {
      setting = await SystemSetting.create({
        key: "smtp_renewal_settings",
        value: updatedValue,
        description: "Dedicated dynamic SMTP configuration for billing renewal receipt alerts",
      });
    }

    return res.json(updatedValue);
  } catch (error) {
    console.error("updateSmtpRenewalSettings error:", error);
    return res.status(500).json({ message: "Could not update SMTP renewal settings." });
  }
};

export const testSmtpRenewalConnection = async (req, res) => {
  try {
    const { host, port, user, pass, from, brevoApiKey, recipientEmail } = req.body;

    if (!recipientEmail) {
      return res.status(400).json({ success: false, message: "Recipient email is required for testing." });
    }

    const testHost = host || process.env.SMTP_HOST;
    const testPort = Number(port) || Number(process.env.SMTP_PORT) || 587;
    const testUser = user || process.env.SMTP_USER;
    const testPass = pass || process.env.SMTP_PASS;
    const testFrom = from || process.env.SMTP_FROM || '"Classtech Billing" <support@classtech.in>';
    const testBrevoApiKey = brevoApiKey || process.env.BREVO_API_KEY;

    if (!testHost || !testUser || !testPass) {
      return res.status(400).json({
        success: false,
        message: "SMTP host, user, and password are required to test.",
      });
    }

    let parsedSenderName = "Classtech Billing Test";
    let parsedSenderEmail = "support@classtech.in";
    const fromMatch = testFrom.match(/^"([^"]+)"\s*<([^>]+)>$/);
    if (fromMatch) {
      parsedSenderName = fromMatch[1];
      parsedSenderEmail = fromMatch[2];
    } else {
      const emailOnlyMatch = testFrom.match(/<([^>]+)>/);
      if (emailOnlyMatch) {
        parsedSenderEmail = emailOnlyMatch[1];
      } else if (testFrom.includes("@")) {
        parsedSenderEmail = testFrom.trim();
      }
    }

    const testHtml = `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; border: 1px solid #e2e8f0; border-radius: 16px;">
        <h2 style="color: #4f46e5; margin-bottom: 20px;">🧪 Dedicated SMTP Renewal Test</h2>
        <p>Hello,</p>
        <p>This is a verification email sent from the Classtech Super Admin dashboard using your dedicated **Renewal SMTP Server** credentials.</p>
        <div style="background-color: #f8fafc; padding: 15px; border-radius: 10px; font-family: monospace; font-size: 13px; color: #334155; margin: 20px 0;">
          <strong>Host:</strong> ${testHost}<br/>
          <strong>Port:</strong> ${testPort}<br/>
          <strong>User:</strong> ${testUser}<br/>
          <strong>From:</strong> ${testFrom}
        </div>
        <p style="color: #4f46e5; font-weight: bold;">If you are reading this email, your dedicated billing SMTP settings are working perfectly!</p>
        <hr style="border: 0; border-top: 1px solid #e2e8f0; margin: 30px 0;" />
        <p style="font-size: 12px; color: #94a3b8;">Classtech SMTP Billing Verification Module</p>
      </div>
    `;

    let success = false;
    let errorLog = "";

    const isBrevoRenewalApi = Boolean(testBrevoApiKey) || 
      (testPass && (testPass.startsWith("xkeysib-") || testPass.startsWith("xsmtpsib-") || testPass.includes("brevo"))) ||
      (testHost && (testHost.includes("brevo") || testHost.includes("sendinblue")));

    if (isBrevoRenewalApi) {
      try {
        console.log("Testing Brevo HTTP API connection (Renewal SMTP)...");
        const apiKey = testBrevoApiKey || testPass;
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 8000);

        const response = await fetch("https://api.brevo.com/v3/smtp/email", {
          method: "POST",
          headers: {
            "accept": "application/json",
            "content-type": "application/json",
            "api-key": apiKey,
          },
          body: JSON.stringify({
            sender: { name: parsedSenderName, email: parsedSenderEmail },
            to: [{ email: recipientEmail, name: "Test Recipient" }],
            subject: "🧪 Classtech Billing SMTP Test (Brevo API)",
            htmlContent: testHtml,
          }),
          signal: controller.signal
        });
        clearTimeout(timeoutId);

        if (response.ok) {
          success = true;
        } else {
          const errText = await response.text();
          errorLog += `Brevo HTTP API status ${response.status}: ${errText}\n`;
        }
      } catch (brevoErr) {
        errorLog += `Brevo HTTP API failed: ${brevoErr.message}\n`;
      }
    }

    if (!success) {
      try {
        console.log("Testing direct SMTP transporter connection (Renewal SMTP)...");
        const transporter = nodemailer.createTransport({
          host: testHost,
          port: testPort,
          secure: testPort === 465,
          auth: {
            user: testUser,
            pass: testPass,
          },
          connectionTimeout: 8000,
          greetingTimeout: 8000,
          socketTimeout: 8000,
        });

        const mailOptions = {
          from: testFrom,
          to: recipientEmail,
          subject: "🧪 Classtech Billing SMTP Test (Direct SMTP)",
          html: testHtml,
        };

        await transporter.sendMail(mailOptions);
        success = true;
      } catch (smtpErr) {
        errorLog += `SMTP transport failed: ${smtpErr.message}\n`;
      }
    }

    if (success) {
      return res.json({ success: true, message: `Test email sent successfully to ${recipientEmail}.` });
    } else {
      return res.status(400).json({
        success: false,
        message: "Failed to send email. See error logs.",
        logs: errorLog,
      });
    }
  } catch (error) {
    console.error("testSmtpRenewalConnection error:", error);
    return res.status(500).json({ success: false, message: error.message || "Failed to test SMTP connection." });
  }
};

export const previewReceipt = async (req, res) => {
  try {
    const gstSetting = await SystemSetting.findOne({ key: "gst_settings" });
    let rawSeller = gstSetting?.value || {
      companyName: "Classtech Private Limited",
      gstin: "27AAAAA1111A1Z1",
      address: "123, Tech Suite, Mumbai",
      state: "Maharashtra",
      stateCode: "27",
      pan: "AAAAA1111A",
      cgstRate: 9,
      sgstRate: 9,
      igstRate: 18,
    };
    if (typeof rawSeller === "string") {
      try {
        rawSeller = JSON.parse(rawSeller);
      } catch (e) {
        rawSeller = {};
      }
    }
    const seller = {
      companyName: rawSeller.companyName || "Classtech Private Limited",
      gstin: rawSeller.gstin || "",
      address: rawSeller.address || "123, Tech Suite, Mumbai",
      state: rawSeller.state || "Maharashtra",
      stateCode: rawSeller.stateCode || "27",
      pan: rawSeller.pan || "",
      cgstRate: rawSeller.cgstRate !== undefined ? Number(rawSeller.cgstRate) : 9,
      sgstRate: rawSeller.sgstRate !== undefined ? Number(rawSeller.sgstRate) : 9,
      igstRate: rawSeller.igstRate !== undefined ? Number(rawSeller.igstRate) : 18,
    };

    const designSetting = await SystemSetting.findOne({ key: "receipt_design_settings" });
    let rawDesign = designSetting?.value || {
      logoUrl: "https://classtech.in/logo.png",
      primaryColor: "#4f46e5",
      termsAndConditions: "1. Subscription payments are non-refundable.\n2. Access is valid for the selected plan tenure.",
      footerNotes: "Thank you for partnering with Classtech!",
      signatureText: "Authorized Signatory",
    };
    if (typeof rawDesign === "string") {
      try {
        rawDesign = JSON.parse(rawDesign);
      } catch (e) {
        rawDesign = {};
      }
    }
    const design = {
      logoUrl: rawDesign.logoUrl || "https://classtech.in/logo.png",
      primaryColor: rawDesign.primaryColor || "#4f46e5",
      phone: rawDesign.phone || "",
      termsAndConditions: rawDesign.termsAndConditions || "1. Subscription payments are non-refundable.\n2. Access is valid for the selected plan tenure.",
      footerNotes: rawDesign.footerNotes || "Thank you for partnering with Classtech!",
      signatureText: rawDesign.signatureText || "Authorized Signatory",
      signatureUrl: rawDesign.signatureUrl || "",
    };

    const dummyPayment = {
      amount: 1999,
      plan: "half_yearly",
      cfOrderId: "cf_order_dummy123456",
      updatedAt: new Date().toISOString(),
      cfPaymentDetails: {
        billingDetails: {
          name: "Sample Academy",
          gstin: "27BBBBB2222B2Z2",
          address: "456, Knowledge Park, Pune",
          state: "Maharashtra",
        }
      }
    };

    const billing = dummyPayment.cfPaymentDetails.billingDetails;
    const buyerName = billing.name;
    const buyerGstin = billing.gstin;
    const buyerAddress = billing.address;
    const buyerState = billing.state;

    const totalAmount = Number(dummyPayment.amount);
    const cgstRate = Number(seller.cgstRate ?? 9);
    const sgstRate = Number(seller.sgstRate ?? 9);
    const igstRate = Number(seller.igstRate ?? 18);

    const isIntraState = String(buyerState).toLowerCase().trim() === String(seller.state).toLowerCase().trim();
    let baseAmount = 0;
    let cgstAmount = 0;
    let sgstAmount = 0;
    let igstAmount = 0;

    if (isIntraState) {
      const combinedRate = (cgstRate + sgstRate) / 100;
      baseAmount = totalAmount / (1 + combinedRate);
      cgstAmount = baseAmount * (cgstRate / 100);
      sgstAmount = baseAmount * (sgstRate / 100);
    } else {
      const combinedRate = igstRate / 100;
      baseAmount = totalAmount / (1 + combinedRate);
      igstAmount = baseAmount * (igstRate / 100);
    }

    const formatNum = (val) => Number(val).toFixed(2);

    const invoiceDate = new Date(dummyPayment.updatedAt).toLocaleDateString("en-IN", {
      day: "numeric",
      month: "short",
      year: "numeric",
    });

    const emailHtml = `
      <div style="font-family: Arial, sans-serif; max-width: 650px; margin: 0 auto; padding: 25px; border: 1px solid #e2e8f0; border-radius: 20px; background-color: #ffffff; color: #1e293b; line-height: 1.5; box-shadow: 0 4px 6px -1px rgb(0 0 0 / 0.1);">
        
        <!-- Header -->
        <div style="display: flex; justify-content: space-between; align-items: flex-start; border-bottom: 2px solid #f1f5f9; padding-bottom: 20px; margin-bottom: 25px;">
          <div>
            <img src="${design.logoUrl}" alt="Logo" style="max-height: 40px; margin-bottom: 10px; border-radius: 8px;" />
            <h2 style="margin: 0; font-size: 18px; font-weight: 800; color: ${design.primaryColor || "#4f46e5"}; text-transform: uppercase;">Tax Invoice / Receipt</h2>
          </div>
          <div style="text-align: right; font-size: 11px; color: #64748b; font-family: monospace;">
            <strong style="color: #0f172a; font-size: 12px;">${seller.companyName}</strong><br/>
            ${seller.address}<br/>
            GSTIN: <strong>${seller.gstin || "Not Configured"}</strong><br/>
            State: ${seller.state} (Code: ${seller.stateCode || "N/A"})
          </div>
        </div>

        <!-- Meta Info -->
        <div style="display: flex; justify-content: space-between; margin-bottom: 25px; font-size: 12px; border-bottom: 1px solid #f8fafc; padding-bottom: 15px;">
          <div>
            <span style="color: #94a3b8; text-transform: uppercase; font-weight: bold; font-size: 10px;">Billed To</span>
            <div style="font-weight: bold; color: #0f172a; margin-top: 4px; font-size: 13px;">${buyerName}</div>
            <div style="color: #64748b; margin-top: 2px;">Address: ${buyerAddress}</div>
            <div style="color: #64748b;">State: ${buyerState}</div>
            ${buyerGstin ? `<div style="color: #0f172a; margin-top: 4px;">GSTIN: <strong>${buyerGstin}</strong></div>` : ""}
          </div>
          <div style="text-align: right;">
            <span style="color: #94a3b8; text-transform: uppercase; font-weight: bold; font-size: 10px;">Invoice Details</span>
            <div style="color: #64748b; margin-top: 4px;">Receipt ID: <strong style="color: #0f172a;">${dummyPayment.cfOrderId}</strong></div>
            <div style="color: #64748b;">Date: ${invoiceDate}</div>
            <div style="color: #64748b;">Status: <span style="color: #10b981; font-weight: bold; text-transform: uppercase; font-size: 10px; background-color: #ecfdf5; padding: 2px 6px; border-radius: 4px; border: 1px solid #d1fae5;">PAID</span></div>
          </div>
        </div>

        <!-- Table -->
        <table style="width: 100%; border-collapse: collapse; margin-bottom: 20px; font-size: 12px;">
          <thead>
            <tr style="background-color: #f8fafc; border-top: 1px solid #e2e8f0; border-bottom: 1px solid #e2e8f0; text-align: left;">
              <th style="padding: 10px; color: #475569; font-weight: bold;">Description</th>
              <th style="padding: 10px; color: #475569; font-weight: bold; text-align: right;">Qty</th>
              <th style="padding: 10px; color: #475569; font-weight: bold; text-align: right;">Base Price</th>
              <th style="padding: 10px; color: #475569; font-weight: bold; text-align: right;">Total</th>
            </tr>
          </thead>
          <tbody>
            <tr style="border-bottom: 1px solid #f1f5f9;">
              <td style="padding: 12px 10px;">
                <strong style="color: #0f172a; text-transform: capitalize;">Classtech Subscription Plan (${dummyPayment.plan})</strong><br/>
                <span style="color: #94a3b8; font-size: 10px;">Access period extended automatically</span>
              </td>
              <td style="padding: 12px 10px; text-align: right; color: #475569;">1</td>
              <td style="padding: 12px 10px; text-align: right; color: #475569;">INR ${formatNum(baseAmount)}</td>
              <td style="padding: 12px 10px; text-align: right; font-weight: bold; color: #0f172a;">INR ${formatNum(baseAmount)}</td>
            </tr>
          </tbody>
        </table>

        <!-- Totals & Tax Split -->
        <div style="display: flex; justify-content: flex-end; margin-bottom: 30px;">
          <div style="width: 250px; font-size: 12px; border-top: 1px solid #f1f5f9; padding-top: 10px;">
            <div style="display: flex; justify-content: space-between; padding: 4px 0; color: #64748b;">
              <span>Subtotal:</span>
              <span>INR ${formatNum(baseAmount)}</span>
            </div>
            
            ${isIntraState ? `
              <div style="display: flex; justify-content: space-between; padding: 4px 0; color: #64748b;">
                <span>CGST (${cgstRate}%):</span>
                <span>INR ${formatNum(cgstAmount)}</span>
              </div>
              <div style="display: flex; justify-content: space-between; padding: 4px 0; color: #64748b;">
                <span>SGST (${sgstRate}%):</span>
                <span>INR ${formatNum(sgstAmount)}</span>
              </div>
            ` : `
              <div style="display: flex; justify-content: space-between; padding: 4px 0; color: #64748b;">
                <span>IGST (${igstRate}%):</span>
                <span>INR ${formatNum(igstAmount)}</span>
              </div>
            `}

            <div style="display: flex; justify-content: space-between; padding: 8px 0; border-top: 2px solid #e2e8f0; font-weight: bold; font-size: 14px; color: #0f172a;">
              <span>Total Paid:</span>
              <span>INR ${formatNum(totalAmount)}</span>
            </div>
          </div>
        </div>

        <!-- Signatory & Terms -->
        <div style="display: flex; justify-content: space-between; border-top: 1px solid #e2e8f0; padding-top: 20px; font-size: 11px; color: #64748b; line-height: 1.6;">
          <div style="flex-grow: 1; padding-right: 30px;">
            <span style="font-weight: bold; color: #0f172a; text-transform: uppercase; font-size: 9px; letter-spacing: 1px;">Terms & Conditions</span><br/>
            <span style="white-space: pre-line;">${design.termsAndConditions}</span>
            <div style="margin-top: 12px; font-weight: bold; color: ${design.primaryColor || "#4f46e5"};">${design.footerNotes}</div>
          </div>
          <div style="text-align: right; width: 150px; flex-shrink: 0; display: flex; flex-direction: column; align-items: flex-end;">
            <div style="height: 35px; min-width: 100px; display: flex; align-items: flex-end; justify-content: flex-end; margin-bottom: 6px;">
              ${design.signatureUrl ? `<img src="${design.signatureUrl}" alt="Signature" style="max-height: 35px; max-width: 120px;" />` : `<div style="height: 35px; width: 100px; border-bottom: 1px dashed #cbd5e1;"></div>`}
            </div>
            <strong style="color: #0f172a; font-size: 11px;">${design.signatureText}</strong>
            <span style="font-size: 10px; color: #94a3b8; margin-top: 1px;">For ${seller.companyName}</span>
          </div>
        </div>

      </div>
    `;

    return res.send(emailHtml);
  } catch (error) {
    return res.status(500).send("<h3>Could not render receipt preview layout.</h3>");
  }
};

import cloudinary from "../utils/cloudinary.js";
import { Readable } from "stream";

const uploadBufferToCloudinary = (buffer, options = {}) =>
  new Promise((resolve, reject) => {
    const uploadStream = cloudinary.uploader.upload_stream(
      {
        resource_type: "image",
        folder: "classtech/signatures",
        ...options,
      },
      (error, result) => {
        if (error) {
          reject(error);
          return;
        }
        resolve(result);
      },
    );
    Readable.from(buffer).pipe(uploadStream);
  });

export const uploadSignatoryImage = async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ message: "No file uploaded" });
    }
    const result = await uploadBufferToCloudinary(req.file.buffer);
    return res.json({ signatureUrl: result.secure_url });
  } catch (error) {
    console.error("uploadSignatoryImage error:", error);
    return res.status(500).json({ message: "Could not upload signature image" });
  }
};

export const getAdsSettings = async (req, res) => {
  try {
    const setting = await SystemSetting.findOne({ key: "ads_settings" });
    const defaults = {
      enableAds: false,
      adsenseClientId: "",
      adsenseCodeSnippet: "",
      adsTxtContent: "",
      adTuitions: [],
    };
    if (!setting) {
      return res.json(defaults);
    }
    let val = setting.value;
    if (typeof val === "string") {
      try {
        val = JSON.parse(val);
      } catch (e) {
        val = {};
      }
    }
    return res.json({
      enableAds: val.enableAds ?? defaults.enableAds,
      adsenseClientId: val.adsenseClientId || defaults.adsenseClientId,
      adsenseCodeSnippet: val.adsenseCodeSnippet || defaults.adsenseCodeSnippet,
      adsTxtContent: val.adsTxtContent || defaults.adsTxtContent,
      adTuitions: val.adTuitions || defaults.adTuitions,
    });
  } catch (error) {
    console.error("getAdsSettings error:", error);
    return res.status(500).json({ message: "Could not retrieve ads settings." });
  }
};

export const updateAdsSettings = async (req, res) => {
  try {
    const { enableAds, adsenseClientId, adsenseCodeSnippet, adsTxtContent, adTuitions } = req.body;
    const updatedValue = {
      enableAds: !!enableAds,
      adsenseClientId: adsenseClientId || "",
      adsenseCodeSnippet: adsenseCodeSnippet || "",
      adsTxtContent: adsTxtContent || "",
      adTuitions: Array.isArray(adTuitions) ? adTuitions : [],
    };

    let setting = await SystemSetting.findOne({ key: "ads_settings" });
    if (setting) {
      setting.value = updatedValue;
      if (typeof setting.markModified === "function") {
        setting.markModified("value");
      }
      await setting.save();
    } else {
      await SystemSetting.create({
        key: "ads_settings",
        value: updatedValue,
        description: "Google AdSense verification and tuition target settings",
      });
    }
    try {
      await clearCachePattern("student:dashboard:*");
    } catch (cErr) {}
    return res.json(updatedValue);
  } catch (error) {
    console.error("updateAdsSettings error:", error);
    return res.status(500).json({ message: "Could not save ads settings." });
  }
};

export const getWebsiteSettings = async (req, res) => {
  try {
    const setting = await SystemSetting.findOne({ key: "website_settings" });
    if (!setting) {
      return res.json({ customMetaTags: "" });
    }
    return res.json(setting.value);
  } catch (error) {
    console.error("getWebsiteSettings error:", error);
    return res.status(500).json({ message: "Could not fetch website settings." });
  }
};

export const updateWebsiteSettings = async (req, res) => {
  try {
    const { customMetaTags } = req.body;
    const updatedValue = {
      customMetaTags: customMetaTags || "",
    };

    let setting = await SystemSetting.findOne({ key: "website_settings" });
    if (setting) {
      setting.value = updatedValue;
      if (typeof setting.markModified === "function") {
        setting.markModified("value");
      }
      await setting.save();
    } else {
      await SystemSetting.create({
        key: "website_settings",
        value: updatedValue,
        description: "Custom SEO verification metadata and script tags",
      });
    }

    try {
      await clearCachePattern("student:dashboard:*");
    } catch (cErr) {}

    return res.json(updatedValue);
  } catch (error) {
    console.error("updateWebsiteSettings error:", error);
    return res.status(500).json({ message: "Could not save website settings." });
  }
};

export const getWalletInfo = async (req, res) => {
  try {
    const rawInst = req.user?.institute;
    const instIdStr = String(rawInst?._id || rawInst?.id || rawInst || req.user?._id || "").trim();
    if (!instIdStr) {
      return res.status(400).json({ message: "No institute associated with this account." });
    }

    let institute = null;
    if (mongoose.Types.ObjectId.isValid(instIdStr)) {
      try {
        institute = await Institute.findById(instIdStr);
      } catch (_) {}
    }
    if (!institute && instIdStr) {
      try {
        institute = await Institute.findOne({
          $or: [{ _id: instIdStr }, { id: instIdStr }, { adminUser: instIdStr }]
        });
      } catch (_) {}
    }

    const liveBal = await getInstituteWalletBalance(instIdStr, institute?.walletBalance || 0);
    const liveRate = await getInstituteMessageCharge(instIdStr, institute?.perMessageCharge ?? 0.25);

    let payments = [];
    try {
      payments = await CashfreePayment.find({
        $or: [
          { institute: instIdStr },
          ...(institute?._id ? [{ institute: institute._id }] : [])
        ],
        type: "wallet_recharge"
      }).sort({ createdAt: -1 });
    } catch (_) {}

    return res.json({
      walletBalance: liveBal,
      perMessageCharge: liveRate,
      history: payments || []
    });
  } catch (error) {
    console.error("getWalletInfo error:", error);
    return res.status(500).json({ message: "Could not fetch wallet details." });
  }
};

export const getWhatsappLogs = async (req, res) => {
  try {
    const rawInst = req.user?.institute;
    const instituteId = rawInst?._id || rawInst?.id || rawInst;
    if (!instituteId) {
      return res.status(400).json({ message: "No institute associated with this account." });
    }

    const { msgType } = req.query;
    const filter = { institute: instituteId };
    if (msgType && msgType !== "all") {
      filter.msgType = msgType;
    }

    let logs = [];
    try {
      logs = await WhatsappLog.find(filter).sort({ createdAt: -1 }).limit(100);
    } catch (_) {}

    const rawLogs = Array.isArray(logs) ? logs : [];
    const mappedLogs = rawLogs.map((l) => {
      const doc = typeof l.toObject === "function" ? l.toObject() : { ...l };
      return {
        ...doc,
        _id: doc._id || doc.id || crypto.randomUUID(),
        recipient: doc.recipient || doc.to || "-",
        message: doc.messageText || doc.message || "",
      };
    });
    return res.json({ logs: mappedLogs });
  } catch (error) {
    console.error("getWhatsappLogs error:", error);
    return res.status(500).json({ message: "Could not fetch WhatsApp logs." });
  }
};

export const createWalletRechargeSession = async (req, res) => {
  try {
    const { amount } = req.body;
    if (!amount || Number(amount) <= 0) {
      return res.status(400).json({ message: "Recharge amount must be greater than 0." });
    }

    const instituteId = req.user.institute?._id || req.user.institute;
    if (!instituteId) {
      return res.status(400).json({ message: "No institute associated with this account." });
    }

    const institute = await Institute.findById(instituteId);
    if (!institute) {
      return res.status(404).json({ message: "Institute not found." });
    }

    const config = await getCashfreeConfig();
    const globalSetting = await SystemSetting.findOne({ key: "global_wallet_settings" });
    const globalMin = globalSetting?.value?.minRechargeAmount;
    const minAmount = globalMin !== undefined ? Number(globalMin) : (config.minWalletTopup !== undefined ? Number(config.minWalletTopup) : 10);
    if (Number(amount) < minAmount) {
      return res.status(400).json({ message: `Minimum top up amount is ₹${minAmount}.` });
    }
    const { appId, secretKey, environment } = config;
    const baseUrl = getBaseUrl(environment);

    const cfOrderId = "wallet_" + crypto.randomUUID().replace(/-/g, "");

    const clientBaseUrl = getClientBaseUrl(req);
    const returnUrl = (req.headers.origin || "").includes("8080")
      ? `${clientBaseUrl}/#/dashboard?verify_wallet_id=${cfOrderId}`
      : `${clientBaseUrl}/pay/${cfOrderId}?verify=true`;

    const orderPayload = {
      order_id: cfOrderId,
      order_amount: Number(amount),
      order_currency: "INR",
      customer_details: {
        customer_id: String(instituteId),
        customer_name: institute.name || "Tuition Admin",
        customer_email: req.user.email || "support@classtech.com",
        customer_phone: req.user.phone || "9999999999",
      },
      order_meta: {
        return_url: returnUrl,
      },
    };

    const headers = {
      "Content-Type": "application/json",
      "x-api-version": "2023-08-01",
      "x-client-id": appId,
      "x-client-secret": secretKey,
    };

    const response = await axios.post(`${baseUrl}/orders`, orderPayload, { headers });

    await CashfreePayment.create({
      institute: instituteId,
      instituteName: institute?.name || "Tuition",
      plan: "wallet_recharge",
      amount: Number(amount),
      type: "wallet_recharge",
      status: "pending",
      cfOrderId,
      paymentSessionId: response.data.payment_session_id,
      autoRenew: false,
    });

    return res.json({
      type: "wallet_recharge",
      cfOrderId,
      paymentSessionId: response.data.payment_session_id,
      paymentLink: `${clientBaseUrl}/pay/${cfOrderId}`,
      environment,
    });
  } catch (error) {
    console.error("createWalletRechargeSession error:", error);
    return res.status(500).json({ message: "Could not create wallet recharge session." });
  }
};

export const verifyWalletRecharge = async (req, res) => {
  try {
    const { cfOrderId } = req.body;
    if (!cfOrderId) {
      return res.status(400).json({ message: "cfOrderId is required." });
    }
    const cleanOrderId = String(cfOrderId).trim();

    let payment = await CashfreePayment.findOne({
      $or: [
        { cfOrderId: cleanOrderId },
        { paymentSessionId: cleanOrderId },
        { _id: cleanOrderId }
      ],
      type: "wallet_recharge"
    });

    if (!payment) {
      payment = await CashfreePayment.findOne({
        $or: [
          { cfOrderId: cleanOrderId },
          { paymentSessionId: cleanOrderId },
          { _id: cleanOrderId }
        ]
      });
    }

    if (!payment) {
      return res.status(404).json({ message: "Recharge transaction record not found." });
    }

    if (payment.status === "success") {
      const institute = await Institute.findById(payment.institute);
      const currentBal = await getInstituteWalletBalance(payment.institute, institute?.walletBalance || 0);
      return res.json({ status: "success", walletBalance: currentBal });
    }

    const config = await getCashfreeConfig();
    const result = await verifyCashfreeOrderWithRetry(payment.cfOrderId || cleanOrderId, config);

    payment.status = result.status;
    if (result.rawData && Object.keys(result.rawData).length > 0) {
      payment.cfPaymentDetails = result.rawData;
    }
    await payment.save();

    if (result.status === "success") {
      const updatedBalance = await creditInstituteWallet(payment.institute, payment.amount);
      return res.json({ status: "success", walletBalance: updatedBalance });
    }

    return res.json({ status: result.status });
  } catch (error) {
    console.error("verifyWalletRecharge error:", error);
    return res.status(500).json({ message: error.response?.data?.message || error.message || "Could not verify wallet recharge." });
  }
};

export const createAiCreditRechargeSession = async (req, res) => {
  try {
    const { credits, amount } = req.body;
    const instituteId = req.user?.institute?._id || req.user?.institute || req.user?._id || req.user?.id;
    if (!instituteId) {
      return res.status(400).json({ message: "No institute associated with this account." });
    }

    const institute = await Institute.findById(instituteId) || { name: "Tuition" };
    const details = await getInstituteAiDetails(instituteId);
    const creditsPerRupee = Number(details?.aiCreditsPerRupee || 10);

    let finalAmount = 0;
    let finalCredits = 0;

    if (amount !== undefined && Number(amount) > 0) {
      finalAmount = Number(amount);
      finalCredits = Math.round(finalAmount * creditsPerRupee);
    } else if (credits !== undefined && Number(credits) > 0) {
      finalCredits = Number(credits);
      finalAmount = Math.max(1, Math.round(finalCredits / creditsPerRupee));
    } else {
      return res.status(400).json({ message: "Please enter valid credits or amount." });
    }

    const config = await getCashfreeConfig();
    const { appId, secretKey, environment } = config;
    const baseUrl = getBaseUrl(environment);

    const cfOrderId = "aicredit_" + crypto.randomUUID().replace(/-/g, "");
    let clientBaseUrl = getClientBaseUrl(req);
    if (!clientBaseUrl.includes("localhost") && !clientBaseUrl.includes("127.0.0.1") && clientBaseUrl.startsWith("http://")) {
      clientBaseUrl = clientBaseUrl.replace(/^http:\/\//i, "https://");
    }
    let returnUrl = (req.headers.origin || "").includes("8080")
      ? `${clientBaseUrl}/#/dashboard?verify_ai_credit_id=${cfOrderId}`
      : `${clientBaseUrl}/pay/${cfOrderId}?verify=true`;
    if (!returnUrl.includes("localhost") && !returnUrl.includes("127.0.0.1") && returnUrl.startsWith("http://")) {
      returnUrl = returnUrl.replace(/^http:\/\//i, "https://");
    }

    const userPhone = String(req.user?.phone || institute.phone || "9999999999").replace(/\D/g, "").slice(-10);
    const orderPayload = {
      order_id: cfOrderId,
      order_amount: finalAmount,
      order_currency: "INR",
      customer_details: {
        customer_id: String(instituteId).slice(0, 45),
        customer_name: institute.name || req.user?.name || "Tuition Admin",
        customer_email: req.user?.email || "support@classtech.in",
        customer_phone: userPhone.length === 10 ? userPhone : "9999999999",
      },
      order_meta: {
        return_url: returnUrl,
      },
      order_note: `Top up ${finalCredits} AI Credits for ${institute.name || "Tuition"}`,
    };

    const headers = {
      "Content-Type": "application/json",
      "x-api-version": "2023-08-01",
      "x-client-id": appId,
      "x-client-secret": secretKey,
    };

    const response = await axios.post(`${baseUrl}/orders`, orderPayload, { headers });

    await CashfreePayment.create({
      institute: instituteId,
      instituteName: institute.name || "Tuition",
      plan: "ai_wallet_recharge",
      amount: finalAmount,
      type: "ai_wallet_recharge",
      status: "pending",
      cfOrderId,
      paymentSessionId: response.data.payment_session_id,
      autoRenew: false,
      notes: { credits: finalCredits },
      cfPaymentDetails: { notes: { credits: finalCredits } },
    });

    return res.json({
      success: true,
      type: "ai_wallet_recharge",
      cfOrderId,
      orderId: cfOrderId,
      paymentSessionId: response.data.payment_session_id,
      paymentLink: `${clientBaseUrl}/pay/${cfOrderId}`,
      environment: (environment || "SANDBOX").toUpperCase(),
      amount: finalAmount,
      creditsPurchased: finalCredits,
    });
  } catch (error) {
    console.error("createAiCreditRechargeSession error:", error.response?.data || error);
    return res.status(500).json({
      message: error.response?.data?.message || error.message || "Could not create AI credit recharge session.",
    });
  }
};

export const verifyAiCreditRecharge = async (req, res) => {
  try {
    const { cfOrderId } = req.body;
    if (!cfOrderId) {
      return res.status(400).json({ message: "cfOrderId is required." });
    }
    const cleanOrderId = String(cfOrderId).trim();

    let payment = await CashfreePayment.findOne({
      $or: [
        { cfOrderId: cleanOrderId },
        { paymentSessionId: cleanOrderId },
        { _id: cleanOrderId }
      ],
      type: "ai_wallet_recharge"
    });

    if (!payment) {
      payment = await CashfreePayment.findOne({
        $or: [
          { cfOrderId: cleanOrderId },
          { paymentSessionId: cleanOrderId },
          { _id: cleanOrderId }
        ]
      });
    }

    if (!payment) {
      return res.status(404).json({ message: "AI Credit transaction record not found." });
    }

    if (payment.status === "success" || payment.status === "paid") {
      const details = await getInstituteAiDetails(payment.institute);
      return res.json({
        status: "success",
        aiWalletBalance: details.aiWalletBalance,
        aiWalletCredits: details.aiWalletCredits,
      });
    }

    const config = await getCashfreeConfig();
    const result = await verifyCashfreeOrderWithRetry(payment.cfOrderId || cleanOrderId, config);

    payment.status = result.status;
    if (result.rawData && Object.keys(result.rawData).length > 0) {
      payment.cfPaymentDetails = result.rawData;
    }
    await payment.save();

    if (result.status === "success" || result.status === "paid") {
      await creditInstituteAiWallet(payment.institute, payment.amount);
      const details = await getInstituteAiDetails(payment.institute);

      // Log top-up in AiUsageLog
      try {
        const creditsAdded = Math.round(Number(payment.amount || 0) * Number(details.aiCreditsPerRupee || 10));
        await AiUsageLog.create({
          institute: payment.institute,
          taskType: "TOP_UP",
          actionType: "TOP_UP",
          creditsDeducted: -creditsAdded,
          cost: Number(payment.amount || 0),
          userName: payment.instituteName || "Tuition Admin",
          userRole: "admin",
          remarks: "Self Top-Up",
          metadata: {
            cfOrderId: cleanOrderId,
            amount: payment.amount,
            creditsAdded,
            source: "cashfree",
          },
        });
      } catch (logErr) {
        console.warn("[verifyAiCreditRecharge] AiUsageLog creation warning:", logErr.message);
      }

      return res.json({
        status: "success",
        aiCredits: details.aiWalletCredits,
        aiWalletCredits: details.aiWalletCredits,
        aiWalletBalance: details.aiWalletBalance,
        message: "AI Credits recharge successful!",
      });
    }

    return res.json({ status: result.status });
  } catch (error) {
    console.error("verifyAiCreditRecharge error:", error);
    return res.status(500).json({ message: error.response?.data?.message || error.message || "Could not verify AI credit recharge." });
  }
};

export const cronVerifyPendingRecharges = async (req, res) => {
  const token = req.headers["x-cron-token"];
  if (process.env.CRON_SECRET && token !== process.env.CRON_SECRET) {
    return res.status(401).json({ message: "Unauthorized" });
  }

  try {
    const pendingRecharges = await CashfreePayment.find({
      status: "pending",
      type: { $in: ["wallet_recharge", "ai_wallet_recharge", "subscription"] },
    });

    if (pendingRecharges.length === 0) {
      return res.json({ message: "No pending recharges to verify." });
    }

    const config = await getCashfreeConfig();
    let updatedCount = 0;

    for (const payment of pendingRecharges) {
      try {
        const result = await checkCashfreeOrderStatus(payment.cfOrderId, config);
        if (result.status !== "pending") {
          payment.status = result.status;
          if (result.rawData && Object.keys(result.rawData).length > 0) {
            payment.cfPaymentDetails = result.rawData;
          }
          await payment.save();

          if (result.status === "success") {
            if (payment.type === "ai_wallet_recharge") {
              await creditInstituteAiWallet(payment.institute, payment.amount);
              try {
                const details = await getInstituteAiDetails(payment.institute);
                const creditsAdded = Math.round(Number(payment.amount || 0) * Number(details.aiCreditsPerRupee || 10));
                await AiUsageLog.create({
                  institute: payment.institute,
                  taskType: "TOP_UP",
                  actionType: "TOP_UP",
                  creditsDeducted: -creditsAdded,
                  cost: Number(payment.amount || 0),
                  userName: payment.instituteName || "Tuition Admin",
                  userRole: "admin",
                  remarks: "Self Top-Up",
                  metadata: {
                    cfOrderId: payment.cfOrderId,
                    amount: payment.amount,
                    creditsAdded,
                    source: "cashfree_cron",
                  },
                });
              } catch (_) {}
            } else if (payment.type === "subscription") {
              const inst = await Institute.findById(payment.institute);
              if (inst) {
                inst.subscriptionPaymentStatus = "paid";
                inst.subscriptionPaymentLink = "";
                inst.subscriptionPaidAt = new Date();
                inst.subscriptionPaidAmount = Number(payment.amount || inst.subscriptionAmount || 0);
                if (!inst.payoutApprovalStatus) inst.payoutApprovalStatus = "pending";
                inst.status = "active";
                await inst.save();
              }
            } else {
              await creditInstituteWallet(payment.institute, payment.amount);
            }
            updatedCount++;
          }
        }
      } catch (err) {
        console.error(`Failed to verify cfOrderId ${payment.cfOrderId} in cron:`, err.message);
      }
    }

    return res.json({ message: `Pending recharges check finished. Successfully topped up ${updatedCount} wallets.` });
  } catch (error) {
    console.error("cronVerifyPendingRecharges error:", error);
    return res.status(500).json({ message: "Cron recharges check failed" });
  }
};

export const getNoticeExpirySettings = async (req, res) => {
  try {
    const setting = await SystemSetting.findOne({ key: "notice_global_expiry_settings" });
    if (!setting) {
      return res.json({ globalExpiryDays: 7, enabled: true });
    }
    return res.json(setting.value);
  } catch (error) {
    console.error("getNoticeExpirySettings error:", error);
    return res.status(500).json({ message: "Could not fetch notice expiry settings." });
  }
};

export const updateNoticeExpirySettings = async (req, res) => {
  try {
    const { globalExpiryDays, enabled = true } = req.body;
    const updatedValue = {
      globalExpiryDays: Number(globalExpiryDays ?? 7),
      enabled: Boolean(enabled),
    };

    let setting = await SystemSetting.findOne({ key: "notice_global_expiry_settings" });
    if (setting) {
      setting.value = updatedValue;
      if (typeof setting.markModified === "function") {
        setting.markModified("value");
      }
      await setting.save();
    } else {
      await SystemSetting.create({
        key: "notice_global_expiry_settings",
        value: updatedValue,
        description: "Global Notice Expiry Settings configured by Super Admin",
      });
    }

    try {
      await clearCachePattern("student:*");
    } catch (_) {}

    return res.json(updatedValue);
  } catch (error) {
    console.error("updateNoticeExpirySettings error:", error);
    return res.status(500).json({ message: "Could not save notice expiry settings." });
  }
};

export const proxyImage = async (req, res) => {
  try {
    const { url } = req.query;
    if (!url || typeof url !== "string") {
      return res.status(400).json({ message: "URL is required" });
    }

    if (url.startsWith("data:image/")) {
      return res.json({ dataUrl: url });
    }

    // SSRF protection: allow only HTTPS from trusted image/media hosts
    let parsedUrl;
    try {
      parsedUrl = new URL(url);
    } catch (_) {
      return res.status(400).json({ message: "Invalid image URL" });
    }
    if (parsedUrl.protocol !== "https:") {
      return res.status(400).json({ message: "Only HTTPS image URLs are allowed" });
    }
    const host = parsedUrl.hostname.toLowerCase();
    const isAllowedHost =
      host === "res.cloudinary.com" ||
      host.endsWith(".cloudinary.com") ||
      host.endsWith(".supabase.co") ||
      host === "classtech.in" ||
      host.endsWith(".classtech.in") ||
      host === "lh3.googleusercontent.com";
    if (!isAllowedHost) {
      return res.status(403).json({ message: "Image host not permitted" });
    }

    const response = await axios.get(parsedUrl.toString(), {
      responseType: "arraybuffer",
      timeout: 8000,
      maxContentLength: 8 * 1024 * 1024,
      maxRedirects: 2,
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
      },
    });

    const contentType = String(response.headers["content-type"] || "image/png").split(";")[0].trim();
    if (!contentType.startsWith("image/")) {
      return res.status(400).json({ message: "Remote resource is not an image" });
    }
    const base64 = Buffer.from(response.data, "binary").toString("base64");
    const dataUrl = `data:${contentType};base64,${base64}`;

    return res.json({ dataUrl });
  } catch (error) {
    console.error("proxyImage error:", error.message);
    return res.status(500).json({ message: "Could not proxy image" });
  }
};

// GET /api/public/pay/:orderId
export const getPublicPaymentOrder = async (req, res) => {
  try {
    const { orderId } = req.params;
    if (!orderId) {
      return res.status(400).json({ message: "Order ID is required." });
    }

    const cleanOrderId = String(orderId).trim();
    const payment = await CashfreePayment.findOne({
      $or: [
        { cfOrderId: cleanOrderId },
        { paymentSessionId: cleanOrderId },
        { _id: cleanOrderId },
      ],
    });

    if (!payment) {
      return res.status(404).json({ message: "Payment order not found or invalid." });
    }

    let institute = null;
    if (payment.institute) {
      institute = await Institute.findById(payment.institute);
    }

    let config = { environment: "production" };
    try {
      config = await getCashfreeConfig();
    } catch (_) {}

    return res.json({
      success: true,
      orderId: payment.cfOrderId,
      paymentSessionId: payment.paymentSessionId,
      amount: Number(payment.amount),
      plan: payment.plan || "Standard",
      type: payment.type || "subscription",
      status: payment.status || "pending",
      environment: config.environment || "production",
      institute: {
        id: institute?._id || institute?.id || payment.institute,
        name: payment.instituteName || institute?.name || "Tuition Center",
        logoUrl: institute?.logoUrl || null,
        ownerName: institute?.ownerName || "",
        adminPhone: institute?.adminPhone || "",
      },
      createdAt: payment.createdAt,
      paidAt: payment.updatedAt,
    });
  } catch (error) {
    console.error("getPublicPaymentOrder error:", error);
    return res.status(500).json({ message: "Could not retrieve payment order." });
  }
};

// POST /api/public/pay/:orderId/verify
export const verifyPublicPaymentOrder = async (req, res) => {
  try {
    const { orderId } = req.params;
    if (!orderId) {
      return res.status(400).json({ message: "Order ID is required." });
    }

    const cleanOrderId = String(orderId).trim();
    const payment = await CashfreePayment.findOne({
      $or: [
        { cfOrderId: cleanOrderId },
        { paymentSessionId: cleanOrderId },
        { _id: cleanOrderId },
      ],
    });

    if (!payment) {
      return res.status(404).json({ message: "Payment order not found." });
    }

    const targetInstId = payment.institute;
    const institute = targetInstId ? await Institute.findById(targetInstId) : null;

    if (payment.status === "success" || payment.status === "paid") {
      return res.json({
        success: true,
        status: "success",
        alreadyVerified: true,
        message: "Payment has already been received and confirmed.",
        paymentType: payment.type,
      });
    }

    let config;
    try {
      config = await getCashfreeConfig();
    } catch (e) {
      return res.status(400).json({ message: "Cashfree gateway credentials not available." });
    }

    const result = await verifyCashfreeOrderWithRetry(payment.cfOrderId || cleanOrderId, config);
    payment.status = result.status;
    if (result.rawData && Object.keys(result.rawData).length > 0) {
      payment.cfPaymentDetails = {
        ...(payment.cfPaymentDetails || {}),
        ...result.rawData,
      };
    }
    await payment.save();

    if (result.status === "success") {
      if (payment.type === "ai_wallet_recharge") {
        if (targetInstId) await creditInstituteAiWallet(targetInstId, payment.amount);
      } else if (payment.type === "subscription") {
        if (institute) {
          institute.subscriptionPaymentStatus = "paid";
          institute.subscriptionPaymentLink = "";
          institute.subscriptionPaidAt = new Date();
          institute.subscriptionPaidAmount = Number(payment.amount || institute.subscriptionAmount || 0);
          if (!institute.payoutApprovalStatus) institute.payoutApprovalStatus = "pending";
          institute.status = "active";
          await institute.save();

          try {
            const metadata = readInstitutesMetadata();
            const instId = String(institute._id || institute.id);
            if (metadata[instId]) {
              metadata[instId].subscriptionPaymentStatus = "paid";
              metadata[instId].subscriptionPaymentLink = "";
              metadata[instId].subscriptionPaidAt = institute.subscriptionPaidAt;
              metadata[instId].subscriptionPaidAmount = institute.subscriptionPaidAmount;
              metadata[instId].status = "active";
              writeInstitutesMetadata(metadata);
            }
          } catch (_) {}
        }
      } else {
        if (targetInstId) await creditInstituteWallet(targetInstId, payment.amount);
      }

      return res.json({
        success: true,
        status: "success",
        message: "Payment successfully received and verified!",
        paymentType: payment.type,
      });
    }

    return res.json({
      success: false,
      status: result.status,
      message: result.status === "pending"
        ? "Payment is still processing with Cashfree. If you completed payment in your UPI app, please wait a few seconds and click Verify again."
        : `Payment status: ${result.status}`,
    });
  } catch (error) {
    console.error("verifyPublicPaymentOrder error:", error);
    return res.status(500).json({ message: error.message || "Could not verify payment order." });
  }
};

/**
 * Public HTML Cashfree Checkout Gateway Page
 * Handles /payments/checkout?session_id=...&order_id=...
 * Embeds Cashfree JS SDK v3 and auto-initiates checkout with redirectTarget: "_self"
 */
export const renderCashfreeCheckoutPage = async (req, res) => {
  try {
    const sessionId =
      req.query.session_id ||
      req.query.paymentSessionId ||
      req.query.payment_session_id ||
      "";
    const cfOrderId =
      req.query.order_id ||
      req.query.cfOrderId ||
      req.query.orderId ||
      "";

    if (!sessionId) {
      return res.status(400).send(`
        <!DOCTYPE html>
        <html>
        <head>
          <meta charset="UTF-8">
          <meta name="viewport" content="width=device-width, initial-scale=1.0">
          <title>ClassTech - Missing Session</title>
          <style>
            body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #f8fafc; display: flex; align-items: center; justify-content: center; min-height: 100vh; margin: 0; padding: 16px; }
            .card { background: white; padding: 36px 24px; border-radius: 20px; box-shadow: 0 10px 30px rgba(0,0,0,0.06); text-align: center; max-width: 400px; width: 100%; }
            h2 { color: #ef4444; margin-top: 0; font-size: 20px; }
            p { color: #64748b; font-size: 14px; line-height: 1.5; }
          </style>
        </head>
        <body>
          <div class="card">
            <h2>Payment Session Not Found</h2>
            <p>A valid Cashfree payment session ID is required to launch secure checkout. Please return to your app or store and try checking out again.</p>
          </div>
        </body>
        </html>
      `);
    }

    let isProd = true;
    try {
      const config = await getCashfreeConfig();
      isProd = config.environment === "production";
    } catch (e) {
      isProd = process.env.NODE_ENV === "production";
    }

    const cashfreeMode = isProd ? "production" : "sandbox";

    const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no">
  <title>ClassTech - Secure Checkout</title>
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
  <link href="https://fonts.googleapis.com/css2?family=Plus+Jakarta+Sans:wght@400;500;600;700;800&display=swap" rel="stylesheet">
  <script src="https://sdk.cashfree.com/js/v3/cashfree.js"></script>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: 'Plus Jakarta Sans', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
      background: #F8FAFC;
      color: #0F172A;
      display: flex;
      align-items: center;
      justify-content: center;
      min-height: 100vh;
      padding: 16px;
    }
    .checkout-card {
      background: #FFFFFF;
      border: 1px solid #E2E8F0;
      border-radius: 24px;
      box-shadow: 0 10px 40px -10px rgba(0, 0, 0, 0.08);
      max-width: 440px;
      width: 100%;
      padding: 36px 28px;
      text-align: center;
    }
    .brand-badge {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      background: #EEF2FF;
      color: #4C3FBE;
      font-size: 13px;
      font-weight: 700;
      padding: 6px 14px;
      border-radius: 999px;
      margin-bottom: 20px;
    }
    .brand-badge svg {
      width: 16px;
      height: 16px;
      fill: currentColor;
    }
    h1 {
      font-size: 20px;
      font-weight: 800;
      color: #0F172A;
      margin-bottom: 8px;
    }
    p.subtitle {
      font-size: 13px;
      color: #64748B;
      margin-bottom: 24px;
      line-height: 1.5;
    }
    .loader {
      width: 48px;
      height: 48px;
      border: 4px solid #EEF2FF;
      border-top: 4px solid #4C3FBE;
      border-radius: 50%;
      animation: spin 1s linear infinite;
      margin: 0 auto 24px;
    }
    @keyframes spin {
      0% { transform: rotate(0deg); }
      100% { transform: rotate(360deg); }
    }
    .order-pill {
      background: #F1F5F9;
      border-radius: 12px;
      padding: 10px 16px;
      font-size: 12px;
      color: #475569;
      margin-bottom: 24px;
      word-break: break-all;
    }
    .order-pill strong {
      color: #0F172A;
    }
    .pay-btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 100%;
      background: #4C3FBE;
      color: #FFFFFF;
      border: none;
      border-radius: 14px;
      padding: 14px 20px;
      font-size: 15px;
      font-weight: 700;
      cursor: pointer;
      box-shadow: 0 4px 14px rgba(76, 63, 190, 0.3);
      transition: all 0.2s ease;
    }
    .pay-btn:hover {
      background: #3B2FAD;
      transform: translateY(-1px);
    }
    .security-note {
      display: flex;
      align-items: center;
      justify-content: center;
      gap: 6px;
      font-size: 11px;
      color: #94A3B8;
      margin-top: 20px;
      font-weight: 500;
    }
  </style>
</head>
<body>
  <div class="checkout-card">
    <div class="brand-badge">
      <svg viewBox="0 0 24 24"><path d="M12 1L3 5v6c0 5.55 3.84 10.74 9 12 5.16-1.26 9-6.45 9-12V5l-9-4zm0 10.99h7c-.53 4.12-3.28 7.79-7 8.94V12H5V6.3l7-3.11v8.8z"/></svg>
      ClassTech Secure Gateway
    </div>
    <h1>Connecting to Payment Gateway</h1>
    <p class="subtitle">Opening Cashfree secure gateway. Please wait a moment while we redirect you to pay with UPI, Cards, or NetBanking.</p>

    <div class="loader" id="loader"></div>

    ${cfOrderId ? `<div class="order-pill">Order Reference: <strong>${cfOrderId}</strong></div>` : ""}

    <button id="payBtn" class="pay-btn" onclick="startCheckout()" style="display: none;">
      Click here to Pay Now
    </button>

    <div class="security-note">
      <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><path d="M18 8h-1V6c0-2.76-2.24-5-5-5S7 3.24 7 6v2H6c-1.1 0-2 .9-2 2v10c0 1.1.9 2 2 2h12c1.1 0 2-.9 2-2V10c0-1.1-.9-2-2-2zm-6 9c-1.1 0-2-.9-2-2s.9-2 2-2 2 .9 2 2-.9 2-2 2zm3.1-9H8.9V6c0-1.71 1.39-3.1 3.1-3.1 1.71 0 3.1 1.39 3.1 3.1v2z"/></svg>
      256-Bit SSL Secured by Cashfree Payments
    </div>
  </div>

  <script>
    const sessionId = "${sessionId}";
    const mode = "${cashfreeMode}";
    let cashfree;

    function initAndCheckout() {
      try {
        if (typeof Cashfree !== 'function') {
          setTimeout(initAndCheckout, 200);
          return;
        }
        cashfree = Cashfree({ mode: mode });
        cashfree.checkout({
          paymentSessionId: sessionId,
          redirectTarget: "_self"
        }).then(function(result) {
          if (result && result.error) {
            console.error("Cashfree checkout error:", result.error);
            document.getElementById("payBtn").style.display = "inline-flex";
          }
        }).catch(function(err) {
          console.error("Cashfree invoke error:", err);
          document.getElementById("payBtn").style.display = "inline-flex";
        });
      } catch (err) {
        console.error("Initialization error:", err);
        document.getElementById("payBtn").style.display = "inline-flex";
      }
    }

    function startCheckout() {
      if (cashfree) {
        cashfree.checkout({
          paymentSessionId: sessionId,
          redirectTarget: "_self"
        });
      } else {
        initAndCheckout();
      }
    }

    window.addEventListener("DOMContentLoaded", function() {
      setTimeout(initAndCheckout, 400);
      setTimeout(function() {
        document.getElementById("payBtn").style.display = "inline-flex";
      }, 3000);
    });
  </script>
</body>
</html>`;

    res.setHeader("Content-Type", "text/html");
    return res.status(200).send(html);
  } catch (err) {
    console.error("renderCashfreeCheckoutPage error:", err);
    return res.status(500).send("Error rendering checkout page: " + err.message);
  }
};




