const http = require("node:http");
const { getAuth } = require("firebase-admin/auth");
const { initializeApp } = require("firebase-admin/app");
const { FieldValue, getFirestore } = require("firebase-admin/firestore");
const { defineSecret } = require("firebase-functions/params");
const { HttpsError, onCall, onRequest } = require("firebase-functions/v2/https");
const logger = require("firebase-functions/logger");

initializeApp();
const db = getFirestore();
const allowedOrigin = "https://li-fi-net.web.app";
const mpesaConsumerKey = defineSecret("MPESA_CONSUMER_KEY");
const mpesaConsumerSecret = defineSecret("MPESA_CONSUMER_SECRET");
const mpesaPasskey = defineSecret("MPESA_PASSKEY");
const mpesaShortcode = defineSecret("MPESA_SHORTCODE");
const mpesaCallbackUrl = defineSecret("MPESA_CALLBACK_URL");
const mpesaSecrets = [
  mpesaConsumerKey,
  mpesaConsumerSecret,
  mpesaPasskey,
  mpesaShortcode,
  mpesaCallbackUrl
];
const premiumAmountKsh = 200;

function readMpesaConfig(name) {
  const value = process.env[name];
  if (!value) {
    throw new Error(`M-Pesa configuration is missing ${name}.`);
  }
  return value;
}

function normalizeKenyanPhone(value) {
  const phone = String(value || "").trim().replace(/[\s()-]/g, "");
  const international = phone.startsWith("+") ? phone.slice(1) : phone;
  if (/^0[17]\d{8}$/.test(international)) return `254${international.slice(1)}`;
  if (/^254[17]\d{8}$/.test(international)) return international;
  return null;
}

function darajaTimestamp() {
  const kenyaTime = new Date(Date.now() + 3 * 60 * 60 * 1000);
  const pad = (value) => String(value).padStart(2, "0");
  return `${kenyaTime.getUTCFullYear()}${pad(kenyaTime.getUTCMonth() + 1)}` +
    `${pad(kenyaTime.getUTCDate())}${pad(kenyaTime.getUTCHours())}` +
    `${pad(kenyaTime.getUTCMinutes())}${pad(kenyaTime.getUTCSeconds())}`;
}

function readCallbackMetadata(items) {
  if (!Array.isArray(items)) return {};
  return items.reduce((metadata, item) => {
    if (item && ["Amount", "PhoneNumber", "MpesaReceiptNumber"].includes(item.Name)) {
      metadata[item.Name] = item.Value;
    }
    return metadata;
  }, {});
}

async function getDarajaAccessToken() {
  const consumerKey = readMpesaConfig("MPESA_CONSUMER_KEY");
  const consumerSecret = readMpesaConfig("MPESA_CONSUMER_SECRET");
  const response = await fetch(
    "https://sandbox.safaricom.co.ke/oauth/v1/generate?grant_type=client_credentials",
    {
      headers: {
        Authorization: `Basic ${Buffer.from(
          `${consumerKey}:${consumerSecret}`
        ).toString("base64")}`
      },
      signal: AbortSignal.timeout(15000)
    }
  );
  const body = await response.json();
  if (!response.ok || typeof body.access_token !== "string") {
    throw new Error("M-Pesa OAuth request was rejected.");
  }
  return body.access_token;
}

async function verifyDarajaCallback(checkoutRequestId, merchantRequestId, resultCode) {
  const shortcode = readMpesaConfig("MPESA_SHORTCODE");
  const timestamp = darajaTimestamp();
  const password = Buffer.from(
    `${shortcode}${readMpesaConfig("MPESA_PASSKEY")}${timestamp}`
  ).toString("base64");
  const response = await fetch(
    "https://sandbox.safaricom.co.ke/mpesa/stkpushquery/v1/query",
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${await getDarajaAccessToken()}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        BusinessShortCode: shortcode,
        Password: password,
        Timestamp: timestamp,
        CheckoutRequestID: checkoutRequestId
      }),
      signal: AbortSignal.timeout(15000)
    }
  );
  const body = await response.json();
  if (!response.ok || String(body?.ResponseCode) !== "0" ||
      String(body?.CheckoutRequestID) !== checkoutRequestId ||
      String(body?.MerchantRequestID) !== merchantRequestId ||
      Number(body?.ResultCode) !== resultCode) {
    throw new Error("M-Pesa transaction status could not be verified.");
  }
}

