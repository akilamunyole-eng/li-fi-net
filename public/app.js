import { initializeApp } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js";
import {
  getAuth,
  onAuthStateChanged,
  signInWithEmailAndPassword,
  createUserWithEmailAndPassword,
  sendPasswordResetEmail,
  signOut
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js";
import {
  getFirestore,
  doc,
  getDoc,
  setDoc,
  updateDoc,
  addDoc,
  collection,
  query,
  where,
  orderBy,
  limit,
  onSnapshot,
  getDocs,
  serverTimestamp,
  increment
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";
import { getFunctions, httpsCallable } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-functions.js";

const firebaseConfig = {
  apiKey: "AIzaSyDTdQlk_Ii2X8jdMwq0KRkn4Yt4EUrUosA",
  authDomain: "li-fi-net.firebaseapp.com",
  projectId: "li-fi-net",
  storageBucket: "li-fi-net.firebasestorage.app",
  messagingSenderId: "749907278311",
  appId: "1:749907278311:web:a05053333eb7be04036542"
};

const OWNER_UID = "0kKsqBQERTWBJTzKnaxPw71PKgQ2";
const MPESA_API_URL = "https://li-fi-net.onrender.com";
const OFFERWALL_CONFIG = {
  provider: "cpx",
  appId: "", // Set a valid provider app ID to enable the iframe.
  enabled: false
};
const app = initializeApp(firebaseConfig);
const auth = getAuth(app);
const db = getFirestore(app);
const functions = getFunctions(app);
const requestRedemption = httpsCallable(functions, "requestRedemption");
const submitSurveyResponse = httpsCallable(functions, "submitSurveyResponse");

let currentUser = null;
let currentProfile = null;
let paymentStatusUnsubscribe = null;
let authMode = "login";
let adminUiInitialized = false;
let activeListenerUnsubscribers = [];
let authStateVersion = 0;
let completedOfferIds = new Set();

function attachSnapshotListener(name, target, onNext, onError) {
  const unsubscribe = onSnapshot(target, onNext, (err) => {
    console.error(`[listener:${name}]`, err);
    if (onError) onError(err);
  });
  activeListenerUnsubscribers.push(unsubscribe);
}

// Pre-fill ?ref= parameter if present
const urlRef = new URLSearchParams(window.location.search).get("ref");
const authRefInput = document.getElementById("auth-ref");
if (urlRef && authRefInput) authRefInput.value = urlRef;

// Auth tab switcher
document.querySelectorAll(".tab-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    document.querySelectorAll(".tab-btn").forEach((b) => b.classList.remove("active"));
    btn.classList.add("active");
    authMode = btn.dataset.auth;
    document.getElementById("auth-submit-btn").textContent =
      authMode === "login" ? "Login" : "Create Account";
    document.getElementById("forgot-password-btn").hidden = authMode !== "login";
  });
});

const authForm = document.getElementById("auth-form");
const recoveryForm = document.getElementById("recovery-form");
const recoveryConfirmation = document.getElementById("recovery-confirmation");
const recoveryEmailInput = document.getElementById("recovery-email");
const authTabs = document.querySelector(".tabs");
const authError = document.getElementById("auth-error");
const recoveryResendButton = document.getElementById("recovery-resend-btn");
let recoveryCooldownInterval = null;

function showLoginForm() {
  recoveryForm.hidden = true;
  recoveryConfirmation.hidden = true;
  authForm.hidden = false;
  authTabs.hidden = false;
  document.getElementById("forgot-password-btn").hidden = authMode !== "login";
  authError.textContent = "";
}

function maskEmail(email) {
  const [localPart, domain] = email.split("@");
  if (!domain) return email;
  const [domainName, ...domainSuffix] = domain.split(".");
  const maskPart = (part) => part.length < 2
    ? `${part[0] || ""}*`
    : `${part[0]}${"*".repeat(Math.min(part.length - 1, 6))}`;
  return `${maskPart(localPart)}@${maskPart(domainName)}${domainSuffix.map((suffix) => `.${suffix}`).join("")}`;
}

function startRecoveryCooldown() {
  if (recoveryCooldownInterval) clearInterval(recoveryCooldownInterval);
  let recoveryCooldownRemaining = 60;
  recoveryResendButton.disabled = true;
  recoveryResendButton.textContent = `Resend available in ${recoveryCooldownRemaining}s`;
  recoveryCooldownInterval = setInterval(() => {
    recoveryCooldownRemaining -= 1;
    if (recoveryCooldownRemaining <= 0) {
      clearInterval(recoveryCooldownInterval);
      recoveryCooldownInterval = null;
      recoveryResendButton.disabled = false;
      recoveryResendButton.textContent = "Resend reset link";
      return;
    }
    recoveryResendButton.textContent = `Resend available in ${recoveryCooldownRemaining}s`;
  }, 1000);
}

function showRecoveryConfirmation(email) {
  document.getElementById("recovery-confirmation-email").textContent = maskEmail(email);
  authForm.hidden = true;
  recoveryForm.hidden = true;
  recoveryConfirmation.hidden = false;
  authTabs.hidden = true;
  document.getElementById("forgot-password-btn").hidden = true;
  authError.textContent = "";
  startRecoveryCooldown();
}

function recoveryErrorMessage(error) {
  switch (error.code) {
    case "auth/invalid-email":
      return "Enter a valid email address.";
    case "auth/too-many-requests":
      return "Too many reset attempts. Wait a few minutes before trying again.";
    case "auth/network-request-failed":
      return "Network error. Check your connection and try again.";
    default:
      return "We couldn’t send the reset link. Please try again.";
  }
}

async function sendRecoveryEmail(email) {
  try {
    await sendPasswordResetEmail(auth, email, {
      url: "https://li-fi-net.web.app/",
      handleCodeInApp: false
    });
  } catch (error) {
    if (error.code === "auth/user-not-found" || error.code === "auth/email-not-found") return;
    throw error;
  }
}

