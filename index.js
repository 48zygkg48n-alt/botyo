import express from 'express';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { Bot, InlineKeyboard } from 'grammy';

const { BOT_TOKEN, PUBLIC_URL, PORT = 3000 } = process.env;
if (!BOT_TOKEN || !PUBLIC_URL) {
  console.error('Missing BOT_TOKEN or PUBLIC_URL in .env');
  process.exit(1);
}
if (!/^https:\/\/[a-z0-9.-]+\.[a-z]{2,}$/i.test(PUBLIC_URL)) {
  console.error(`PUBLIC_URL must be a plain https domain, e.g. https://bot.yourdomain.com. Got: ${PUBLIC_URL}`);
  process.exit(1);
}

const DB = './orders.json';
const HOUR = 60 * 60 * 1000;
const EXPIRY = 72 * HOUR; // CAYO orders expire after 72 hours
const SOLANA_ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/; // base58
const AMOUNT_PRESETS = [10, 25, 50, 100];

const load = () => {
  if (!fs.existsSync(DB)) return { orders: {}, seen: [], wallets: {} };
  const data = JSON.parse(fs.readFileSync(DB, 'utf8'));
  data.wallets ??= {};
  return data;
};
let db = load();
const save = () => fs.writeFileSync(DB, JSON.stringify(db, null, 2), { mode: 0o600 });

// In-memory conversation state: chatId -> { step: 'wallet' | 'amount', currency? }
const pending = new Map();

const bot = new Bot(BOT_TOKEN);

// ---------- Menus ----------

const INTRO = [
  '👋 Welcome to PayAnonymous',
  '',
  '💳 Take card payments in USD or EUR',
  '🪙 Get paid in Solana (SOL)',
  '🔗 Share a link, your customer pays, you get notified here',
  '',
  'First, set your payout wallet. Then generate a payment link.',
  '',
  'Powered by @cayohq · cayo.pw',
].join('\n');

const mainMenu = () =>
  new InlineKeyboard()
    .text('💼 Set / change wallet', 'wallet')
    .row()
    .text('🔗 Generate payment link', 'link');

const backToMenu = () => new InlineKeyboard().text('🏠 Menu', 'menu');

const cancelKb = () => new InlineKeyboard().text('✖️ Cancel', 'cancel');

const showMenu = ctx => ctx.reply(INTRO, { reply_markup: mainMenu() });

bot.command('start', showMenu);
bot.command('menu', showMenu);

// ---------- Buttons ----------

bot.callbackQuery('menu', async ctx => {
  await ctx.answerCallbackQuery();
  pending.delete(ctx.chat.id);
  await showMenu(ctx);
});

bot.callbackQuery('cancel', async ctx => {
  await ctx.answerCallbackQuery('Cancelled');
  pending.delete(ctx.chat.id);
  await showMenu(ctx);
});

bot.callbackQuery('wallet', async ctx => {
  await ctx.answerCallbackQuery();
  const current = db.wallets[ctx.chat.id];
  pending.set(ctx.chat.id, { step: 'wallet' });
  await ctx.reply(
    [
      '💼 Payout wallet',
      '',
      current ? `Current: ${current}` : 'No wallet set yet.',
      '',
      'Send your Solana wallet address as a message.',
    ].join('\n'),
    { reply_markup: cancelKb() }
  );
});

bot.callbackQuery('link', async ctx => {
  await ctx.answerCallbackQuery();
  if (!db.wallets[ctx.chat.id]) {
    return ctx.reply('⚠️ Set your payout wallet first.', {
      reply_markup: new InlineKeyboard().text('💼 Set wallet', 'wallet').row().text('🏠 Menu', 'menu'),
    });
  }
  pending.delete(ctx.chat.id);
  await ctx.reply('💱 Choose a currency', {
    reply_markup: new InlineKeyboard()
      .text('🇺🇸 USD', 'cur:USD')
      .text('🇪🇺 EUR', 'cur:EUR')
      .row()
      .text('🏠 Menu', 'menu'),
  });
});

bot.callbackQuery(/^cur:(USD|EUR)$/, async ctx => {
  await ctx.answerCallbackQuery();
  const currency = ctx.match[1];
  pending.set(ctx.chat.id, { step: 'amount', currency });
  await askAmount(ctx, currency);
});

bot.callbackQuery(/^amt:(\d+)$/, async ctx => {
  await ctx.answerCallbackQuery();
  const p = pending.get(ctx.chat.id);
  if (!p || p.step !== 'amount') return showMenu(ctx);
  await createOrder(ctx, Number(ctx.match[1]), p.currency);
});

bot.callbackQuery('amt:other', async ctx => {
  await ctx.answerCallbackQuery();
  const p = pending.get(ctx.chat.id);
  if (!p || p.step !== 'amount') return showMenu(ctx);
  await ctx.reply('✏️ Type the amount (5 to 10000):', { reply_markup: cancelKb() });
});

async function askAmount(ctx, currency) {
  const kb = new InlineKeyboard();
  AMOUNT_PRESETS.forEach((a, i) => {
    kb.text(`${a} ${currency}`, `amt:${a}`);
    if (i === 1) kb.row();
  });
  kb.row().text('✏️ Other amount', 'amt:other').row().text('🏠 Menu', 'menu');
  await ctx.reply(`💰 How much? (${currency})`, { reply_markup: kb });
}

// ---------- Typed messages (wallet address or custom amount) ----------

