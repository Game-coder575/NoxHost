const express = require('express');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const app = express();
app.use(express.json());

const PORT = process.env.PORT || 3000;
const activeBots = new Map(); // Хранилище запущенных процессов ботов

// Проверка работы сервера (нужно для Render)
app.get('/', (req, res) => {
  res.json({ status: 'NoxHost API работает', activeBots: activeBots.size });
});

// API-маршрут для запуска бота по токену и коду
app.post('/api/bots/start', (req, res) => {
  const { botId, token, code, language } = req.body; // language: 'js' или 'py'

  if (!botId || !token || !code) {
    return res.status(400).json({ error: 'Нужны botId, token и code' });
  }

  // Если бот уже запущен — останавливаем старую версию перед перезапуском
  if (activeBots.has(botId)) {
    activeBots.get(botId).kill();
    activeBots.delete(botId);
  }

  // Создаем временный файл с кодом бота
  const ext = language === 'py' ? 'py' : 'js';
  const botDir = path.join(__dirname, 'bots');
  if (!fs.existsSync(botDir)) fs.mkdirSync(botDir);
  
  const filePath = path.join(botDir, `${botId}.${ext}`);
  fs.writeFileSync(filePath, code);

  // Запускаем бота и передаем токен в переменные окружения процесса
  const command = language === 'py' ? 'python3' : 'node';
  const botProcess = spawn(command, [filePath], {
    env: { ...process.env, BOT_TOKEN: token }
  });

  botProcess.stdout.on('data', (data) => console.log(`[Bot ${botId}]: ${data}`));
  botProcess.stderr.on('data', (data) => console.error(`[Bot ${botId} Error]: ${data}`));
  botProcess.on('close', () => activeBots.delete(botId));

  activeBots.set(botId, botProcess);
  res.json({ success: true, message: `Бот ${botId} запущен` });
});

// API-маршрут для остановки бота
app.post('/api/bots/stop', (req, res) => {
  const { botId } = req.body;
  if (activeBots.has(botId)) {
    activeBots.get(botId).kill();
    activeBots.delete(botId);
    return res.json({ success: true, message: `Бот ${botId} остановлен` });
  }
  res.status(404).json({ error: 'Бот не найден или уже остановлен' });
});

app.listen(PORT, () => {
  console.log(`NoxHost сервер запущен на порту ${PORT}`);
});