document.getElementById("forgot-password-btn").addEventListener("click", () => {
  recoveryEmailInput.value = document.getElementById("auth-email").value.trim();
  authError.textContent = "";
  authForm.hidden = true;
  authTabs.hidden = true;
  document.getElementById("forgot-password-btn").hidden = true;
  recoveryForm.hidden = false;
  recoveryConfirmation.hidden = true;
  recoveryEmailInput.focus();
});

document.getElementById("recovery-back-btn").addEventListener("click", showLoginForm);
document.getElementById("recovery-confirmation-back-btn").addEventListener("click", showLoginForm);
recoveryEmailInput.addEventListener("invalid", () => {
  authError.textContent = "Enter a valid email address.";
});

recoveryForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const email = recoveryEmailInput.value.trim();
  authError.textContent = "";
  const submitButton = document.getElementById("recovery-submit-btn");
  submitButton.disabled = true;
  try {
    await sendRecoveryEmail(email);
    showRecoveryConfirmation(email);
  } catch (error) {
    authError.textContent = recoveryErrorMessage(error);
  } finally {
    submitButton.disabled = false;
  }
});

recoveryResendButton.addEventListener("click", async () => {
  const email = recoveryEmailInput.value.trim();
  recoveryResendButton.disabled = true;
  authError.textContent = "";
  try {
    await sendRecoveryEmail(email);
    startRecoveryCooldown();
  } catch (error) {
    authError.textContent = recoveryErrorMessage(error);
    recoveryResendButton.disabled = false;
  }
});

// Login / Signup
authForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  const email = document.getElementById("auth-email").value.trim();
  const password = document.getElementById("auth-password").value;
  const referredBy = document.getElementById("auth-ref").value.trim();
  const errEl = document.getElementById("auth-error");
  errEl.textContent = "";

  try {
    if (authMode === "login") {
      await signInWithEmailAndPassword(auth, email, password);
    } else {
      const cred = await createUserWithEmailAndPassword(auth, email, password);
      await setDoc(doc(db, "users", cred.user.uid), {
        email,
        tier: "free",
        mbBalance: 0,
        totalMbEarned: 0,
        referralMbEarned: 0,
        invitedCount: 0,
        referredBy: referredBy || null,
        streakDays: 1,
        streakFreezes: 0,
        lastActiveDate: getTodayKey(),
        lastActiveAt: serverTimestamp(),
        createdAt: serverTimestamp()
      });
      if (referredBy) {
        try {
          await updateDoc(doc(db, "users", referredBy), { invitedCount: increment(1) });
        } catch (_) {}
      }
    }
  } catch (err) {
    errEl.textContent = err.message;
  }
});

document.getElementById("logout-btn").addEventListener("click", () => signOut(auth));

function getTodayKey(offsetDays = 0) {
  const d = new Date(Date.now() + offsetDays * 86400000);
  return d.toISOString().slice(0, 10);
}

async function syncDailyStreak(uid, data) {
  const today = getTodayKey(0);
  const yesterday = getTodayKey(-1);
  if (data.lastActiveDate === today) {
    await updateDoc(doc(db, "users", uid), { lastActiveAt: serverTimestamp() });
    return;
  }

  let streak = data.streakDays || 0;
  let freezes = data.streakFreezes || 0;

  if (data.lastActiveDate === yesterday) {
    streak += 1;
    if (streak % 7 === 0 && freezes < 3) {
      freezes += 1;
    }
  } else if (data.lastActiveDate) {
    if (freezes > 0) {
      freezes -= 1;
    } else {
      streak = 1;
    }
  } else {
    streak = 1;
  }

  await updateDoc(doc(db, "users", uid), {
    streakDays: streak,
    streakFreezes: freezes,
    lastActiveDate: today,
    lastActiveAt: serverTimestamp()
  });
}

