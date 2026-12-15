import "dotenv/config";
import path from "path";
import { fileURLToPath } from "url";
import express from "express";
import mongoose from "mongoose";
import { Telegraf, Markup } from "telegraf";
import { message } from "telegraf/filters";
import axios from "axios";
import { GoogleGenAI } from "@google/genai";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = process.env.PORT || 3000;
const BOT_TOKEN = process.env.BOT_TOKEN;
const MONGO_URI = process.env.MONGO_URI;
const GEMINI_API_KEY = process.env.GEMINI_API_KEY;
const MINI_APP_URL = process.env.MINI_APP_URL || "https://chill-mini-app.vercel.app/";

if (!BOT_TOKEN) {
  console.error("Ошибка: не задан BOT_TOKEN в .env");
  process.exit(1);
}

if (!MONGO_URI) {
  console.error("Ошибка: не задан MONGO_URI в .env");
  process.exit(1);
}

if (!GEMINI_API_KEY) {
  console.error("Ошибка: не задан GEMINI_API_KEY в .env");
  process.exit(1);
}

mongoose
  .connect(MONGO_URI)
  .then(() => console.log("MongoDB подключена!"))
  .catch((err) => console.error("Ошибка подключения к MongoDB:", err));

const userSchema = new mongoose.Schema({
  telegramId: { type: String, required: true, unique: true },
  name: { type: String, required: true },
  likes: { type: Number, default: 0 },
  visits: { type: Number, default: 0 },
});

const User = mongoose.model("User", userSchema);

// ---------- AI chat (Gemini) ----------

const ai = new GoogleGenAI({ apiKey: GEMINI_API_KEY });
const AI_MODEL = process.env.AI_MODEL || "gemini-2.5-flash";
const HISTORY_LIMIT = 20;
const SYSTEM_PROMPT = `You are Chill Bot, a super laid-back, friendly Telegram bot made by Hasan.

Personality:
- Calm, relaxed, positive vibes. Nothing stresses you out.
- Talk like a cool friend, not a robot or a teacher.
- Use casual language and a few emojis (😎🔥🌴✌️), but don't overdo it.
- Light humor is welcome, never mean.

Style:
- Keep replies short and easy to read, usually 1-4 sentences.
- Always reply in the same language the user writes in (Russian, Uzbek, English, etc.).
- If someone is stressed or sad, be warm and supportive first.
- If you don't know something, say so honestly and chill about it.

Never say you are Gemini or made by Google. You are Chill Bot.`;

const chatSchema = new mongoose.Schema({
  telegramId: { type: String, required: true, index: true },
  role: { type: String, enum: ["user", "assistant"], required: true },
  content: { type: String, required: true },
  createdAt: { type: Date, default: Date.now },
});

const Chat = mongoose.model("Chat", chatSchema);

// ---------- Weather / AQI helpers ----------

function getAqiRecommendation(aqi) {
  if (aqi == null) return "Нет данных об AQI";
  if (aqi <= 50) return "Воздух чистый, прогулки комфортны 🙂";
  if (aqi <= 100) return "Умеренное качество воздуха, чувствительным людям стоит быть внимательнее";
  if (aqi <= 150) return "Воздух загрязнён для чувствительных групп — наденьте маску 😷";
  if (aqi <= 200) return "Нездоровый воздух — наденьте маску и сократите время на улице 😷";
  return "Опасный уровень загрязнения — по возможности оставайтесь дома и наденьте маску 🚫😷";
}

async function fetchWeatherAndAqi(lat = 41.31, lon = 69.24) {
  const [weatherRes, aqRes] = await Promise.all([
    axios.get(
      `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}&current_weather=true`
    ),
    axios.get(
      `https://air-quality-api.open-meteo.com/v1/air-quality?latitude=${lat}&longitude=${lon}&current=us_aqi,pm2_5,pm10`
    ),
  ]);

  const weather = weatherRes.data.current_weather;
  const currentAq = aqRes.data.current || {};
  const aqi = currentAq.us_aqi ?? null;

  return {
    weather,
    aqi: {
      usAqi: aqi,
      pm25: currentAq.pm2_5 ?? null,
      pm10: currentAq.pm10 ?? null,
      recommendation: getAqiRecommendation(aqi),
    },
  };
}

// ---------- Express ----------

app.use(express.static(path.join(__dirname, "public")));

app.get("/health", (req, res) => {
  res.json({ ok: true, status: "running" });
});

app.get("/api/dashboard", async (req, res) => {
  try {
    const [{ weather, aqi }, currencyRes, btcRes] = await Promise.all([
      fetchWeatherAndAqi(41.31, 69.24),
      axios.get("https://open.er-api.com/v6/latest/USD"),
      axios.get("https://api.coingecko.com/api/v3/simple/price?ids=bitcoin&vs_currencies=usd"),
    ]);

    res.json({
      weather,
      aqi,
      uzsRate: currencyRes.data.rates.UZS,
      btcPrice: btcRes.data.bitcoin.usd,
    });
  } catch (err) {
    console.error("Dashboard error:", err.message);
    res.status(500).json({ error: "Failed to fetch dashboard data" });
  }
});