function requireUser(request) {
  if (!request.auth) {
    throw new HttpsError("unauthenticated", "Sign in to continue.");
  }
  return request.auth;
}

exports.requestRedemption = onCall(async (request) => {
  const user = requireUser(request);
  const bundleMb = Number(request.data?.bundleMb);
  const phone = String(request.data?.phone || "").trim();

  if (![250, 500, 1500].includes(bundleMb) || !/^0\d{9}$/.test(phone)) {
    throw new HttpsError("invalid-argument", "Choose a valid bundle and recipient phone.");
  }

  const userRef = db.collection("users").doc(user.uid);
  const redemptionRef = db.collection("redemptions").doc();
  await db.runTransaction(async (transaction) => {
    const userSnap = await transaction.get(userRef);
    if (!userSnap.exists) {
      throw new HttpsError("failed-precondition", "Your account profile is not available.");
    }
    const profile = userSnap.data();
    if (bundleMb === 1500 && profile.tier !== "premium") {
      throw new HttpsError("failed-precondition", "The 1.5 GB bundle requires Premium.");
    }
    const balance = Number(profile.mbBalance) || 0;
    if (balance < bundleMb) {
      throw new HttpsError("failed-precondition", `Insufficient balance. You need ${bundleMb} MB.`);
    }

    transaction.update(userRef, { mbBalance: balance - bundleMb });
    transaction.set(redemptionRef, {
      uid: user.uid,
      email: user.token.email || "",
      bundleMb,
      phone,
      status: "pending_batch",
      createdAt: FieldValue.serverTimestamp()
    });
  });

  return { redemptionId: redemptionRef.id };
});

async function initiatePremiumStkPush(uid, phone, amount) {
  const phoneNumber = normalizeKenyanPhone(phone);
  const amountKsh = Number(amount);
  if (!phoneNumber || !Number.isInteger(amountKsh) || amountKsh !== premiumAmountKsh) {
    throw new HttpsError("invalid-argument", "Enter a valid Kenyan phone number. The Premium Pass costs KSh 200.");
  }

  const userRef = db.collection("users").doc(uid);
  const userSnap = await userRef.get();
  if (!userSnap.exists) {
    throw new HttpsError("failed-precondition", "Your account profile is not available.");
  }
  if (userSnap.data().tier === "premium" || userSnap.data().premium === true) {
    throw new HttpsError("already-exists", "Your account already has Premium.");
  }

  const callbackUrl = readMpesaConfig("MPESA_CALLBACK_URL");
  const shortcode = readMpesaConfig("MPESA_SHORTCODE");
  if (!/^https:\/\//i.test(callbackUrl) || !shortcode) {
    throw new HttpsError("failed-precondition", "M-Pesa sandbox configuration is incomplete.");
  }

  const timestamp = darajaTimestamp();
  const password = Buffer.from(
    `${shortcode}${readMpesaConfig("MPESA_PASSKEY")}${timestamp}`
  ).toString("base64");
  let stkResponse;
  let stkBody;
  try {
    const accessToken = await getDarajaAccessToken();

    stkResponse = await fetch(
      "https://sandbox.safaricom.co.ke/mpesa/stkpush/v1/processrequest",
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          BusinessShortCode: shortcode,
          Password: password,
          Timestamp: timestamp,
          TransactionType: "CustomerPayBillOnline",
          Amount: amountKsh,
          PartyA: phoneNumber,
          PartyB: shortcode,
          PhoneNumber: phoneNumber,
          CallBackURL: callbackUrl,
          AccountReference: "Li-fi Premium",
          TransactionDesc: "Li-fi net Premium Pass"
        }),
        signal: AbortSignal.timeout(15000)
      }
    );
    stkBody = await stkResponse.json();
  } catch (error) {
    logger.error("M-Pesa STK request failed.", error);
    throw new HttpsError("unavailable", "Could not reach the M-Pesa sandbox. Please try again.");
  }

  const checkoutRequestId = stkBody?.CheckoutRequestID;
  const merchantRequestId = stkBody?.MerchantRequestID;
  if (!stkResponse.ok || String(stkBody?.ResponseCode) !== "0" ||
      typeof checkoutRequestId !== "string" || checkoutRequestId.includes("/") ||
      typeof merchantRequestId !== "string") {
    logger.warn("M-Pesa sandbox rejected an STK request.", {
      responseCode: stkBody?.ResponseCode
    });
    throw new HttpsError("failed-precondition", "M-Pesa could not start the payment. Please try again.");
  }

  await db.collection("mpesaPayments").doc(checkoutRequestId).create({
    uid,
    purpose: "premium",
    amountKsh,
    phoneNumber,
    merchantRequestId,
    status: "pending",
    resultCode: null,
    mpesaReceiptNumber: null,
    createdAt: FieldValue.serverTimestamp(),
    updatedAt: FieldValue.serverTimestamp()
  });

  return { checkoutRequestId, status: "pending" };
}