onAuthStateChanged(auth, async (user) => {
  const stateVersion = ++authStateVersion;
  activeListenerUnsubscribers.forEach((unsubscribe) => unsubscribe());
  activeListenerUnsubscribers = [];
  paymentStatusUnsubscribe = null;
  currentUser = user;
  currentProfile = null;
  if (!user) {
    document.getElementById("auth-section").style.display = "block";
    document.getElementById("dashboard-section").style.display = "none";
    document.getElementById("user-pills").style.display = "none";
    document.getElementById("admin-section").style.display = "none";
    completedOfferIds = new Set();
    return;
  }

  document.getElementById("admin-section").style.display = "none";
  document.getElementById("auth-section").style.display = "none";
  document.getElementById("dashboard-section").style.display = "block";
  document.getElementById("user-pills").style.display = "flex";

  const userRef = doc(db, "users", user.uid);
  const snap = await getDoc(userRef);
  if (stateVersion !== authStateVersion || auth.currentUser?.uid !== user.uid) return;
  if (!snap.exists()) {
    await setDoc(userRef, {
      email: user.email,
      tier: "free",
      mbBalance: 0,
      totalMbEarned: 0,
      referralMbEarned: 0,
      invitedCount: 0,
      streakDays: 1,
      streakFreezes: 0,
      lastActiveDate: getTodayKey(),
      lastActiveAt: serverTimestamp(),
      createdAt: serverTimestamp()
    });
  } else {
    await syncDailyStreak(user.uid, snap.data());
  }
  if (stateVersion !== authStateVersion || auth.currentUser?.uid !== user.uid) return;

  const providerAppId = String(OFFERWALL_CONFIG.appId || "").trim();
  const providerIdIsValid = OFFERWALL_CONFIG.enabled &&
    OFFERWALL_CONFIG.provider === "cpx" &&
    providerAppId !== "" &&
    !/^0+$/.test(providerAppId);
  const iframe = document.getElementById("offerwall-fallback");
  const iframeWrap = document.getElementById("provider-offerwall-wrap");
  const iframeStatus = document.getElementById("provider-offerwall-status");

  if (providerIdIsValid) {
    if (iframeWrap) {
      iframeWrap.hidden = false;
      iframeWrap.style.display = "block";
    }
    if (iframeStatus) {
      iframeStatus.hidden = true;
      iframeStatus.style.display = "none";
    }
    if (iframe) {
      iframe.src =
        `https://offers.cpx-research.com/index.php?app_id=${encodeURIComponent(providerAppId)}`;
    }
  } else {
    if (iframe) iframe.src = "about:blank";
    if (iframeWrap) {
      iframeWrap.style.display = "none";
      iframeWrap.hidden = true;
    }
    if (iframeStatus) {
      iframeStatus.style.display = "none";
      iframeStatus.hidden = true;
    }
  }
  const referralLink = document.getElementById("ref-link-input");
  if (referralLink) {
    referralLink.value = `${window.location.origin}/?ref=${user.uid}`;
  }
  await loadDirectSurveys();
  if (stateVersion !== authStateVersion || auth.currentUser?.uid !== user.uid) return;

  attachSnapshotListener("users/{uid}", userRef, (docSnap) => {
    if (!docSnap.exists()) return;
    currentProfile = docSnap.data();
    const isPremium = currentProfile.tier === "premium";

    document.getElementById("mb-balance").textContent = currentProfile.mbBalance || 0;
    document.getElementById("streak-count").textContent = currentProfile.streakDays || 1;
    document.getElementById("freeze-count").textContent = currentProfile.streakFreezes || 0;

    const remainder = (currentProfile.streakDays || 1) % 7;
    const daysToFreeze = remainder === 0 ? 7 : 7 - remainder;
    document.getElementById("streak-helper").textContent =
      remainder === 0
        ? "Weekly milestone hit! Streak Freeze banked."
        : `${daysToFreeze} more active day(s) until your next Streak Freeze`;

    const tierBadge = document.getElementById("tier-badge");
    tierBadge.textContent = isPremium ? "PREMIUM" : "FREE TIER";
    tierBadge.style.borderColor = isPremium ? "#a3e635" : "#f97316";

    document.getElementById("invited-count").textContent = currentProfile.invitedCount || 0;
    document.getElementById("referral-mb").textContent = `${currentProfile.referralMbEarned || 0} MB`;

    document.getElementById("redeem-1500-btn").style.display = isPremium ? "inline-block" : "none";
    document.getElementById("premium-active-box").style.display = isPremium ? "block" : "none";
    document.getElementById("premium-upgrade-box").style.display = isPremium ? "none" : "block";
  }, (err) => {
    document.getElementById("redeem-msg").textContent =
      `Error loading your profile: ${err.message}`;
  });

  attachSnapshotListener("redemptions (current user)", query(
    collection(db, "redemptions"),
    where("uid", "==", user.uid)
  ), (redemptionsSnap) => {
    renderUserRedemptions(redemptionsSnap);
  }, (err) => {
    document.getElementById("my-redemptions-list").innerHTML =
      `<p class="error-text">Error loading your redemption history: ${err.message}</p>`;
  });

  if (await isOwnerUser(user)) {
    if (stateVersion !== authStateVersion || auth.currentUser?.uid !== user.uid) return;
    document.getElementById("admin-section").style.display = "block";
    initAdminDashboard();
  }
});

async function isOwnerUser(user) {
  if (!user) return false;
  if (user.uid === OWNER_UID) return true;
  const tokenResult = await user.getIdTokenResult();
  return tokenResult.claims.admin === true;
}

function formatRecipientPhone(phone) {
  return /^0\d{9}$/.test(phone)
    ? `${phone.slice(0, 4)} ${phone.slice(4, 7)} ${phone.slice(7)}`
    : phone;
}

function createBatchCard(redemption, { owner = false, onPaid } = {}) {
  const card = document.createElement("article");
  card.className = "batch-card";

  const heading = document.createElement("div");
  heading.className = "batch-card-heading";
  const title = document.createElement("strong");
  title.textContent = `${Number(redemption.bundleMb || redemption.mb) || 0} MB bundle`;
  const badge = document.createElement("span");
  badge.className = "batch-status-badge";
  badge.textContent = redemption.status === "paid"
    ? "Paid"
    : redemption.status === "pending_batch" || redemption.status === "pending"
      ? "Pending batch"
      : String(redemption.status || "Unknown");
  heading.append(title, badge);

  const recipient = document.createElement("div");
  recipient.className = "batch-recipient";
  const phone = document.createElement("strong");
  phone.textContent = formatRecipientPhone(String(redemption.phone || ""));
  phone.setAttribute("aria-label", `Recipient phone ${phone.textContent}`);
  const copyButton = document.createElement("button");
  copyButton.type = "button";
  copyButton.className = "btn-outline-sm";
  copyButton.textContent = "Copy phone";
  copyButton.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(String(redemption.phone || ""));
      copyButton.textContent = "Copied";
      window.setTimeout(() => { copyButton.textContent = "Copy phone"; }, 1600);
    } catch (err) {
      console.error("[clipboard:redemption phone]", err);
      copyButton.textContent = "Copy failed";
    }
  });
  recipient.append(phone, copyButton);

  const footer = document.createElement("div");
  footer.className = "batch-card-footer";
  const stars = document.createElement("span");
  stars.className = "batch-stars";
  stars.setAttribute("aria-hidden", "true");
  stars.textContent = "✦ ★ ✦";
  footer.appendChild(stars);

  if (owner) {
    const paidLabel = document.createElement("label");
    paidLabel.className = "mark-paid-toggle";
    const paidCheckbox = document.createElement("input");
    paidCheckbox.type = "checkbox";
    paidCheckbox.checked = redemption.status === "paid";
    paidCheckbox.disabled = paidCheckbox.checked || redemption.status !== "pending_batch";
    paidCheckbox.addEventListener("change", async () => {
      paidCheckbox.disabled = true;
      try {
        await onPaid();
      } catch (err) {
        paidCheckbox.checked = false;
        paidCheckbox.disabled = false;
        card.querySelector(".batch-action-error").textContent =
          `Could not mark paid: ${err.message}`;
      }
    });
    const labelText = document.createElement("span");
    labelText.textContent = "Mark Paid";
    paidLabel.append(paidCheckbox, labelText);
    footer.appendChild(paidLabel);

    const actionError = document.createElement("span");
    actionError.className = "batch-action-error error-text";
    footer.appendChild(actionError);
  }

  card.append(heading, recipient, footer);
  return card;
}

