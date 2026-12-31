const express = require("express");
const cors = require("cors");
const admin = require("firebase-admin");
const { spawn } = require("child_process");
const fs = require("fs");
const path = require("path");
const https = require("https");
const tls = require("tls");
const { Bot: AnywayBot } = require("./anyway");

// Сертификат Минцифры, без него запросы к API MAX не проходят
const MAX_CA = "/etc/secrets/russian_ca.pem";

const OWNER_EMAIL = "artemkim219@gmail.com";
admin.initializeApp({
  credential: admin.credential.cert(JSON.parse(fs.readFileSync("/etc/secrets/key.json", "utf8"))),
  databaseURL: "https://noxhost-7eef5-default-rtdb.europe-west1.firebasedatabase.app"
});
const db = admin.firestore(), rt = admin.database();
const DIR = path.join(__dirname, "bots");
fs.mkdirSync(DIR, { recursive: true });

const procs = new Map(), queue = new Map();
// Действия с одним ботом выполняются строго по очереди
const run = (id, fn) => {
  const p = (queue.get(id) || Promise.resolve()).then(fn).catch(e => console.error(id, e.message));
  queue.set(id, p);
  return p;
};
const exists = async id => (await rt.ref("bot_controls/" + id).get()).exists();
const status = async (id, state) => { if (await exists(id)) await rt.ref("bot_status/" + id).set({ state, ts: Date.now() }); };

async function allowed(uid) {
  const user = await admin.auth().getUser(uid);
  if (user.email === OWNER_EMAIL) return true;
  const d = (await db.doc("users/" + uid).get()).data();
  return d?.role === "owner" || d?.licenseStatus === "active";
}

async function kill(id) {
  const child = procs.get(id);
  if (!child) return;
  procs.delete(id);
  await new Promise(done => { child.once("close", done); child.kill("SIGKILL"); });
}

async function stop(id) {
  await rt.ref("bot_running/" + id).remove();
  await kill(id);
  await status(id, "остановлен");
}

async function start(id) {
  await kill(id);
  const bot = (await db.doc("bots/" + id).get()).data();
  const token = (await db.doc("bot_secrets/" + id).get()).data()?.token;
  if (!bot || !token) return;
  if (Date.now() > bot.expiresAt || !(await allowed(bot.ownerUid))) return stop(id);
  if (!bot.code) return status(id, "нет кода, нажмите Публикация");

  const isMax = bot.platform === "max";
  if (isMax && !fs.existsSync(MAX_CA)) return status(id, "нет сертификата russian_ca.pem на сервере");
  const file = path.join(DIR, id + ".cjs");
  fs.writeFileSync(file, bot.code);
  const logs = rt.ref("bot_logs/" + id);
  await logs.remove();
  const keys = [];
  let count = 0, since = Date.now();
  const log = text => {
    if (Date.now() - since > 10000) { since = Date.now(); count = 0; }
    for (const line of String(text).split("\n").filter(Boolean)) {
      if (++count > 30 || procs.get(id) !== child) return;
      const item = logs.push();
      item.set({ ts: Date.now(), message: line.split(token).join("***").slice(0, 500) });
      keys.push(item.key);
      if (keys.length > 100) logs.child(keys.shift()).remove();
    }
  };

  // Боту недоступны чужие файлы, ключ Firebase и запуск процессов
  const child = spawn(process.execPath, [
    "--permission",
    "--allow-fs-read=" + file,
    "--allow-fs-read=" + path.join(__dirname, "node_modules"),
    "--allow-fs-read=" + path.join(__dirname, "package.json"),
    "--allow-fs-read=" + path.join(__dirname, "anyway"),
    "--allow-fs-read=" + path.join(__dirname, "anyway", "package.json"),
    "--allow-fs-read=" + path.join(__dirname, "anyway.js"),
    "--max-old-space-size=64",
    file
  ], { cwd: __dirname, env: { BOT_TOKEN: token, NODE_PATH: __dirname, ...(isMax && { NODE_EXTRA_CA_CERTS: MAX_CA }) } });
  procs.set(id, child);
  child.stdout.on("data", log);
  child.stderr.on("data", log);
  child.on("close", code => {
    if (procs.get(id) !== child) return;
    procs.delete(id);
    rt.ref("bot_running/" + id).remove();
    status(id, "завершился, код " + code);
  });
  await rt.ref("bot_running/" + id).set(true);
  await status(id, "работает");
}