exports.initiateStkPush = onCall({ secrets: mpesaSecrets }, async (request) => {
  const user = requireUser(request);
  return initiatePremiumStkPush(
    user.uid,
    request.data?.phone,
    request.data?.amountKsh
  );
});

async function processMpesaCallback(body) {
  const callback = body?.Body?.stkCallback;
  const checkoutRequestId = callback?.CheckoutRequestID;
  const merchantRequestId = callback?.MerchantRequestID;
  const resultCode = callback?.ResultCode;
  if (!callback || typeof checkoutRequestId !== "string" ||
      checkoutRequestId.includes("/") || typeof merchantRequestId !== "string" ||
      !Number.isInteger(resultCode)) {
    return { statusCode: 400, body: { error: "Invalid callback payload." } };
  }

  const paymentRef = db.collection("mpesaPayments").doc(checkoutRequestId);
  try {
    const initialPaymentSnap = await paymentRef.get();
    if (!initialPaymentSnap.exists) {
      return { statusCode: 404, body: { error: "Payment was not found." } };
    }
    const initialPayment = initialPaymentSnap.data();
    if (initialPayment.status !== "pending") {
      return { statusCode: 200, body: { ResultCode: 0, ResultDesc: "Accepted" } };
    }
    if (initialPayment.merchantRequestId !== merchantRequestId) {
      return {
        statusCode: 400,
        body: { error: "Callback does not match the pending payment." }
      };
    }

    const success = resultCode === 0;
    const metadata = readCallbackMetadata(callback.CallbackMetadata?.Item);
    if (success &&
        (!Number.isFinite(Number(metadata.Amount)) ||
         Number(metadata.Amount) !== initialPayment.amountKsh ||
         String(metadata.PhoneNumber) !== initialPayment.phoneNumber ||
         typeof metadata.MpesaReceiptNumber !== "string" ||
         !metadata.MpesaReceiptNumber.trim())) {
      return {
        statusCode: 400,
        body: { error: "Callback details do not match the pending payment." }
      };
    }

    await verifyDarajaCallback(checkoutRequestId, merchantRequestId, resultCode);

    await db.runTransaction(async (transaction) => {
      const paymentSnap = await transaction.get(paymentRef);
      if (!paymentSnap.exists) {
        const error = new Error("Payment was not found.");
        error.code = "not-found";
        throw error;
      }
      const payment = paymentSnap.data();
      if (payment.status !== "pending") return;
      if (payment.merchantRequestId !== merchantRequestId) {
        const error = new Error("Callback does not match the payment.");
        error.code = "invalid-argument";
        throw error;
      }

      let userRef;
      let userSnap;
      if (success && payment.purpose === "premium" && payment.amountKsh === premiumAmountKsh) {
        userRef = db.collection("users").doc(payment.uid);
        userSnap = await transaction.get(userRef);
        if (!userSnap.exists) {
          const error = new Error("Payment owner profile was not found.");
          error.code = "not-found";
          throw error;
        }
      }

      transaction.update(paymentRef, {
        status: success ? "success" : "failed",
        resultCode,
        mpesaReceiptNumber: success ? metadata.MpesaReceiptNumber : null,
        updatedAt: FieldValue.serverTimestamp()
      });
      if (userRef && userSnap) {
        transaction.update(userRef, {
          tier: "premium",
          premium: true,
          premiumActivatedAt: FieldValue.serverTimestamp(),
          premiumPaymentId: checkoutRequestId
        });
      }
    });
  } catch (error) {
    if (error.code === "not-found") {
      return { statusCode: 404, body: { error: "Payment was not found." } };
    }
    if (error.code === "invalid-argument") {
      return {
        statusCode: 400,
        body: { error: "Callback does not match the pending payment." }
      };
    }
    logger.error("Could not verify or process M-Pesa callback.", error);
    return { statusCode: 500, body: { error: "Payment callback processing failed." } };
  }

  return { statusCode: 200, body: { ResultCode: 0, ResultDesc: "Accepted" } };
}

