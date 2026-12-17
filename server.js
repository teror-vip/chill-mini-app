import "dotenv/config";
import path from "path";
import crypto from "crypto";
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
const SHOP_URL = MINI_APP_URL.replace(/\/+$/, "") + "/shop.html";
// optional: Telegram id of the shop owner, gets a message for every new order
const OWNER_CHAT_ID = process.env.OWNER_CHAT_ID || "";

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

// BEGIN AI RETRY
// Gemini sometimes answers 503 "high demand" for a few seconds. We retry once,
// then switch to a lighter fallback model before giving up.
const AI_FALLBACK_MODEL = process.env.AI_FALLBACK_MODEL || "gemini-3.1-flash-lite";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function isOverloaded(err) {
  const text = String(err?.message || "");
  return (
    err?.status === 503 ||
    err?.status === 429 ||
    /"code":\s*(503|429)|UNAVAILABLE|RESOURCE_EXHAUSTED|overloaded|high demand/i.test(text)
  );
}

async function generateReply(contents) {
  const attempts = [
    { model: AI_MODEL, wait: 0 },
    { model: AI_MODEL, wait: 1500 },
    { model: AI_FALLBACK_MODEL, wait: 1000 },
  ];

  let lastError;
  for (const { model, wait } of attempts) {
    if (wait) await sleep(wait);
    try {
      const response = await ai.models.generateContent({
        model,
        contents,
        config: {
          systemInstruction: SYSTEM_PROMPT,
          maxOutputTokens: 1024,
        },
      });
      return response.text || "";
    } catch (err) {
      lastError = err;
      if (!isOverloaded(err)) throw err; // a real error, retrying won't help
      console.error(`AI model ${model} is busy, trying again...`);
    }
  }
  throw lastError;
}
// END AI RETRY

// ---------- Shop (Fake Store API) ----------

const FAKESTORE_URL = "https://fakestoreapi.com/products";
const PRODUCTS_CACHE_MS = 10 * 60 * 1000;
let productsCache = { data: null, at: 0 };

const money = (n) => "$" + Number(n).toFixed(2);

const orderSchema = new mongoose.Schema({
  telegramId: { type: String, required: true, index: true },
  name: { type: String, default: "" },
  items: [
    {
      productId: { type: Number, required: true },
      title: { type: String, required: true },
      price: { type: Number, required: true },
      qty: { type: Number, required: true },
    },
  ],
  total: { type: Number, required: true },
  status: { type: String, default: "new" },
  createdAt: { type: Date, default: Date.now },
});

const Order = mongoose.model("Order", orderSchema);

const orderNumber = (order) => String(order._id).slice(-6).toUpperCase();

// Products are cached for 10 minutes so we don't hit the free API on every request.
// If the API is down we fall back to the last good copy.
async function getProducts() {
  if (productsCache.data && Date.now() - productsCache.at < PRODUCTS_CACHE_MS) {
    return productsCache.data;
  }

  try {
    const res = await axios.get(FAKESTORE_URL, {
      timeout: 10000,
      headers: { "User-Agent": "Mozilla/5.0 (ChillBot)", Accept: "application/json" },
    });
    if (!Array.isArray(res.data)) throw new Error("Unexpected response from Fake Store API");
    productsCache = { data: res.data, at: Date.now() };
  } catch (err) {
    if (productsCache.data) {
      console.error("Fake Store API error, using cached products:", err.message);
      return productsCache.data;
    }
    throw err;
  }

  return productsCache.data;
}

// Checks that Mini App data really comes from Telegram (signed with the bot token)
// and returns the Telegram user, or null if the data is missing, fake or too old.
function verifyInitData(initData, maxAgeSec = 24 * 60 * 60) {
  if (!initData || typeof initData !== "string") return null;

  const params = new URLSearchParams(initData);
  const hash = params.get("hash");
  if (!hash) return null;
  params.delete("hash");

  const dataCheckString = [...params.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, value]) => `${key}=${value}`)
    .join("\n");

  const secret = crypto.createHmac("sha256", "WebAppData").update(BOT_TOKEN).digest();
  const expected = crypto.createHmac("sha256", secret).update(dataCheckString).digest();
  const received = Buffer.from(hash, "hex");

  if (received.length !== expected.length || !crypto.timingSafeEqual(received, expected)) return null;

  const authDate = Number(params.get("auth_date"));
  if (!authDate || Date.now() / 1000 - authDate > maxAgeSec) return null;

  try {
    const user = JSON.parse(params.get("user"));
    return user && user.id ? user : null;
  } catch {
    return null;
  }
}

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
app.use(express.json({ limit: "100kb" }));

// The Mini App may be hosted on another domain (Vercel), so allow it to call /api
app.use("/api", (req, res, next) => {
  res.set({
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
  });
  if (req.method === "OPTIONS") return res.sendStatus(204);
  next();
});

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

// ----- Shop API -----