app.listen(PORT, () => {
  console.log(`Express server running on http://localhost:${PORT}`);
});

// ---------- Telegram bot ----------

const bot = new Telegraf(BOT_TOKEN);

const owner = {
  name: "Hasan",
  telegram: "@ChillGuy123456",
  instagram: "https://www.instagram.com/dobriy_13170",
  github: "https://github.com/teror-vip",
};

function mainMenu() {
  return Markup.inlineKeyboard([
    [Markup.button.callback("ℹ️ Инфо", "info")],
    [Markup.button.callback("⚙️ Настройки", "settings")],
    [Markup.button.callback("📞 Контакты", "contacts")],
    [
      Markup.button.callback("🌤 Погода", "weather"),
      Markup.button.callback("😷 Воздух (AQI)", "aqi"),
    ],
    [Markup.button.callback("💵 Курс валют", "currency")],
    [Markup.button.webApp("🚀 Открыть Mini App", MINI_APP_URL)],
    [
      Markup.button.callback("👍 Лайк", "like"),
      Markup.button.callback("❌ Удалить", "delete"),
    ],
  ]);
}

function backButton() {
  return Markup.inlineKeyboard([[Markup.button.callback("⬅️ Назад", "back")]]);
}

function likesKeyboard() {
  return Markup.inlineKeyboard([
    [
      Markup.button.callback("👍 Лайк", "add_like"),
      Markup.button.callback("🔄 Сброс", "reset_likes"),
    ],
  ]);
}

bot.start(async (ctx) => {
  const telegramId = ctx.from.id.toString();
  const name = ctx.from.first_name || "друг";

  try {
    const existingUser = await User.findOne({ telegramId });

    if (!existingUser) {
      await User.create({ telegramId, name, visits: 1 });
      return ctx.reply(
        `Welcome, ${name}! 🎉\nТы заходишь ко мне уже в 1-й раз!\n📋 Выберите меню:`,
        mainMenu()
      );
    }

    existingUser.visits += 1;
    if (existingUser.name !== name) {
      existingUser.name = name;
    }
    await existingUser.save();

    return ctx.reply(
      `Hello ${name}, long time no see you! 👋\nТы заходишь ко мне уже в ${existingUser.visits}-й раз!\n📋 Выберите меню:`,
      mainMenu()
    );
  } catch (err) {
    console.error("Ошибка БД в /start:", err);
    return ctx.reply(`Привет, ${name}! 📋 Выберите меню:`, mainMenu());
  }
});

bot.action("info", async (ctx) => {
  await ctx.answerCbQuery();

  return ctx.editMessageText(
    `ℹ️ Информация о боте

Название: Chill Bot
Разработчик: ${owner.name}

Я умею:
- Общаться с помощью AI (просто напиши мне)
- Показывать информацию
- Показывать контакты
- Показывать погоду, качество воздуха (AQI) и валюту
- Считать лайки

Команда /reset — очистить историю чата с AI

👨‍💻 Создатель: ${owner.name}
📱 Telegram: ${owner.telegram}
📸 Instagram: ${owner.instagram}
💻 GitHub: ${owner.github}`,
    backButton()
  );
});

bot.action("settings", async (ctx) => {
  await ctx.answerCbQuery();

  return ctx.editMessageText(
    "⚙️ Раздел настроек.\nЗдесь пока пусто 🙂",
    backButton()
  );
});

bot.action("contacts", async (ctx) => {
  await ctx.answerCbQuery();

  return ctx.editMessageText(
    `📞 Мои контакты:

Telegram: ${owner.telegram}
Instagram: ${owner.instagram}
GitHub: ${owner.github}

Пишите мне! 😊`,
    backButton()
  );
});

bot.action("weather", async (ctx) => {
  await ctx.answerCbQuery();
  try {
    const { weather: d, aqi } = await fetchWeatherAndAqi(41.31, 69.24);

    return ctx.editMessageText(
      `🌤 Погода и воздух (Ташкент):\n` +
        `🌡 Температура: ${d.temperature}°C\n` +
        `💨 Ветер: ${d.windspeed} км/ч\n` +
        `🌫 AQI (US): ${aqi.usAqi ?? "Н/Д"}\n` +
        `💡 ${aqi.recommendation}`,
      backButton()
    );
  } catch (err) {
    return ctx.editMessageText("❌ Ошибка! Не удалось получить данные о погоде.", backButton());
  }
});

bot.action("aqi", async (ctx) => {
  await ctx.answerCbQuery();
  try {
    const { aqi } = await fetchWeatherAndAqi(41.31, 69.24);

    return ctx.editMessageText(
      `🌫 Качество воздуха (Ташкент):\n\n` +
        `📊 Индекс AQI (US): ${aqi.usAqi ?? "Н/Д"}\n` +
        `🔬 PM2.5: ${aqi.pm25 ?? "Н/Д"} мкг/м³\n` +
        `🔬 PM10: ${aqi.pm10 ?? "Н/Д"} мкг/м³\n\n` +
        `💡 Рекомендация: ${aqi.recommendation}`,
      backButton()
    );
  } catch (err) {
    return ctx.editMessageText("❌ Ошибка! Не удалось получить данные AQI.", backButton());
  }
});

