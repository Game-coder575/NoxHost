import express from "express";
import cors from "cors";
import vm from "node:vm";
import admin from "firebase-admin";
import { Telegraf } from "telegraf";

const app = express();
const PORT = process.env.PORT || 3000;

// Разрешённые источники для клиента (при необходимости добавь свой домен)
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || "*")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

app.use(
  cors({
    origin(origin, cb) {
      if (!origin || ALLOWED_ORIGINS.includes("*") || ALLOWED_ORIGINS.includes(origin)) {
        return cb(null, true);
      }
      return cb(new Error("CORS blocked"));
    },
  })
);
app.use(express.json({ limit: "512kb" }));

// --- Firebase Admin (ключи строго через ENV на Render, не в репо) ---
let db = null;
let rtdb = null;

if (process.env.FIREBASE_SERVICE_ACCOUNT_JSON && process.env.FIREBASE_DATABASE_URL) {
  const serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_JSON);
  if (!admin.apps.length) {
    admin.initializeApp({
      credential: admin.credential.cert(serviceAccount),
      databaseURL: process.env.FIREBASE_DATABASE_URL,
    });
  }
  db = admin.firestore();
  rtdb = admin.database();
} else {
  console.warn("[warn] FIREBASE_SERVICE_ACCOUNT_JSON или FIREBASE_DATABASE_URL не заданы — БД-операции пропустятся");
}

// --- Хранилище запущенных ботов в памяти ---
const runningBots = new Map(); // botId -> { bot, stop }

async function pushLog(botId, message) {
  if (!rtdb) return;
  const ref = rtdb.ref(`bot_logs/${botId}`);
  const snap = await ref.get();
  const prev = snap.exists() && Array.isArray(snap.val()) ? snap.val() : Object.values(snap.val() || {});
  const next = [...prev.slice(-99), { ts: Date.now(), msg: String(message) }];
  await ref.set(next);
}

async function setBotStatus(botId, status, extra = {}) {
  if (!rtdb) return;
  await rtdb.ref(`bot_status/${botId}`).set({
    status,
    updatedAt: Date.now(),
    ...extra,
  });
}

async function stopBotProcess(botId) {
  const entry = runningBots.get(botId);
  if (entry) {
    try {
      await entry.stop();
    } catch (_) {}
    runningBots.delete(botId);
  }
  await setBotStatus(botId, "stopped");
}

async function verifyTelegramToken(token) {
  const res = await fetch(`https://api.telegram.org/bot${encodeURIComponent(token)}/getMe`);
  const data = await res.json();
  if (!res.ok || !data.ok) {
    throw new Error(data.description || "Невалидный токен Telegram-бота");
  }
  return data.result;
}

async function startBotProcess(botId, token, code) {
  await stopBotProcess(botId);

  const bot = new Telegraf(token);
  const sandbox = {
    bot,
    Telegraf,
    console: {
      log: (...a) => pushLog(botId, a.join(" ")).catch(() => {}),
      error: (...a) => pushLog(botId, "ERR: " + a.join(" ")).catch(() => {}),
    },
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    fetch,
  };

  vm.runInNewContext(code, sandbox, { timeout: 3000 });
  bot.launch().catch((err) => {
    pushLog(botId, `launch error: ${err.message}`).catch(() => {});
    setBotStatus(botId, "error", { error: err.message }).catch(() => {});
  });

  const stop = async () => {
    bot.stop("NoxHost stop");
  };

  runningBots.set(botId, { bot, stop });
  await setBotStatus(botId, "running");
  await pushLog(botId, "Bot started");
}

// --- Эндпоинты под клиент ---
app.get("/health", (_req, res) => {
  res.json({ ok: true, activeBots: runningBots.size });
});

app.post("/api/verify-token", async (req, res) => {
  try {
    const { token } = req.body || {};
    if (!token || typeof token !== "string") {
      return res.status(400).json({ ok: false, error: "Токен обязателен" });
    }
    const me = await verifyTelegramToken(token.trim());
    return res.json({ ok: true, bot: { id: me.id, username: me.username, first_name: me.first_name } });
  } catch (err) {
    return res.status(400).json({ ok: false, error: err.message });
  }
});