function renderUserRedemptions(redemptionsSnap) {
  const list = document.getElementById("my-redemptions-list");
  const redemptions = redemptionsSnap.docs.map((redemptionDoc) => redemptionDoc.data());
  if (redemptions.length === 0) {
    list.innerHTML = `<p class="muted">Your batched redemptions will appear here.</p>`;
    return;
  }
  list.replaceChildren(...redemptions.map((redemption) => createBatchCard(redemption)));
}

async function renderSurveyStats(surveyId, questions, container) {
  container.replaceChildren();
  const loading = document.createElement("p");
  loading.className = "muted";
  loading.textContent = "Loading survey statistics...";
  container.appendChild(loading);

  try {
    const responses = await getDocs(query(
      collection(db, "survey_completions"),
      where("offerId", "==", surveyId)
    ));
    const breakdowns = questions.map(() => new Map());
    responses.forEach((responseDoc) => {
      const answers = responseDoc.data().answers;
      questions.forEach((_, index) => {
        const answer = Array.isArray(answers) ? String(answers[index] || "").trim() : "";
        if (answer) {
          const counts = breakdowns[index];
          counts.set(answer, (counts.get(answer) || 0) + 1);
        }
      });
    });

    const stats = document.createElement("div");
    stats.className = "survey-stats";
    const total = document.createElement("strong");
    total.textContent = `Total responses: ${responses.size}`;
    stats.appendChild(total);
    questions.forEach((question, index) => {
      const block = document.createElement("section");
      block.className = "survey-stat-question";
      const title = document.createElement("strong");
      title.textContent = `${index + 1}. ${question}`;
      block.appendChild(title);
      const counts = breakdowns[index];
      if (counts.size === 0) {
        const empty = document.createElement("p");
        empty.className = "muted";
        empty.textContent = "No answers yet.";
        block.appendChild(empty);
      } else {
        counts.forEach((count, answer) => {
          const answerRow = document.createElement("div");
          answerRow.className = "survey-answer-count";
          const answerText = document.createElement("span");
          answerText.textContent = answer;
          const answerCount = document.createElement("strong");
          answerCount.textContent = String(count);
          answerRow.append(answerText, answerCount);
          block.appendChild(answerRow);
        });
      }
      stats.appendChild(block);
    });

    const exportButton = document.createElement("button");
    exportButton.type = "button";
    exportButton.className = "btn-outline-sm";
    exportButton.textContent = "Export CSV";
    exportButton.addEventListener("click", () => {
      const escapeCsv = (value) => {
        const text = String(value);
        const safeText = /^[=+\-@]/.test(text) ? `'${text}` : text;
        return `"${safeText.replace(/"/g, '""')}"`;
      };
      const rows = [
        ["Total responses", responses.size, ""],
        ["Question", "Answer", "Count"]
      ];
      questions.forEach((question, index) => {
        breakdowns[index].forEach((count, answer) => {
          rows.push([question, answer, count]);
        });
      });
      const csv = rows.map((row) => row.map(escapeCsv).join(",")).join("\r\n");
      const url = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
      const link = document.createElement("a");
      link.href = url;
      link.download = `survey-${surveyId}-stats.csv`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    });
    stats.appendChild(exportButton);
    container.replaceChildren(stats);
  } catch (err) {
    console.error("[survey-stats]", err);
    const error = document.createElement("p");
    error.className = "error-text";
    error.textContent = `Could not load survey statistics: ${err.message}`;
    container.replaceChildren(error);
  }
}

// Copy Referral Link
document.getElementById("copy-ref-btn").addEventListener("click", () => {
  const inp = document.getElementById("ref-link-input");
  inp.select();
  navigator.clipboard.writeText(inp.value);
  document.getElementById("copy-ref-btn").textContent = "Copied!";
  setTimeout(() => {
    document.getElementById("copy-ref-btn").textContent = "Copy Link";
  }, 1800);
});

// Redeem Data Bundle
document.querySelectorAll(".redeem-btn, #redeem-1500-btn").forEach((btn) => {
  btn.addEventListener("click", async () => {
    const mbCost = Number(btn.dataset.mb);
    const phone = document.getElementById("redeem-phone").value.trim();
    const msgEl = document.getElementById("redeem-msg");

    if (!/^0\d{9}$/.test(phone)) {
      msgEl.textContent = "Enter a valid 10-digit phone number (e.g. 0712345678).";
      return;
    }
    if ((currentProfile?.mbBalance || 0) < mbCost) {
      msgEl.textContent = `Insufficient balance. You need ${mbCost} MB.`;
      return;
    }

    btn.disabled = true;
    try {
      await requestRedemption({
        bundleMb: mbCost,
        phone,
      });
      msgEl.textContent = `${mbCost} MB added to the batched, sponsor-funded queue for ${phone}.`;
    } catch (err) {
      msgEl.textContent = `Error: ${err.message}`;
    } finally {
      btn.disabled = false;
    }
  });
});