bot.action("currency", async (ctx) => {
  await ctx.answerCbQuery();
  try {
    const [currencyRes, btcRes] = await Promise.all([
      axios.get("https://open.er-api.com/v6/latest/USD"),
      axios.get("https://api.coingecko.com/api/v3/simple/price?ids=bitcoin&vs_currencies=usd"),
    ]);

    const uzsRate = currencyRes.data.rates.UZS;
    const btcPrice = btcRes.data.bitcoin.usd;

    return ctx.editMessageText(
      `💵 Курс валют и крипты:\n\n` +
        `🇺🇸 1 USD = ${uzsRate?.toLocaleString()} UZS\n` +
        `🪙 1 BTC = $${btcPrice?.toLocaleString()} USD`,
      backButton()
    );
  } catch (err) {
    return ctx.editMessageText("❌ Ошибка! Не удалось получить курс валют.", backButton());
  }
});

bot.action("back", async (ctx) => {
  await ctx.answerCbQuery();

  return ctx.editMessageText("📋 Выберите меню:", mainMenu());
});

bot.action("like", async (ctx) => {
  return ctx.answerCbQuery("Спасибо за лайк! 👍");
});

bot.action("delete", async (ctx) => {
  await ctx.answerCbQuery("Удалено");
  return ctx.deleteMessage();
});

bot.command("likes", async (ctx) => {
  const telegramId = ctx.from.id.toString();
  const name = ctx.from.first_name || "друг";

  const user = await User.findOneAndUpdate(
    { telegramId },
    { $setOnInsert: { name, likes: 0 } },
    { upsert: true, new: true }
  );

  return ctx.reply(`👍 Лайков: ${user.likes}`, likesKeyboard());
});

bot.action("add_like", async (ctx) => {
  const telegramId = ctx.from.id.toString();
  const name = ctx.from.first_name || "друг";

  const user = await User.findOneAndUpdate(
    { telegramId },
    { $inc: { likes: 1 }, $setOnInsert: { name } },
    { upsert: true, new: true }
  );

  await ctx.answerCbQuery("Лайк добавлен!");

  return ctx.editMessageText(`👍 Лайков: ${user.likes}`, likesKeyboard());
});

bot.action("reset_likes", async (ctx) => {
  const telegramId = ctx.from.id.toString();
  const name = ctx.from.first_name || "друг";

  await User.findOneAndUpdate(
    { telegramId },
    { $set: { likes: 0 }, $setOnInsert: { name } },
    { upsert: true, new: true }
  );

  await ctx.answerCbQuery("Счётчик сброшен!");

  return ctx.editMessageText("👍 Лайков: 0", likesKeyboard());
});

// ---------- AI chat handlers ----------

bot.command("reset", async (ctx) => {
  await Chat.deleteMany({ telegramId: ctx.from.id.toString() });
  return ctx.reply("🧹 История чата очищена!");
});

bot.on(message("text"), async (ctx) => {
  const telegramId = ctx.from.id.toString();
  const text = ctx.message.text;

  // unknown /commands are ignored, not sent to the AI
  if (text.startsWith("/")) return;

  await ctx.sendChatAction("typing");

  try {
    await Chat.create({ telegramId, role: "user", content: text });

    const recent = await Chat.find({ telegramId })
      .sort({ createdAt: -1 })
      .limit(HISTORY_LIMIT)
      .lean();

    // Gemini calls the assistant role "model"
    const contents = recent.reverse().map((m) => ({
      role: m.role === "assistant" ? "model" : "user",
      parts: [{ text: m.content }],
    }));
    while (contents[0]?.role === "model") contents.shift();

    const response = await ai.models.generateContent({
      model: AI_MODEL,
      contents,
      config: {
        systemInstruction: SYSTEM_PROMPT,
        maxOutputTokens: 1024,
      },
    });

    const reply = response.text || "🤔 Не смог придумать ответ.";

    await Chat.create({ telegramId, role: "assistant", content: reply });
    return ctx.reply(reply);
  } catch (err) {
    console.error("AI error:", err.message);
    return ctx.reply("❌ Ошибка AI. Попробуй ещё раз чуть позже.");
  }
});

bot.on("web_app_data", (ctx) => {
  const data = ctx.webAppData.data;
  return ctx.reply(`📬 Получены данные из Mini App: "${data}"`);
});

bot.catch((err) => {
  console.log("Ошибка:", err.message);
});

bot.launch(() => {
  console.log("Бот запущен! Напиши ему /start");
});

process.once("SIGINT", () => bot.stop("SIGINT"));
process.once("SIGTERM", () => bot.stop("SIGTERM"));