app.get("/api/products", async (req, res) => {
  try {
    let list = await getProducts();

    const category = String(req.query.category || "").trim();
    const q = String(req.query.q || "").trim().toLowerCase();
    if (category) list = list.filter((p) => p.category === category);
    if (q) list = list.filter((p) => String(p.title).toLowerCase().includes(q));

    res.json(list);
  } catch (err) {
    console.error("Products error:", err.message);
    res.status(502).json({ error: "Failed to load products" });
  }
});

app.get("/api/categories", async (req, res) => {
  try {
    const list = await getProducts();
    res.json([...new Set(list.map((p) => p.category))]);
  } catch (err) {
    console.error("Categories error:", err.message);
    res.status(502).json({ error: "Failed to load categories" });
  }
});

app.get("/api/products/:id", async (req, res) => {
  try {
    const list = await getProducts();
    const product = list.find((p) => p.id === Number(req.params.id));
    if (!product) return res.status(404).json({ error: "Product not found" });
    res.json(product);
  } catch (err) {
    console.error("Product error:", err.message);
    res.status(502).json({ error: "Failed to load product" });
  }
});

// Body: { items: [{ id, qty }], initData }
// Prices are taken from the product list on the server, never from the client.
app.post("/api/orders", async (req, res) => {
  const user = verifyInitData(req.body?.initData);
  if (!user) {
    return res.status(401).json({ error: "Открой магазин через Telegram, чтобы оформить заказ" });
  }

  const rawItems = req.body?.items;
  if (!Array.isArray(rawItems) || rawItems.length === 0 || rawItems.length > 50) {
    return res.status(400).json({ error: "Корзина пуста или слишком большая" });
  }

  try {
    const products = await getProducts();
    const merged = new Map();

    for (const item of rawItems) {
      const id = Number(item?.id);
      const qty = Number(item?.qty);
      const product = products.find((p) => p.id === id);
      if (!product || !Number.isInteger(qty) || qty < 1 || qty > 99) {
        return res.status(400).json({ error: "Некорректный товар в корзине" });
      }
      const current = merged.get(id);
      merged.set(id, { product, qty: Math.min(99, (current?.qty || 0) + qty) });
    }

    const items = [...merged.values()].map(({ product, qty }) => ({
      productId: product.id,
      title: product.title,
      price: product.price,
      qty,
    }));
    const total = Math.round(items.reduce((sum, i) => sum + i.price * i.qty, 0) * 100) / 100;

    const order = await Order.create({
      telegramId: String(user.id),
      name: user.first_name || "",
      items,
      total,
    });

    const number = orderNumber(order);
    const lines = items.map((i) => `• ${i.title} × ${i.qty} — ${money(i.price * i.qty)}`).join("\n");

    // Confirmation in the chat; failing to send it must not fail the order
    bot.telegram
      .sendMessage(user.id, `🧾 Заказ #${number} принят!\n\n${lines}\n\nИтого: ${money(total)}\n\nСпасибо за покупку 🎉`)
      .catch((err) => console.error("Order confirmation error:", err.message));

    if (OWNER_CHAT_ID) {
      bot.telegram
        .sendMessage(
          OWNER_CHAT_ID,
          `🛍 Новый заказ #${number} от ${user.first_name || "пользователя"} (id ${user.id})\n\n${lines}\n\nИтого: ${money(total)}`
        )
        .catch((err) => console.error("Owner notification error:", err.message));
    }

    res.json({ ok: true, orderNumber: number, total });
  } catch (err) {
    console.error("Order error:", err.message);
    res.status(500).json({ error: "Не удалось оформить заказ, попробуй ещё раз" });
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
    [Markup.button.webApp("🛍 Магазин", SHOP_URL)],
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
- Продавать товары: /shop (магазин) и /orders (мои заказы)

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

// ---------- Shop commands ----------

bot.command("shop", (ctx) => {
  return ctx.reply(
    "🛍 Chill Shop — открывай и выбирай:",
    Markup.inlineKeyboard([[Markup.button.webApp("🛍 Открыть магазин", SHOP_URL)]])
  );
});

bot.command("orders", async (ctx) => {
  try {
    const orders = await Order.find({ telegramId: ctx.from.id.toString() })
      .sort({ createdAt: -1 })
      .limit(5)
      .lean();

    if (!orders.length) {
      return ctx.reply("🧾 У тебя пока нет заказов. Загляни в магазин: /shop");
    }

    const text = orders
      .map((o) => {
        const count = o.items.reduce((sum, i) => sum + i.qty, 0);
        return `#${orderNumber(o)} • ${money(o.total)} • ${count} шт. • ${new Date(o.createdAt).toLocaleDateString("ru-RU")}`;
      })
      .join("\n");

    return ctx.reply(`🧾 Твои последние заказы:\n\n${text}`);
  } catch (err) {
    console.error("Orders error:", err.message);
    return ctx.reply("❌ Не удалось загрузить заказы. Попробуй позже.");
  }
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

    const reply = (await generateReply(contents)) || "🤔 Не смог придумать ответ.";

    await Chat.create({ telegramId, role: "assistant", content: reply });
    return ctx.reply(reply);
  } catch (err) {
    console.error("AI error:", err.message);
    if (isOverloaded(err)) {
      return ctx.reply("😅 AI сейчас перегружен. Попробуй ещё раз через минуту.");
    }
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