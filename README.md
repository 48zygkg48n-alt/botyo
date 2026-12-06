# PayAnonymous Telegram Bot

A Telegram bot (PayAnonymous) that creates CAYO payment orders and forwards each order's webhook updates to the chat that created it. Each user sets their own Solana payout address, so payouts go to whoever created the order.

## Setup

1. Create a bot with @BotFather and copy the token.
2. Point a domain (e.g. `bot.yourdomain.com`) at your VPS with an A record.
3. Install Node 22+ and Caddy on the VPS.
4. Clone this repo and run `npm install`.
5. Copy `.env.example` to `.env` and fill in `BOT_TOKEN` and `PUBLIC_URL`. Run `chmod 600 .env`.
6. Caddy config:
   ```
   bot.yourdomain.com {
       reverse_proxy localhost:3000
   }
   ```
7. Start the bot with `npm start`.

## Run as a service

```
sudo nano /etc/systemd/system/cayo-bot.service
```

```
[Unit]
Description=CAYO Telegram bot
After=network.target

[Service]
WorkingDirectory=/home/YOUR_USER/cayo-bot
ExecStart=/usr/bin/node --env-file=.env index.js
Restart=always
User=YOUR_USER

[Install]
WantedBy=multi-user.target
```

```
sudo systemctl daemon-reload
sudo systemctl enable --now cayo-bot
sudo journalctl -u cayo-bot -f
```

## Commands

- `/start` shows the guide.
- `/wallet <address>` saves the user's Solana payout address. `/wallet` alone shows the saved one.
- `/pay <amount> <USD|EUR> [card|sol]` creates an order. Amount is 5 to 10000. The user must set a wallet first.

## Notes

- `orders.json` stores webhook secrets and users' payout addresses. Keep it private; it is ignored by git.
- Unpaid orders are removed after 72 hours by the built-in cleanup.
- The CAYO API allows 30 orders per hour per IP. Ask @cayoadm on Telegram for more.
- Test with `test@cayo.pw` at card checkout. It fires a test event without charging a card.

## Branding

Powered by @cayohq / cayo.pw. The bot name shown to users is PayAnonymous; update it in @BotFather with `/setname` and `/setdescription`.