bot.on('message:text', async ctx => {
  const text = ctx.message.text.trim();
  if (text.startsWith('/')) return; // commands are handled above

  const p = pending.get(ctx.chat.id);
  if (!p) return ctx.reply('Use the buttons below 👇', { reply_markup: mainMenu() });

  if (p.step === 'wallet') {
    if (!SOLANA_ADDRESS.test(text)) {
      return ctx.reply('❌ That does not look like a Solana address. Try again:', {
        reply_markup: cancelKb(),
      });
    }
    db.wallets[ctx.chat.id] = text;
    save();
    pending.delete(ctx.chat.id);
    return ctx.reply(
      `✅ Wallet saved\n\n${text}\n\nPlease double-check it. Payouts go here.`,
      { reply_markup: mainMenu() }
    );
  }

  if (p.step === 'amount') {
    const amount = Number(text);
    if (!(amount >= 5 && amount <= 10000)) {
      return ctx.reply('❌ Amount must be between 5 and 10000. Type a number:', {
        reply_markup: cancelKb(),
      });
    }
    return createOrder(ctx, amount, p.currency);
  }
});

// ---------- Create order ----------

async function createOrder(ctx, amount, currency) {
  const chatId = ctx.chat.id;
  const wallet = db.wallets[chatId];
  pending.delete(chatId);

  if (!wallet) {
    return ctx.reply('⚠️ Set your payout wallet first.', {
      reply_markup: new InlineKeyboard().text('💼 Set wallet', 'wallet'),
    });
  }

  const body = {
    amount: amount.toFixed(2),
    currency,
    sol_wallet: wallet,
    webhook: `${PUBLIC_URL}/cayo-webhook`,
  };

  let res, data;
  try {
    res = await fetch('https://api.cayo.pw/api/orders', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    data = await res.json().catch(() => ({}));
  } catch (err) {
    console.error('CAYO request failed', err);
    return ctx.reply('⚠️ Could not reach the payment service. Try again in a moment.', {
      reply_markup: backToMenu(),
    });
  }

  if (!res.ok) {
    console.error('CAYO order failed', res.status, data);
    return ctx.reply('⚠️ Could not create the link right now. Try again later.', {
      reply_markup: backToMenu(),
    });
  }

  // webhook_secret is returned only once, so store it immediately
  db.orders[data.id] = { chatId, secret: data.webhook_secret, createdAt: Date.now() };
  save();

  await ctx.reply(
    [
      '🔗 Payment link ready',
      '',
      `💰 ${amount.toFixed(2)} ${currency}`,
      '💳 Customer picks card or SOL at checkout',
      '',
      `Pay: ${data.link}`,
      `Track: ${data.tracking}`,
      '',
      "🔔 You'll get updates here when it's paid.",
      '',
      'Powered by @cayohq · cayo.pw',
    ].join('\n'),
    { reply_markup: mainMenu() }
  );
}

// ---------- Webhook ----------

const LABELS = {
  'payment.confirmed': '✅ Payment confirmed',
  'payout.completed': '💸 Payout completed',
  'payment.underpaid': '⚠️ Payment underpaid',
  'payment.needs_review': '🔎 Order needs review',
};

function verify(req, raw, secret) {
  const ts = req.headers['x-cayo-timestamp'];
  const sig = req.headers['x-cayo-signature-v2'];
  if (!ts || !sig || Math.abs(Date.now() / 1000 - Number(ts)) > 300) return false;

  const expected =
    'sha256=' + crypto.createHmac('sha256', secret).update(`${ts}.${raw}`).digest('hex');
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

const app = express();

app.post('/cayo-webhook', express.raw({ type: '*/*' }), async (req, res) => {
  const raw = req.body.toString('utf8');

  let event;
  try {
    event = JSON.parse(raw);
  } catch {
    return res.sendStatus(400);
  }

  const eventId = req.headers['x-cayo-event-id'] ?? event.event_id;
  if (eventId && db.seen.includes(eventId)) return res.sendStatus(200);

  // The docs excerpt doesn't show the body shape. These cover likely field names.
  // Check the first real payload in the logs and adjust if needed.
  const orderId = event.order_id ?? event.id ?? event.data?.id;
  const order = db.orders[orderId];
  if (!order || !verify(req, raw, order.secret)) return res.sendStatus(401);

  if (eventId) {
    db.seen.push(eventId);
    db.seen = db.seen.slice(-5000);
    save();
  }
  res.sendStatus(200);

  const type = event.type ?? event.event;
  const label = LABELS[type] ?? `Update: ${type}`;
  const extra = event.txid_out ? `\nTxID: ${event.txid_out}` : '';

  try {
    await bot.api.sendMessage(order.chatId, `${label}\nOrder: ${orderId}${extra}`);
  } catch (err) {
    console.error('Telegram send failed', err);
  }
});

app.listen(PORT, () => console.log(`Webhook listening on ${PORT}`));

// ---------- Cleanup ----------

function cleanup() {
  const cutoff = Date.now() - EXPIRY;
  let removed = 0;

  for (const [id, order] of Object.entries(db.orders)) {
    if (order.createdAt && order.createdAt < cutoff) {
      delete db.orders[id];
      removed++;
    }
  }

  db.seen = db.seen.slice(-5000);

  if (removed) {
    save();
    console.log(`Cleanup: removed ${removed} expired orders`);
  }
}

setInterval(cleanup, HOUR);
cleanup();

bot.start();
