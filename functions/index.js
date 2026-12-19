/**
 * Média+ — códigos de 6 dígitos por e-mail (cadastro e redefinição de senha).
 * Deploy: dentro da pasta functions, rode `firebase deploy --only functions`.
 */
const { onCall, HttpsError } = require("firebase-functions/v2/https");
const { defineSecret } = require("firebase-functions/params");
const admin = require("firebase-admin");
const crypto = require("crypto");
const nodemailer = require("nodemailer");

admin.initializeApp();
const db = admin.firestore();

const SMTP_PASS = defineSecret("SMTP_PASS");
const opts = { region: "us-central1", secrets: [SMTP_PASS] };

const CODE_TTL_MS = 10 * 60 * 1000; // código vale 10 min
const RESEND_WAIT_MS = 60 * 1000;   // 1 min entre envios
const MAX_ATTEMPTS = 5;             // tentativas erradas antes de invalidar

function transporter() {
  return nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port: Number(process.env.SMTP_PORT || 465),
    secure: Number(process.env.SMTP_PORT || 465) === 465,
    auth: { user: process.env.SMTP_USER, pass: SMTP_PASS.value() },
  });
}

function normEmail(value) {
  const e = String(value || "").trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)) {
    throw new HttpsError("invalid-argument", "E-mail inválido.");
  }
  return e;
}

function newCode() {
  return String(crypto.randomInt(0, 1000000)).padStart(6, "0");
}

function hash(value, salt) {
  return crypto.createHash("sha256").update(salt + ":" + value).digest("hex");
}

function same(a, b) {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

function mailHtml(title, code) {
  return `<div style="font-family:Arial,sans-serif;max-width:420px;margin:auto;padding:24px">
    <h2 style="margin:0 0 12px">${title}</h2>
    <p>Use o código abaixo no Média+. Ele vale por 10 minutos.</p>
    <p style="font-size:32px;font-weight:700;letter-spacing:8px;margin:20px 0">${code}</p>
    <p style="color:#888;font-size:12px">Se você não pediu este código, ignore este e-mail.</p>
  </div>`;
}

/** Gera, guarda (com hash) e envia um código. */
async function issueCode(kind, email, title) {
  const ref = db.collection("email_codes").doc(kind + ":" + email);
  const snap = await ref.get();
  const now = Date.now();
  if (snap.exists && now - snap.data().sentAt < RESEND_WAIT_MS) {
    throw new HttpsError("resource-exhausted", "Aguarde um pouco antes de pedir outro código.");
  }
  const code = newCode();
  const salt = crypto.randomBytes(8).toString("hex");
  await ref.set({
    stage: "code",
    codeHash: hash(code, salt),
    salt,
    attempts: 0,
    sentAt: now,
    expiresAt: now + CODE_TTL_MS,
  });
  await transporter().sendMail({
    from: process.env.MAIL_FROM || "Média+ <no-reply@seudominio.com>",
    to: email,
    subject: `${title} — código Média+`,
    html: mailHtml(title, code),
  });
  return ref;
}

/** Confere o código. Erra com mensagem clara e conta tentativas. */
async function checkCode(ref, code) {
  const snap = await ref.get();
  const d = snap.data();
  if (!snap.exists || d.stage !== "code") {
    throw new HttpsError("deadline-exceeded", "Código expirado ou inexistente. Peça um novo código.");
  }
  if (Date.now() > d.expiresAt) {
    await ref.delete();
    throw new HttpsError("deadline-exceeded", "Código expirado. Peça um novo código.");
  }
  if (d.attempts >= MAX_ATTEMPTS) {
    await ref.delete();
    throw new HttpsError("resource-exhausted", "Muitas tentativas erradas. Peça um novo código.");
  }
  if (!same(hash(code, d.salt), d.codeHash)) {
    await ref.update({ attempts: admin.firestore.FieldValue.increment(1) });
    throw new HttpsError("permission-denied", "Código incorreto. Confira o e-mail e tente de novo.");
  }
  return d;
}

/* ---------- CADASTRO ---------- */

// 1) Recebe o e-mail e envia o código. Conta ainda NÃO é criada.
exports.sendSignupCode = onCall(opts, async (req) => {
  const email = normEmail(req.data && req.data.email);
  let exists = true;
  try { await admin.auth().getUserByEmail(email); } catch (e) { exists = false; }
  if (exists) throw new HttpsError("already-exists", "Já existe uma conta com este e-mail.");
  await issueCode("signup", email, "Confirme seu e-mail");
  return { ok: true };
});

// 2) Confere o código e só então cria a conta.
exports.confirmSignupCode = onCall(opts, async (req) => {
  const email = normEmail(req.data && req.data.email);
  const code = String((req.data && req.data.code) || "");
  const password = String((req.data && req.data.password) || "");
  if (password.length < 6) {
    throw new HttpsError("invalid-argument", "A senha precisa ter pelo menos 6 caracteres.");
  }
  const ref = db.collection("email_codes").doc("signup:" + email);
  await checkCode(ref, code);
  try {
    await admin.auth().createUser({ email, password, emailVerified: true });
  } catch (e) {
    if (e.code === "auth/email-already-exists") {
      throw new HttpsError("already-exists", "Já existe uma conta com este e-mail.");
    }
    throw e;
  }
  await ref.delete();
  return { ok: true };
});

/* ---------- REDEFINIÇÃO DE SENHA ---------- */

// 1) Envia código se o e-mail existir. Sempre responde "ok" (não revela quem tem conta).
exports.sendResetCode = onCall(opts, async (req) => {
  const email = normEmail(req.data && req.data.email);
  let exists = true;
  try { await admin.auth().getUserByEmail(email); } catch (e) { exists = false; }
  if (exists) await issueCode("reset", email, "Redefinir senha");
  return { ok: true };
});

// 2) Confere o código e devolve um token de uso único para trocar a senha.
exports.verifyResetCode = onCall(opts, async (req) => {
  const email = normEmail(req.data && req.data.email);
  const code = String((req.data && req.data.code) || "");
  const ref = db.collection("email_codes").doc("reset:" + email);
  const d = await checkCode(ref, code);
  const token = crypto.randomBytes(32).toString("hex");
  await ref.update({
    stage: "verified",
    tokenHash: hash(token, d.salt),
    codeHash: admin.firestore.FieldValue.delete(),
    expiresAt: Date.now() + CODE_TTL_MS,
  });
  return { resetToken: token };
});

// 3) Troca a senha usando o token da etapa anterior.
exports.resetPassword = onCall(opts, async (req) => {
  const email = normEmail(req.data && req.data.email);
  const token = String((req.data && req.data.resetToken) || "");
  const password = String((req.data && req.data.password) || "");
  if (password.length < 6) {
    throw new HttpsError("invalid-argument", "A senha precisa ter pelo menos 6 caracteres.");
  }
  const ref = db.collection("email_codes").doc("reset:" + email);
  const snap = await ref.get();
  const d = snap.data();
  if (!snap.exists || d.stage !== "verified" || Date.now() > d.expiresAt || !same(hash(token, d.salt), d.tokenHash)) {
    throw new HttpsError("deadline-exceeded", "Sessão de redefinição expirou. Peça um novo código.");
  }
  const user = await admin.auth().getUserByEmail(email);
  await admin.auth().updateUser(user.uid, { password });
  await admin.auth().revokeRefreshTokens(user.uid);
  await ref.delete();
  return { ok: true };
});
