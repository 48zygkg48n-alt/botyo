import express from 'express';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { Bot } from 'grammy';

const { BOT_TOKEN, PUBLIC_URL, PORT = 3000 } = process.env;
if (!BOT_TOKEN || !PUBLIC_URL) {
  console.error('Missing BOT_TOKEN or PUBLIC_URL in .env');
  process.exit(1);
}

const DB = './orders.json';
const HOUR = 60 * 60 * 1000;
const EXPIRY = 72 * HOUR; // CAYO orders expire after 72 hours
const SOLANA_ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/; // base58

const load = () => {
  if (!fs.existsSync(DB)) return { orders: {}, seen: [], wallets: {} };
  const data = JSON.parse(fs.readFileSync(DB, 'utf8'));
  data.wallets ??= {};
  return data;
};
let db = load();
const save = () => fs.writeFileSync(DB, JSON.stringify(db, null, 2), { mode: 0o600 });

const bot = new Bot(BOT_TOKEN);

// ---------- Commands ----------

bot.command('start', ctx =>
  ctx.reply(
    [
      'Welcome to PayAnonymous.',
      '',
      'Take card payments in USD or EUR and receive the money in Solana (SOL).',
      '',
      'Setup (once):',
      '1. Set your payout address: /wallet <your Solana address>',
      '',
      'For each sale:',
      '2. Create a payment: /pay <amount> <USD|EUR> [card|sol]',
      '3. Send the checkout link to your customer',
      '4. You get updates here when the payment is confirmed and when the payout is sent',
      '',
      'Commands:',
      '/wallet <address>  save or change your payout address',
      '/wallet            show your saved address',
      '/pay <amount> <USD|EUR> [card|sol]',
      '   Examples: /pay 25 USD   or   /pay 10 EUR card',
      '   Amount: 5 to 10000. Leave out the method to let the customer choose at checkout.',
      '/help  show this message again',
      '',
      'Every order has its own link and ID, so you can run several at once.',
      'Unpaid orders expire after 72 hours.',
      '',
      'Powered by @cayohq · cayo.pw',
    ].join('\n')
  )
);

bot.command('help', ctx =>
  ctx.reply('Use /start for the full guide. Set your payout address with /wallet <address>, then create payments with /pay <amount> <USD|EUR> [card|sol].')
);

bot.command('wallet', ctx => {
  const address = ctx.match?.trim();

  if (!address) {
    const saved = db.wallets[ctx.chat.id];
    return ctx.reply(
      saved
        ? `Your payout address:\n${saved}\n\nTo change it, send /wallet <new address>.`
        : 'No payout address set yet.\nSend /wallet <your Solana address> to set it.'
    );
  }

  if (!SOLANA_ADDRESS.test(address)) {
    return ctx.reply('That does not look like a Solana address. Check it and try again.');
  }

  db.wallets[ctx.chat.id] = address;
  save();
  return ctx.reply(
    `Payout address saved:\n${address}\n\nPlease check it is correct. Payouts for your orders go to this address.`
  );
});

bot.command('pay', async ctx => {
  const [, amountRaw, currencyRaw = 'USD', method] = ctx.message.text.trim().split(/\s+/);
  const amount = Number(amountRaw);
  const currency = currencyRaw.toUpperCase();

  if (!(amount >= 5 && amount <= 10000) || !['USD', 'EUR'].includes(currency)) {
    return ctx.reply('Usage: /pay <amount> <USD|EUR> [card|sol]\nExample: /pay 25 USD card\nAmount must be between 5 and 10000.');
  }
  if (method && !['card', 'sol'].includes(method)) {
    return ctx.reply('Payment method must be "card" or "sol", or leave it out.');
  }

  const wallet = db.wallets[ctx.chat.id];
  if (!wallet) {
    return ctx.reply('Set your payout address first:\n/wallet <your Solana address>');
  }

  const body = {
    amount: amount.toFixed(2),
    currency,
    sol_wallet: wallet,
    webhook: `${PUBLIC_URL}/cayo-webhook`,
  };
  if (method) body.payment_method = method;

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
    return ctx.reply('Could not reach the payment service. Try again in a moment.');
  }

  if (!res.ok) {
    console.error('CAYO order failed', res.status, data);
    return ctx.reply('Could not create the order right now. Try again later.');
  }

  // webhook_secret is returned only once, so store it immediately
  db.orders[data.id] = {
    chatId: ctx.chat.id,
    secret: data.webhook_secret,
    createdAt: Date.now(),
  };
  save();

  await ctx.reply(
    `Order ${data.id}\n\nPay here: ${data.link}\nTrack here: ${data.tracking}\n\nYou'll get updates in this chat.\n\nPowered by @cayohq · cayo.pw`
  );
});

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