app.post("/api/deploy", async (req, res) => {
  try {
    const { botId, token, code, runtime = "js" } = req.body || {};
    if (!botId || !token || !code) {
      return res.status(400).json({ ok: false, error: "Нужны botId, token и code" });
    }
    if (runtime !== "js") {
      return res.status(400).json({ ok: false, error: "Поддерживается только runtime=js" });
    }

    await verifyTelegramToken(token.trim());
    await startBotProcess(botId, token.trim(), code);

    const now = Date.now();
    const dayMs = 24 * 60 * 60 * 1000;
    if (db) {
      await db.collection("bots").doc(botId).set(
        {
          updatedAt: now,
          expiresAt: now + dayMs,
          graceUntil: now + dayMs * 2,
        },
        { merge: true }
      );
    }

    return res.json({ ok: true, status: "running" });
  } catch (err) {
    if (req.body?.botId) {
      await setBotStatus(req.body.botId, "error", { error: err.message }).catch(() => {});
      await pushLog(req.body.botId, `deploy error: ${err.message}`).catch(() => {});
    }
    return res.status(400).json({ ok: false, error: err.message });
  }
});

app.post("/api/renew", async (req, res) => {
  try {
    const { botId } = req.body || {};
    if (!botId) return res.status(400).json({ ok: false, error: "botId обязателен" });

    const now = Date.now();
    const dayMs = 24 * 60 * 60 * 1000;
    const expiresAt = now + dayMs;
    const graceUntil = expiresAt + dayMs;

    if (db) {
      const ref = db.collection("bots").doc(botId);
      const snap = await ref.get();
      if (!snap.exists) return res.status(404).json({ ok: false, error: "Бот не найден" });

      const data = snap.data();
      const lastRenew = data.lastRenewAt || 0;
      if (now - lastRenew < dayMs) {
        return res.status(429).json({
          ok: false,
          error: "Продлевать можно только раз в 24 часа",
          nextRenewAt: lastRenew + dayMs,
        });
      }

      await ref.set({ lastRenewAt: now, expiresAt, graceUntil }, { merge: true });
    }

    if (rtdb) {
      await rtdb.ref(`bot_controls/${botId}`).set({ action: "renew", timestamp: now });
    }

    return res.json({ ok: true, expiresAt, graceUntil });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

app.post("/api/stop", async (req, res) => {
  try {
    const { botId } = req.body || {};
    if (!botId) return res.status(400).json({ ok: false, error: "botId обязателен" });

    await stopBotProcess(botId);
    if (rtdb) {
      await rtdb.ref(`bot_controls/${botId}`).set({ action: "stop", timestamp: Date.now() });
    }
    return res.json({ ok: true, status: "stopped" });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

// --- Фоновая проверка сроков и удаление просроченных ботов ---
async function runLifecycleCleanup() {
  if (!db) return;
  const now = Date.now();

  // 1. Помечаем истёкших (не продлили до expiresAt)
  const expiredSnap = await db.collection("bots").where("expiresAt", "<=", now).get();
  for (const doc of expiredSnap.docs) {
    const botId = doc.id;
    const data = doc.data();
    if (data.graceUntil && now > data.graceUntil) {
      // Прошло 24 часа после отключения — удаляем из БД и останавливаем
      await stopBotProcess(botId);
      await Promise.all([
        db.collection("bots").doc(botId).delete(),
        db.collection("bot_secrets").doc(botId).delete().catch(() => {}),
        rtdb ? rtdb.ref(`bot_controls/${botId}`).remove() : Promise.resolve(),
        rtdb ? rtdb.ref(`bot_status/${botId}`).remove() : Promise.resolve(),
        rtdb ? rtdb.ref(`bot_logs/${botId}`).remove() : Promise.resolve(),
      ]);
      console.log(`[cleanup] deleted expired bot ${botId}`);
    } else if (runningBots.has(botId)) {
      await stopBotProcess(botId);
      await setBotStatus(botId, "expired");
    }
  }
}

setInterval(() => {
  runLifecycleCleanup().catch((err) => console.error("[cleanup error]", err.message));
}, 15 * 60 * 1000);

app.listen(PORT, () => {
  console.log(`NoxHost server listening on :${PORT}`);
  runLifecycleCleanup().catch(() => {});
});
