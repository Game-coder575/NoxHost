// Мини-библиотека Anyway Bot API
// Рабочий адрес Anyway (в документации указан закрытый dev.)
const HOSTS = ["anywaychat.ru"];
const sleep = ms => new Promise(r => setTimeout(r, ms));

class Bot {
  constructor(token) {
    this.token = token;
    this.handlers = [];
  }

  async request(host, method, params) {
    const res = await fetch(`https://${host}/api/v1/bot/${method}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + this.token },
      body: JSON.stringify(params),
      signal: AbortSignal.timeout(this.host ? 20000 : 7000)
    }).catch(e => {
      throw new Error(e.cause?.code || e.cause?.message || e.name);
    });
    const data = await res.json().catch(() => null);
    // не JSON или 404: по этому адресу нет Bot API
    if (!this.host && (!data || res.status === 404)) throw new Error("нет API, " + res.status);
    return { res, data: data || {} };
  }

  // Любой метод API: bot.call("getChat", { chat_id })
  async call(method, params = {}) {
    const report = [];
    for (const host of this.host ? [this.host] : HOSTS) {
      let answer;
      try {
        answer = await this.request(host, method, params);
      } catch (e) {
        report.push(`${host}: ${e.message}`);
        continue;
      }
      if (!this.host) console.log("Адрес Anyway API:", host);
      this.host = host;
      const { res, data } = answer;
      if (!res.ok || data.ok === false) {
        throw new Error(`${method} (${host}): ${data.description || data.error || res.status}`);
      }
      return data.result ?? data;
    }
    throw new Error(`${method}: ${report.join("; ")}`);
  }

  onUpdate(handler) {
    this.handlers.push(handler);
  }

  // Получение событий опросом
  async start() {
    let offset;
    console.log("Бот запущен:", (await this.call("getMe")).name);
    for (;;) {
      try {
        const updates = await this.call("getUpdates", { offset, limit: 100, timeout: 10 });
        // диагностика: первый ответ и любой непустой
        const raw = JSON.stringify(updates);
        if (!this.seen || raw !== "[]") console.log("getUpdates OK:", raw.slice(0, 450));
        this.seen = true;
        if (!Array.isArray(updates)) throw new Error("getUpdates вернул не список");
        for (const update of updates) {
          try {
            for (const handler of this.handlers) await handler(update);
          } catch (e) {
            console.error(e.message);
          }
          const id = update.update_id ?? update.id;
          if (id !== undefined) offset = Number(id) + 1;
        }
        if (!updates.length) await sleep(500);
      } catch (e) {
        console.error(e.message);
        await sleep(5000);
      }
    }
  }
}

module.exports = { Bot };
