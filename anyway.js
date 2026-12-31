// Мини-библиотека Anyway Bot API
const BASE = "https://dev.anywaychat.ru/api/v1/bot/";
const sleep = ms => new Promise(r => setTimeout(r, ms));

class Bot {
  constructor(token) {
    this.token = token;
    this.handlers = [];
  }

  // Любой метод API: bot.call("getChat", { chat_id })
  async call(method, params = {}) {
    const res = await fetch(BASE + method, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + this.token },
      body: JSON.stringify(params),
      signal: AbortSignal.timeout(20000)
    }).catch(e => {
      throw new Error(`${method}: нет связи (${e.cause?.code || e.cause?.message || e.name})`);
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.ok === false) {
      const error = new Error(`${method}: ${data.description || data.error || res.status}`);
      error.code = res.status;
      throw error;
    }
    return data.result ?? data;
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
