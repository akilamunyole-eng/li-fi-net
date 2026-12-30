const { initializeApp } = require("firebase-admin/app");
const { FieldValue, getFirestore } = require("firebase-admin/firestore");
const { defineSecret } = require("firebase-functions/params");
const { HttpsError, onCall, onRequest } = require("firebase-functions/v2/https");
const logger = require("firebase-functions/logger");

initializeApp();
const db = getFirestore();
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
  const response = await fetch(
    "https://sandbox.safaricom.co.ke/oauth/v1/generate?grant_type=client_credentials",
    {
      headers: {
        Authorization: `Basic ${Buffer.from(
          `${mpesaConsumerKey.value()}:${mpesaConsumerSecret.value()}`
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
  const shortcode = mpesaShortcode.value();
  const timestamp = darajaTimestamp();
  const password = Buffer.from(`${shortcode}${mpesaPasskey.value()}${timestamp}`).toString("base64");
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

exports.initiateStkPush = onCall({ secrets: mpesaSecrets }, async (request) => {
  const user = requireUser(request);
  const phoneNumber = normalizeKenyanPhone(request.data?.phone);
  const amountKsh = Number(request.data?.amountKsh);
  if (!phoneNumber || !Number.isInteger(amountKsh) || amountKsh !== premiumAmountKsh) {
    throw new HttpsError("invalid-argument", "Enter a valid Kenyan phone number. The Premium Pass costs KSh 200.");
  }

  const userRef = db.collection("users").doc(user.uid);
  const userSnap = await userRef.get();
  if (!userSnap.exists) {
    throw new HttpsError("failed-precondition", "Your account profile is not available.");
  }
  if (userSnap.data().tier === "premium") {
    throw new HttpsError("already-exists", "Your account already has Premium.");
  }

  const callbackUrl = mpesaCallbackUrl.value();
  const shortcode = mpesaShortcode.value();
  if (!/^https:\/\//i.test(callbackUrl) || !shortcode) {
    throw new HttpsError("failed-precondition", "M-Pesa sandbox configuration is incomplete.");
  }

  const timestamp = darajaTimestamp();
  const password = Buffer.from(`${shortcode}${mpesaPasskey.value()}${timestamp}`).toString("base64");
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
    uid: user.uid,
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
});

exports.mpesaCallback = onRequest({ secrets: mpesaSecrets }, async (req, res) => {
  if (req.method !== "POST") {
    res.status(405).json({ error: "Method not allowed." });
    return;
  }

  const callback = req.body?.Body?.stkCallback;
  const checkoutRequestId = callback?.CheckoutRequestID;
  const merchantRequestId = callback?.MerchantRequestID;
  const resultCode = callback?.ResultCode;
  if (!callback || typeof checkoutRequestId !== "string" ||
      checkoutRequestId.includes("/") || typeof merchantRequestId !== "string" ||
      !Number.isInteger(resultCode)) {
    res.status(400).json({ error: "Invalid callback payload." });
    return;
  }

  const paymentRef = db.collection("mpesaPayments").doc(checkoutRequestId);
  try {
    const initialPaymentSnap = await paymentRef.get();
    if (!initialPaymentSnap.exists) {
      res.status(404).json({ error: "Payment was not found." });
      return;
    }
    const initialPayment = initialPaymentSnap.data();
    if (initialPayment.status !== "pending") {
      res.status(200).json({ ResultCode: 0, ResultDesc: "Accepted" });
      return;
    }
    if (initialPayment.merchantRequestId !== merchantRequestId) {
      res.status(400).json({ error: "Callback does not match the pending payment." });
      return;
    }

    const success = resultCode === 0;
    const metadata = readCallbackMetadata(callback.CallbackMetadata?.Item);
    if (success &&
        (!Number.isFinite(Number(metadata.Amount)) ||
         Number(metadata.Amount) !== initialPayment.amountKsh ||
         String(metadata.PhoneNumber) !== initialPayment.phoneNumber ||
         typeof metadata.MpesaReceiptNumber !== "string" ||
         !metadata.MpesaReceiptNumber.trim())) {
      res.status(400).json({ error: "Callback details do not match the pending payment." });
      return;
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
      res.status(404).json({ error: "Payment was not found." });
      return;
    }
    if (error.code === "invalid-argument") {
      res.status(400).json({ error: "Callback does not match the pending payment." });
      return;
    }
    logger.error("Could not verify or process M-Pesa callback.", error);
    res.status(500).json({ error: "Payment callback processing failed." });
    return;
  }

  res.status(200).json({ ResultCode: 0, ResultDesc: "Accepted" });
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
const express = require("express");

const app = express();
app.use(express.json());

const PORT = process.env.PORT || 3000;

app.get("/health", (req, res) => {
  res.status(200).json({ ok: true, service: "li-fi-net" });
});

app.post("/mpesa/stk-push", (req, res) => {
  // Wire Daraja STK Push here using env vars
  res.status(501).json({ error: "STK Push handler not wired yet" });
});

app.post("/mpesa/callback", (req, res) => {
  // Acknowledge Safaricom callback quickly
  res.status(200).json({ ResultCode: 0, ResultDesc: "Accepted" });
});

app.listen(PORT, "0.0.0.0", () => {
  console.log(`Li-fi net backend listening on port ${PORT}`);
});