function applyCors(req, res) {
  res.setHeader("Vary", "Origin");
  if (req.headers.origin === allowedOrigin) {
    res.setHeader("Access-Control-Allow-Origin", allowedOrigin);
    res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type");
    res.setHeader("Access-Control-Max-Age", "86400");
  }
}

exports.mpesaCallback = onRequest({ secrets: mpesaSecrets }, async (req, res) => {
  applyCors(req, res);
  if (req.method === "OPTIONS") {
    res.status(204).send("");
    return;
  }
  if (req.method !== "POST") {
    res.status(405).json({ error: "Method not allowed." });
    return;
  }
  const result = await processMpesaCallback(req.body);
  res.status(result.statusCode).json(result.body);
});

exports.submitSurveyResponse = onCall(async (request) => {
  const user = requireUser(request);
  const offerId = String(request.data?.offerId || "").trim();
  const answers = request.data?.answers;
  if (!offerId || !Array.isArray(answers) ||
      answers.some((answer) => typeof answer !== "string" || !answer.trim())) {
    throw new HttpsError("invalid-argument", "Answer every survey question.");
  }

  const offerRef = db.collection("offers").doc(offerId);
  const userRef = db.collection("users").doc(user.uid);
  const completionRef = db.collection("survey_completions").doc(`${user.uid}_${offerId}`);
  const priorResponses = db.collection("survey_completions")
    .where("uid", "==", user.uid)
    .where("offerId", "==", offerId);

  await db.runTransaction(async (transaction) => {
    const [offerSnap, userSnap, completionSnap, priorResponsesSnap] = await Promise.all([
      transaction.get(offerRef),
      transaction.get(userRef),
      transaction.get(completionRef),
      transaction.get(priorResponses)
    ]);
    if (!offerSnap.exists || !userSnap.exists) {
      throw new HttpsError("not-found", "Survey or account profile is no longer available.");
    }
    if (completionSnap.exists || !priorResponsesSnap.empty) {
      throw new HttpsError("already-exists", "You already submitted this survey.");
    }

    const offer = offerSnap.data();
    const questions = Array.isArray(offer.questions)
      ? offer.questions.map((question) => String(question).trim()).filter(Boolean)
      : [];
    if (offer.status !== "active" || offer.kind !== "direct_sponsor" ||
        answers.length !== questions.length) {
      throw new HttpsError("failed-precondition", "Survey is no longer active or its questions changed.");
    }

    const baseRewardMb = Number(offer.rewardMb);
    if (!Number.isFinite(baseRewardMb) || baseRewardMb <= 0) {
      throw new HttpsError("failed-precondition", "This survey has an invalid reward.");
    }
    const profile = userSnap.data();
    const rewardMb = baseRewardMb * (profile.tier === "premium" ? 1.25 : 1);
    const referrerUid = profile.referredBy;
    const referrerRef = typeof referrerUid === "string" && referrerUid !== user.uid
      ? db.collection("users").doc(referrerUid)
      : null;
    const referrerSnap = referrerRef ? await transaction.get(referrerRef) : null;

    transaction.create(completionRef, {
      uid: user.uid,
      email: user.token.email || "",
      offerId,
      sponsor: offer.sponsor || "",
      answers: answers.map((answer) => answer.trim()),
      status: "approved",
      rewardMb: baseRewardMb,
      effectiveRewardMb: rewardMb,
      submittedAt: FieldValue.serverTimestamp()
    });
    transaction.update(userRef, {
      mbBalance: (Number(profile.mbBalance) || 0) + rewardMb,
      totalMbEarned: (Number(profile.totalMbEarned) || 0) + rewardMb
    });
    if (referrerSnap?.exists) {
      const referrer = referrerSnap.data();
      const referralRewardMb = rewardMb * (referrer.tier === "premium" ? 0.15 : 0.1);
      transaction.update(referrerRef, {
        mbBalance: (Number(referrer.mbBalance) || 0) + referralRewardMb,
        referralMbEarned: (Number(referrer.referralMbEarned) || 0) + referralRewardMb,
        totalMbEarned: (Number(referrer.totalMbEarned) || 0) + referralRewardMb
      });
    }
  });

  return { status: "approved" };
});