// Manual M-Pesa Code Fallback for Day-1 Premium
document.getElementById("stk-push-btn").addEventListener("click", async (event) => {
  const button = event.currentTarget;
  const phone = document.getElementById("stk-phone").value.trim();
  const msgEl = document.getElementById("premium-msg");
  if (!currentUser) {
    msgEl.textContent = "Sign in before requesting an M-Pesa payment.";
    return;
  }
  if (!/^(\+?254|0)[17]\d{8}$/.test(phone.replace(/[\s()-]/g, ""))) {
    msgEl.textContent = "Enter a valid Kenyan M-Pesa phone number.";
    return;
  }

  button.disabled = true;
  msgEl.textContent = "Requesting your M-Pesa prompt…";
  try {
    const idToken = await currentUser.getIdToken();
    const response = await fetch(`${MPESA_API_URL}/mpesa/stk-push`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${idToken}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ phone, amountKsh: 200 })
    });
    let result;
    try {
      result = await response.json();
    } catch {
      throw new Error(`Payment service returned an invalid response (${response.status}).`);
    }
    if (!result || typeof result !== "object") {
      throw new Error("The payment service returned an invalid response.");
    }
    if (!response.ok) {
      throw new Error(result.error || "M-Pesa could not start the payment.");
    }
    if (typeof result.checkoutRequestId !== "string" || result.status !== "pending") {
      throw new Error("The payment service returned an invalid response.");
    }
    const checkoutRequestId = result.checkoutRequestId;
    msgEl.textContent = "Payment pending — check your phone and enter your M-Pesa PIN.";
    if (paymentStatusUnsubscribe) paymentStatusUnsubscribe();
    paymentStatusUnsubscribe = onSnapshot(
      doc(db, "mpesaPayments", checkoutRequestId),
      (paymentSnap) => {
        if (!paymentSnap.exists()) {
          msgEl.textContent = "Payment status is unavailable. Contact support if you completed payment.";
          button.disabled = false;
          return;
        }
        const payment = paymentSnap.data();
        if (payment.status === "success") {
          msgEl.textContent = "Payment confirmed. Premium is now active.";
        } else if (payment.status === "failed") {
          msgEl.textContent = "Payment was not completed. You can try again.";
          button.disabled = false;
        } else {
          msgEl.textContent = "Payment pending — check your phone and enter your M-Pesa PIN.";
        }
      },
      (error) => {
        console.error("[mpesa-payment-status]", error);
        msgEl.textContent = `Could not track payment status: ${error.message}`;
        button.disabled = false;
      }
    );
    activeListenerUnsubscribers.push(paymentStatusUnsubscribe);
  } catch (error) {
    msgEl.textContent = `Could not start payment: ${error.message}`;
    button.disabled = false;
  }
});

document.getElementById("submit-mpesa-btn").addEventListener("click", async () => {
  const code = document.getElementById("mpesa-code-input").value.trim().toUpperCase();
  const msgEl = document.getElementById("premium-msg");

  if (code.length < 8) {
    msgEl.textContent = "Enter a valid M-Pesa transaction code (e.g. SL84K92P1M).";
    return;
  }

  try {
    await addDoc(collection(db, "premiumRequests"), {
      uid: currentUser.uid,
      email: currentUser.email,
      mpesaCode: code,
      amountKsh: 200,
      method: "manual_code",
      status: "unverified_manual",
      createdAt: serverTimestamp()
    });
    document.getElementById("mpesa-code-input").value = "";
    msgEl.textContent = `Code ${code} submitted as unverified. Premium is not activated by client-side approval.`;
  } catch (err) {
    msgEl.textContent = `Error: ${err.message}`;
  }
});

// Direct Sponsor Surveys - Offerwall
async function loadCompletedOfferIds() {
  completedOfferIds = new Set();
  if (!currentUser) return;

  const snap = await getDocs(query(
    collection(db, "survey_completions"),
    where("uid", "==", currentUser.uid)
  ));
  snap.forEach((completionDoc) => {
    const offerId = completionDoc.data().offerId;
    if (offerId) completedOfferIds.add(offerId);
  });
}

async function loadDirectSurveys() {
  const list = document.getElementById("direct-surveys-list");
  if (!list || !currentUser) return;

  try {
    await loadCompletedOfferIds();
    const snap = await getDocs(query(
      collection(db, "offers"),
      where("status", "==", "active")
    ));
    const activeSurveys = [];
    snap.forEach((offerDoc) => {
      const offer = offerDoc.data();
      const questions = Array.isArray(offer.questions)
        ? offer.questions.map((question) => String(question).trim()).filter(Boolean)
        : [];
      if (offer.status === "active" && offer.kind === "direct_sponsor" && questions.length > 0) {
        activeSurveys.push({ id: offerDoc.id, ...offer });
      }
    });

    if (activeSurveys.length === 0) {
      list.innerHTML = `<p class="muted">No direct sponsor surveys available.</p>`;
      return;
    }

    list.innerHTML = "";
    activeSurveys.forEach((survey) => {
      const card = document.createElement("div");
      const completed = completedOfferIds.has(survey.id);
      card.className = `queue-item direct-survey-block${completed ? " completed" : ""}`;

      const details = document.createElement("div");
      details.style.width = "100%";
      const title = document.createElement("strong");
      title.textContent = survey.title || "Sponsor Survey";
      details.appendChild(title);

      const meta = document.createElement("div");
      meta.className = "muted";
      meta.style.margin = "4px 0";
      meta.style.fontSize = "0.78rem";
      meta.textContent =
        `${survey.sponsor ? `Sponsor: ${survey.sponsor} · ` : ""}${survey.rewardMb || 0} MB`;
      details.appendChild(meta);

      if (survey.description) {
        const description = document.createElement("p");
        description.className = "muted";
        description.textContent = survey.description;
        details.appendChild(description);
      }

      if (completed) {
        const badge = document.createElement("span");
        badge.className = "survey-complete-badge";
        badge.textContent = "✓ Completed";
        details.appendChild(badge);
        const lockedButton = document.createElement("button");
        lockedButton.type = "button";
        lockedButton.className = "btn-lime survey-complete-button";
        lockedButton.textContent = "Completed — Locked";
        lockedButton.disabled = true;
        details.appendChild(lockedButton);
        card.appendChild(details);
        list.appendChild(card);
        return;
      }

      const form = document.createElement("form");
      form.className = "direct-survey-answers";
      const questions = survey.questions
        .map((question) => String(question).trim())
        .filter(Boolean);
      questions.forEach((question, index) => {
        const questionRow = document.createElement("label");
        questionRow.className = "survey-question-row";

        const input = document.createElement("input");
        input.type = "text";
        input.required = true;
        input.id = `direct-survey-${survey.id}-answer-${index}`;
        input.placeholder = "Your answer";
        input.dataset.answerIndex = String(index);

        const heading = document.createElement("span");
        heading.className = "survey-question-label";
        heading.textContent = question;

        questionRow.htmlFor = input.id;
        questionRow.append(heading, input);
        form.appendChild(questionRow);
      });

      const submitButton = document.createElement("button");
      submitButton.type = "submit";
      submitButton.className = "btn-lime";
      submitButton.textContent = "Submit Answers";
      form.appendChild(submitButton);

      const message = document.createElement("p");
      message.className = "status-msg";
      form.appendChild(message);

      form.addEventListener("submit", async (event) => {
        event.preventDefault();
        const answers = Array.from(form.querySelectorAll("[data-answer-index]"))
          .map((input) => input.value.trim());
        submitButton.disabled = true;
        try {
          await submitSurveyAnswers(survey.id, answers);
          message.textContent = "Survey submitted. Reward credited.";
          await loadDirectSurveys();
        } catch (err) {
          message.textContent = `Error: ${err.message}`;
          submitButton.disabled = false;
        }
      });

      details.appendChild(form);
      card.appendChild(details);
      list.appendChild(card);
    });
  } catch (err) {
    list.innerHTML = `<p class="error-text">Error loading surveys: ${err.message}</p>`;
  }
}