// Команды с сайта
const onCommand = s => {
  const c = s.val().command;
  if (c === "start" || c === "restart") run(s.key, () => start(s.key));
  if (c === "stop") run(s.key, () => stop(s.key));
};
rt.ref("bot_controls").on("child_changed", onCommand);
rt.ref("bot_controls").on("child_removed", s => run(s.key, () => stop(s.key)));
// Восстановление ботов после перезапуска сервера
rt.ref("bot_running").once("value").then(s => Object.keys(s.val() || {}).forEach(id => run(id, () => start(id))));

// Остановка просроченных и удаление после grace
setInterval(async () => {
  try {
    const now = Date.now();
    const old = await db.collection("bots").where("expiresAt", "<", now).get();
    old.forEach(d => run(d.id, async () => {
      if (procs.has(d.id)) await stop(d.id);
      if (now <= d.data().graceUntil) return;
      for (const node of ["bot_controls", "bot_status", "bot_logs"]) await rt.ref(node + "/" + d.id).remove();
      await db.doc("bot_secrets/" + d.id).delete();
      await d.ref.delete();
    }));
  } catch (e) { console.error(e.message); }
}, 60000);

const app = express();
app.use(cors());
app.use(express.json({ limit: "10kb" }));
app.get("/", (req, res) => res.send("NoxHost server OK"));

const route = (url, handler) => app.post(url, async (req, res) => {
  try {
    const idToken = (req.headers.authorization || "").replace("Bearer ", "");
    const user = await admin.auth().verifyIdToken(idToken, true).catch(() => null);
    if (!user) return res.status(401).json({ ok: false, error: "Войдите заново" });
    if (!(await allowed(user.uid))) return res.status(403).json({ ok: false, error: "Нет лицензии" });
    res.json({ ok: true, ...(await handler(req.body, user)) });
  } catch (e) {
    res.status(e.status || 500).json({ ok: false, error: e.message });
  }
});
const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };
async function ownBot(id, user) {
  if (!/^[\w-]+$/.test(id || "")) fail(400, "Неверный botId");
  const bot = (await db.doc("bots/" + id).get()).data();
  if (!bot) fail(404, "Бот не найден");
  if (bot.ownerUid !== user.uid && user.email !== OWNER_EMAIL) fail(403, "Это не ваш бот");
}

// GET /me в MAX: токен передаётся в заголовке Authorization без Bearer
const maxMe = token => new Promise((resolve, reject) => {
  if (!fs.existsSync(MAX_CA)) return reject(new Error("На сервере нет russian_ca.pem"));
  const req = https.get("https://platform-api2.max.ru/me", {
    headers: { Authorization: token },
    ca: [...tls.rootCertificates, fs.readFileSync(MAX_CA, "utf8")],
    timeout: 20000
  }, res => {
    let body = "";
    res.on("data", c => body += c);
    res.on("end", () => {
      if (res.statusCode !== 200)
        return reject(Object.assign(new Error("MAX отклонил токен (" + res.statusCode + ")"), { status: 400 }));
      try { resolve(JSON.parse(body)); } catch (e) { reject(e); }
    });
  });
  req.on("timeout", () => req.destroy(new Error("MAX не отвечает")));
  req.on("error", reject);
});

route("/api/verify-token", async ({ token, platform }) => {
  if (platform === "anyway") {
    const me = await new AnywayBot(token).call("getMe").catch(e => fail(400, "Anyway: " + e.message));
    return { username: me.username || me.name || "" };
  }
  if (platform === "max") {
    if (!/^\S{20,400}$/.test(token || "")) fail(400, "Неверный формат токена");
    return { username: (await maxMe(token)).username || "" };
  }
  if (!/^\d{6,12}:[\w-]{35}$/.test(token || "")) fail(400, "Неверный формат токена");
  const d = await (await fetch(`https://api.telegram.org/bot${token}/getMe`)).json();
  if (!d.ok) fail(400, "Telegram отклонил токен");
  return { username: d.result.username };
});
// Запуск выполняется по команде из RTDB, здесь только проверка доступа
route("/api/deploy", async ({ botId }, user) => { await ownBot(botId, user); });
route("/api/renew", async ({ botId }, user) => { await ownBot(botId, user); });
route("/api/stop", async ({ botId }, user) => { await ownBot(botId, user); await run(botId, () => stop(botId)); });

app.listen(process.env.PORT || 3000);

// Самопинг, чтобы бесплатный Render не засыпал.
// RENDER_EXTERNAL_URL Render задаёт сам, вписывать ничего не нужно.
const SELF_URL = process.env.RENDER_EXTERNAL_URL;
if (SELF_URL) {
  setInterval(() => {
    fetch(SELF_URL + "/", { signal: AbortSignal.timeout(30000) })
      .then(r => r.text())
      .catch(e => console.error("ping:", e.message));
  }, 10 * 60 * 1000);
}