function sendJson(res, statusCode, body) {
  res.writeHead(statusCode, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;

    req.on("data", (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > 1024 * 1024) {
        settled = true;
        req.resume();
        const error = new Error("Request body is too large.");
        error.statusCode = 413;
        reject(error);
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (settled) return;
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
        if (!body || typeof body !== "object" || Array.isArray(body)) {
          throw new Error("Request body must be a JSON object.");
        }
        resolve(body);
      } catch {
        const invalidBodyError = new Error("Request body must be a valid JSON object.");
        invalidBodyError.statusCode = 400;
        reject(invalidBodyError);
      }
    });
    req.on("error", (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    });
  });
}

function stkPushHttpStatus(error) {
  switch (error.code) {
    case "unauthenticated":
      return 401;
    case "invalid-argument":
      return 400;
    case "already-exists":
      return 409;
    case "failed-precondition":
      return 503;
    case "unavailable":
      return 503;
    default:
      return 500;
  }
}

async function handleRenderRequest(req, res) {
  applyCors(req, res);
  const requestUrl = new URL(req.url, "http://localhost");
  const isStkPush = requestUrl.pathname === "/mpesa/stk-push";
  const isCallback = requestUrl.pathname === "/mpesa/callback";

  if (req.method === "OPTIONS") {
    res.writeHead(204);
    res.end();
    return;
  }
  if (!isStkPush && !isCallback) {
    sendJson(res, 404, { error: "Not found." });
    return;
  }
  if (req.method !== "POST") {
    sendJson(res, 405, { error: "Method not allowed." });
    return;
  }

  let body;
  try {
    body = await readJsonBody(req);
  } catch (error) {
    sendJson(res, error.statusCode || 400, { error: error.message });
    return;
  }

  if (isCallback) {
    const result = await processMpesaCallback(body);
    sendJson(res, result.statusCode, result.body);
    return;
  }

  const authorization = req.headers.authorization || "";
  const bearerMatch = authorization.match(/^Bearer\s+(.+)$/i);
  if (!bearerMatch) {
    sendJson(res, 401, { error: "Sign in to continue." });
    return;
  }

  let decodedToken;
  try {
    decodedToken = await getAuth().verifyIdToken(bearerMatch[1]);
  } catch (error) {
    const invalidTokenCodes = [
      "auth/argument-error",
      "auth/id-token-expired",
      "auth/invalid-id-token"
    ];
    const invalidToken = invalidTokenCodes.includes(error.code);
    if (!invalidToken) {
      logger.error("Could not validate Firebase ID token.", error);
    }
    sendJson(res, invalidToken ? 401 : 503, {
      error: invalidToken
        ? "Your sign-in session is invalid. Please sign in again."
        : "Authentication could not be verified. Please try again."
    });
    return;
  }

  try {
    const result = await initiatePremiumStkPush(
      decodedToken.uid,
      body.phone,
      body.amountKsh
    );
    sendJson(res, 200, result);
  } catch (error) {
    const statusCode = stkPushHttpStatus(error);
    if (statusCode === 500) {
      logger.error("Could not start M-Pesa payment.", error);
    }
    sendJson(res, statusCode, {
      error: statusCode === 500 ? "Could not start payment. Please try again." : error.message
    });
  }
}

if (require.main === module) {
  const port = Number(process.env.PORT) || 3000;
  http.createServer((req, res) => {
    handleRenderRequest(req, res).catch((error) => {
      logger.error("Render API request failed.", error);
      if (!res.headersSent) {
        sendJson(res, 500, { error: "Request processing failed." });
      } else {
        res.end();
      }
    });
  }).listen(port, "0.0.0.0", () => {
    logger.info(`Li-fi net API listening on port ${port}.`);
  });
}