async function submitSurveyAnswers(offerId, answers) {
  if (!currentUser) throw new Error("Sign in to submit a survey.");
  if (!Array.isArray(answers) || answers.some((answer) => !answer)) {
    throw new Error("Answer every survey question.");
  }

  const offerSnap = await getDoc(doc(db, "offers", offerId));
  if (!offerSnap.exists()) throw new Error("Survey is no longer available.");

  const offer = offerSnap.data();
  if (offer.status !== "active" || offer.kind !== "direct_sponsor") {
    throw new Error("Survey is no longer active.");
  }

  const existing = await getDocs(query(
    collection(db, "survey_completions"),
    where("uid", "==", currentUser.uid),
    where("offerId", "==", offerId)
  ));
  if (!existing.empty) throw new Error("You already submitted this survey.");

  await submitSurveyResponse({ offerId, answers });
  completedOfferIds.add(offerId);
}

// Direct Sponsor Surveys - Admin/Owner Queue
async function createDirectSponsorSurvey(survey) {
  if (!currentUser || !(await isOwnerUser(currentUser))) {
    throw new Error("Only the owner can create direct sponsor surveys.");
  }

  const title = String(survey.title || "").trim();
  const sponsor = String(survey.sponsor || "").trim();
  const description = String(survey.description || "").trim();
  const questions = (survey.questions || [])
    .map((question) => String(question).trim())
    .filter(Boolean);
  const rewardMb = Number(survey.rewardMb);

  if (!title || !sponsor || questions.length === 0 ||
      !Number.isFinite(rewardMb) || rewardMb <= 0) {
    throw new Error("Enter a title, sponsor, reward, and at least one question.");
  }

  await addDoc(collection(db, "offers"), {
    kind: "direct_sponsor",
    title,
    sponsor,
    description,
    rewardMb,
    questions,
    status: "active",
    createdBy: currentUser.uid,
    createdAt: serverTimestamp()
  });
}

window.loadDirectSurveys = loadDirectSurveys;
window.submitSurveyAnswers = submitSurveyAnswers;
window.createDirectSponsorSurvey = createDirectSponsorSurvey;

function addSurveyQuestionSlot(question = "") {
  const blocks = document.getElementById("direct-survey-blocks");
  if (!blocks || blocks.children.length >= 10) return;

  const slot = document.createElement("div");
  slot.className = "survey-question-slot";

  const number = document.createElement("span");
  number.className = "survey-slot-number";

  const input = document.createElement("input");
  input.type = "text";
  input.className = "direct-survey-question-input";
  input.placeholder = "Enter survey question";
  input.value = question;

  const remove = document.createElement("button");
  remove.type = "button";
  remove.className = "survey-remove-block";
  remove.textContent = "×";
  remove.setAttribute("aria-label", "Remove question block");
  remove.addEventListener("click", () => {
    slot.remove();
    renumberSurveyQuestionSlots();
  });

  slot.append(number, input, remove);
  blocks.appendChild(slot);
  renumberSurveyQuestionSlots();
}

function renumberSurveyQuestionSlots() {
  const slots = document.querySelectorAll("#direct-survey-blocks .survey-question-slot");
  slots.forEach((slot, index) => {
    slot.querySelector(".survey-slot-number").textContent = String(index + 1).padStart(2, "0");
  });
}

function resetSurveyBuilder() {
  const blocks = document.getElementById("direct-survey-blocks");
  blocks.innerHTML = "";
  addSurveyQuestionSlot();
  addSurveyQuestionSlot();
  addSurveyQuestionSlot();
}

document.getElementById("add-survey-block-btn").addEventListener("click", () => {
  addSurveyQuestionSlot();
});
resetSurveyBuilder();

document.getElementById("create-direct-survey-btn").addEventListener("click", async () => {
  const msg = document.getElementById("direct-survey-admin-msg");
  const title = document.getElementById("direct-survey-title").value;
  const sponsor = document.getElementById("direct-survey-sponsor").value;
  const description = document.getElementById("direct-survey-description").value;
  const rewardMb = document.getElementById("direct-survey-reward").value;
  const questions = Array.from(document.querySelectorAll(".direct-survey-question-input"))
    .map((input) => input.value.trim())
    .filter(Boolean);

  try {
    await createDirectSponsorSurvey({ title, sponsor, description, rewardMb, questions });
    msg.textContent = "Direct sponsor survey published.";
    document.getElementById("direct-survey-title").value = "";
    document.getElementById("direct-survey-sponsor").value = "";
    document.getElementById("direct-survey-description").value = "";
    document.getElementById("direct-survey-reward").value = "";
    resetSurveyBuilder();
    await loadDirectSurveys();
  } catch (err) {
    msg.textContent = `Error: ${err.message}`;
  }
});

// Admin Queue & Financials Hub
function initAdminDashboard() {
  const surveysQuery = query(
    collection(db, "offers"),
    where("kind", "==", "direct_sponsor")
  );
  attachSnapshotListener("offers (owner surveys)", surveysQuery, (snap) => {
    const list = document.getElementById("owner-surveys-list");
    if (!list) return;
    if (snap.empty) {
      list.innerHTML = `<p class="muted">No direct sponsor surveys published.</p>`;
      return;
    }

    list.innerHTML = "";
    snap.forEach((surveyDoc) => {
      const survey = surveyDoc.data();
      const row = document.createElement("div");
      row.className = "queue-item";

      const details = document.createElement("div");
      const title = document.createElement("strong");
      title.textContent = survey.title || "Direct Sponsor Survey";
      const summary = document.createElement("div");
      summary.className = "muted";
      summary.style.margin = "0";
      summary.style.fontSize = "0.78rem";
      summary.textContent =
        `${survey.sponsor || "Sponsor"} · ${Number(survey.rewardMb) || 0} MB · ${survey.status || "unknown"}`;
      details.append(title, summary);

      const questions = Array.isArray(survey.questions)
        ? survey.questions.map((question) => String(question).trim()).filter(Boolean)
        : [];
      const statsButton = document.createElement("button");
      statsButton.type = "button";
      statsButton.className = "btn-outline-sm";
      statsButton.textContent = "Stats & CSV";
      const statsView = document.createElement("div");
      statsView.className = "survey-stats-container";
      statsView.hidden = true;
      statsButton.addEventListener("click", async () => {
        statsView.hidden = !statsView.hidden;
        if (!statsView.hidden) {
          await renderSurveyStats(surveyDoc.id, questions, statsView);
        }
      });

      const archived = survey.status === "archived";
      const archiveButton = document.createElement("button");
      archiveButton.type = "button";
      archiveButton.className = archived ? "btn-outline-sm" : "btn-lime";
      archiveButton.textContent = archived ? "Archived" : "Archive";
      archiveButton.disabled = archived;
      if (!archived) {
        archiveButton.addEventListener("click", async () => {
          if (!window.confirm(`Archive "${survey.title || "this survey"}"?`)) return;
          archiveButton.disabled = true;
          archiveButton.textContent = "Archiving...";
          try {
            await updateDoc(doc(db, "offers", surveyDoc.id), {
              status: "archived",
              archivedAt: serverTimestamp()
            });
          } catch (err) {
            archiveButton.disabled = false;
            archiveButton.textContent = "Archive";
            window.alert(`Could not archive survey: ${err.message}`);
          }
        });
      }

      const actions = document.createElement("div");
      actions.className = "survey-owner-actions";
      actions.append(statsButton, archiveButton);
      details.appendChild(statsView);
      row.append(details, actions);
      list.appendChild(row);
    });
  }, (err) => {
    const list = document.getElementById("owner-surveys-list");
    if (list) list.innerHTML = `<p class="error-text">Error loading surveys: ${err.message}</p>`;
  });

  attachSnapshotListener("redemptions (owner queue)", collection(db, "redemptions"), (snap) => {
    const list = document.getElementById("admin-bundles-list");
    if (snap.empty) {
      list.innerHTML = `<p class="muted">No pending bundle redemptions.</p>`;
      return;
    }
    list.innerHTML = "";
    const items = snap.docs.filter((redemptionDoc) => {
      return ["pending_batch", "paid", "pending"].includes(redemptionDoc.data().status);
    });
    if (items.length === 0) {
      list.innerHTML = `<p class="muted">No pending bundle redemptions.</p>`;
      return;
    }
    items.forEach((redemptionDoc) => {
      const item = redemptionDoc.data();
      list.appendChild(createBatchCard(item, {
        owner: true,
        onPaid: () => updateDoc(doc(db, "redemptions", redemptionDoc.id), {
          status: "paid",
          paidAt: serverTimestamp(),
          paidBy: currentUser.uid
        })
      }));
    });
  }, (err) => {
    const list = document.getElementById("admin-bundles-list");
    list.innerHTML = `<p class="error-text">Error loading redemptions: ${err.message}</p>`;
  });

  const qManualPrem = query(
    collection(db, "premiumRequests"),
    where("status", "==", "unverified_manual")
  );
  attachSnapshotListener("premiumRequests (manual verification queue)", qManualPrem, (snap) => {
    const list = document.getElementById("admin-premium-list");
    if (snap.empty) {
      list.innerHTML = `<p class="muted">No unverified manual M-Pesa codes submitted.</p>`;
      return;
    }
    list.innerHTML = "";
    snap.forEach((d) => {
      const item = d.data();
      const row = document.createElement("div");
      row.className = "queue-item";
      const details = document.createElement("div");
      const payment = document.createElement("strong");
      payment.textContent = `KSh ${item.amountKsh || 200} · Ref: ${item.mpesaCode || item.phone || ""}`;
      const email = document.createElement("div");
      email.className = "muted";
      email.style.margin = "0";
      email.style.fontSize = "0.78rem";
      email.textContent = item.email || "";
      const status = document.createElement("span");
      status.className = "badge-orange";
      status.textContent = "unverified_manual — no client-side Premium grant";
      details.append(payment, email, status);
      row.appendChild(details);
      list.appendChild(row);
    });
  }, (err) => {
    const list = document.getElementById("admin-premium-list");
    list.innerHTML = `<p class="error-text">Error loading M-Pesa codes: ${err.message}</p>`;
  });

  if (adminUiInitialized) return;
  adminUiInitialized = true;

  const modal = document.getElementById("financials-modal");
  document.getElementById("open-financials-btn").addEventListener("click", () => {
    modal.style.display = "flex";
    refreshFinancials();
  });

  document.getElementById("close-financials-btn").addEventListener("click", () => {
    modal.style.display = "none";
  });

  document.querySelectorAll(".modal-tab-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll(".modal-tab-btn").forEach((tab) => tab.classList.remove("active"));
      document.querySelectorAll(".mtab-content").forEach((tab) => tab.style.display = "none");
      btn.classList.add("active");
      document.getElementById(`mtab-${btn.dataset.mtab}`).style.display = "block";
      if (btn.dataset.mtab === "pitch") refreshPitch();
      if (btn.dataset.mtab === "ledger") refreshFinancials();
    });
  });

  document.getElementById("add-ledger-btn").addEventListener("click", async () => {
    const type = document.getElementById("ledger-type").value;
    const amount = Number(document.getElementById("ledger-amount").value);
    const note = document.getElementById("ledger-note").value.trim();
    const msgEl = document.getElementById("ledger-msg");

    if (!Number.isFinite(amount) || amount <= 0) {
      msgEl.textContent = "Enter a valid amount.";
      return;
    }

    try {
      await addDoc(collection(db, "financialLedger"), {
        type,
        amountKsh: amount,
        note,
        createdAt: serverTimestamp()
      });
      document.getElementById("ledger-amount").value = "";
      document.getElementById("ledger-note").value = "";
      msgEl.textContent = "Ledger entry recorded.";
      await refreshFinancials();
    } catch (err) {
      msgEl.textContent = `Error: ${err.message}`;
    }
  });

  async function refreshFinancials() {
    try {
      const [ledgerSnap, redemptionsSnap] = await Promise.all([
        getDocs(query(collection(db, "financialLedger"), orderBy("createdAt", "desc"), limit(50))),
        getDocs(collection(db, "redemptions"))
      ]);

      let floatAvailable = 0;
      let moneyIn = 0;
      let moneyOut = 0;
      const entries = [];

      ledgerSnap.forEach((entryDoc) => {
        const entry = entryDoc.data();
        const amount = Number(entry.amountKsh) || 0;
        entries.push(entry);

        if (entry.type === "float_topup" || entry.type === "cpx_payout" || entry.type === "premium_in") {
          floatAvailable += amount;
          moneyIn += amount;
        } else if (entry.type === "expense") {
          floatAvailable -= amount;
          moneyOut += amount;
        }
      });

      let pendingMb = 0;
      redemptionsSnap.forEach((redemptionDoc) => {
        const redemption = redemptionDoc.data();
        if (redemption.status === "pending_batch" || redemption.status === "pending") {
          pendingMb += Number(redemption.bundleMb || redemption.mb) || 0;
        }
      });

      document.getElementById("fin-float-avail").textContent = `KSh ${floatAvailable}`;
      document.getElementById("fin-money-in").textContent = `KSh ${moneyIn}`;
      document.getElementById("fin-money-out").textContent = `KSh ${moneyOut}`;
      document.getElementById("fin-net-profit").textContent = `KSh ${moneyIn - moneyOut}`;
      document.getElementById("fin-pending-liability").textContent =
        `Pending liability: ${pendingMb} MB`;

      const history = document.getElementById("ledger-history-list");
      if (entries.length === 0) {
        history.innerHTML = `<p class="muted">No ledger entries yet.</p>`;
        return;
      }

      history.innerHTML = entries.map((entry) => `
        <div class="queue-item">
          <div>
            <strong>${entry.type === "expense" ? "-" : "+"} KSh ${entry.amountKsh || 0}</strong>
            <div class="muted" style="margin:0;font-size:0.78rem;">${entry.note || entry.type}</div>
          </div>
        </div>
      `).join("");
    } catch (err) {
      document.getElementById("ledger-msg").textContent = `Error: ${err.message}`;
    }
  }

  async function refreshPitch() {
    try {
      const usersSnap = await getDocs(collection(db, "users"));
      const now = Date.now();
      const weekAgo = now - 7 * 86400000;
      const dayAgo = now - 86400000;

      let premiumUsers = 0;
      let wau = 0;
      let dau = 0;
      let totalMb = 0;
      const activeUsers = [];

      usersSnap.forEach((userDoc) => {
        const profile = userDoc.data();
        if (profile.tier === "premium") premiumUsers += 1;
        totalMb += Number(profile.totalMbEarned) || 0;

        const lastActive = profile.lastActiveAt?.toMillis?.();
        if (lastActive && lastActive >= weekAgo) wau += 1;
        if (lastActive && lastActive >= dayAgo) dau += 1;

        activeUsers.push({
          id: userDoc.id,
          email: profile.email || "",
          mbBalance: Number(profile.mbBalance) || 0,
          streakDays: Number(profile.streakDays) || 1,
          lastActive
        });
      });

      document.getElementById("pitch-total-users").textContent = usersSnap.size;
      document.getElementById("pitch-wau").textContent = wau;
      document.getElementById("pitch-dau").textContent = `Active today (24h): ${dau}`;
      document.getElementById("pitch-premium-users").textContent = premiumUsers;
      document.getElementById("pitch-total-mb").textContent = `${totalMb} MB`;

      activeUsers.sort((a, b) => (b.lastActive || 0) - (a.lastActive || 0));
      const list = document.getElementById("active-users-list");
      if (activeUsers.length === 0) {
        list.innerHTML = `<p class="muted">No registered users yet.</p>`;
        return;
      }

      list.innerHTML = activeUsers.slice(0, 50).map((profile) => `
        <div class="queue-item">
          <div>
            <strong>${profile.email}</strong>
            <div class="muted" style="margin:0;font-size:0.78rem;">
              ${profile.mbBalance} MB · ${profile.streakDays} day streak
            </div>
          </div>
        </div>
      `).join("");
    } catch (err) {
      document.getElementById("active-users-list").innerHTML =
        `<p class="error-text">Error: ${err.message}</p>`;
    }
  }
}