# Balkan Cuts booking site

Clients book on the website. You log in (bottom of the page, "Barber login") and see every reservation on any device.
The server checks your password and stores all bookings. It also blocks double bookings.

## Run on your computer
Needs Node 18 or newer. No packages to install.

    BARBER_EMAIL=you@example.com BARBER_PASSWORD='a-long-password' node server.js

Open http://localhost:3000

On Windows (PowerShell):

    $env:BARBER_EMAIL="you@example.com"; $env:BARBER_PASSWORD="a-long-password"; node server.js

Or copy `.env.example` to `.env`, fill it in, and just run `npm start`. The `.env` file is ignored by git.

## Put it online (Render.com example)
1. Upload this folder to a private GitHub repository.
2. On Render: New > Web Service > pick the repository. Runtime: Node. Start command: `node server.js`.
3. Environment variables:
   - BARBER_EMAIL = your email
   - BARBER_PASSWORD = a long password (at least 10 characters)
   - NODE_ENV = production
   - TRUST_PROXY = 1
   - DATA_DIR = /var/data
4. Add a Disk (mount path /var/data). Without a disk, bookings are erased on every restart.
5. Open the URL Render gives you. HTTPS is automatic.

Other hosts work too (Railway, Fly.io, any VPS): run `node server.js` with the same variables and keep DATA_DIR on persistent storage.

## Free hosting (Render free plan, no card)
The free plan has no disk and sleeps after 15 idle minutes. Two free services fix both:
1. **Storage, Upstash** (upstash.com): create a Redis database, open its "REST API" section, and copy
   `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN` into Render > Environment.
   The logs then say "Storage: Upstash (cloud)", and bookings survive restarts. Bookings older than 60 days are deleted automatically.
2. **Keep awake + reminders, cron-job.org**: create a free cron job that opens
   `https://<your-site>.onrender.com/api/tick` every 5 minutes.
   This keeps the site awake and sends due reminder texts.

## Settings
- Opening hours: 09:00-19:00 every 30 minutes, closed Sundays (`OPEN` in server.js and `validDate`).
- SHOP_TZ: time zone for "today" (default Europe/Athens).
- Work photos: put the image in public/assets, then edit the `WORKS` list in public/index.html (`src: '/assets/my-photo.jpg'`).
  Use simple file names (letters, numbers, `-`, `_`). Portrait photos about 800 pixels wide look best.
- Languages: the site opens in Greek on Greek phones and in English elsewhere, and visitors can switch. Greek wording is the `EL` list in public/index.html.
- Instagram: the address is `INSTAGRAM` in the script, plus the links in the page (search for `instagram.com`).
- Logo: public/assets/logo.svg. The page itself has the same artwork inside it, so it can be animated.
- SITE_URL: only needed with your own domain, so shared links show the logo. Render's own address is picked up automatically.

## SMS reminders (1 hour before)
The server texts each client once, about an hour before their cut. Texts go out from the shop's own Android phone, or through Twilio.
Reminders are skipped for bookings made less than an hour ahead, and nothing is sent after the appointment has started.

### From an Android phone (uses the phone plan's texts)
1. On the phone, install the SMSGate app from https://sms-gate.app and allow it to send SMS.
2. Turn on "Cloud server" in the app and start it. The app then shows a username and a password.
3. In Render > Environment add SMSGATE_USER and SMSGATE_PASSWORD with those values.
4. Redeploy. The logs should say "SMS reminders are ON, sent by the shop phone (SMSGate)".
5. In the barber dashboard, open "Text reminders" under the reservations and send yourself a test text.

Keep the phone charged, online and with signal, and turn off battery optimisation for the app.
If the phone is offline, a reminder waits and is dropped once the appointment starts.
Clients' numbers and the reminder text pass through the SMSGate server on their way to the phone.
SMSGATE_URL is only needed if you run your own SMSGate server.

### With Twilio (paid, used only if the phone is not set up)
1. Create a Twilio account and get a sender (a Twilio phone number, or a Messaging Service). Check Twilio's rules for sending to Greece.
2. In Render > Environment add:
   - TWILIO_ACCOUNT_SID = your Account SID
   - TWILIO_AUTH_TOKEN = your Auth Token
   - TWILIO_FROM = the sender phone number (+1...), or a Messaging Service SID starting with MG
   - DEFAULT_COUNTRY_CODE = 30 (used when a client types a number without +, default is 30)
   - SHOP_NAME = the name shown in the text (default "Balkan Cuts")
3. Redeploy. The logs should say "SMS reminders are ON".

IMPORTANT: the server must be awake at the time of the reminder. Render's free plan puts the service to sleep when idle, so reminders will be missed. Use a paid (always-on) plan.

To test without sending real texts, set SMS_DRY_RUN=1: the text is printed in the logs instead.

## Services and prices (barber dashboard)
Clients first choose a regular cut, a beard trim, or both. Log in with "Barber login" and open the "Prices" tab to set each price in euros.
- An empty price is hidden from clients.
- Each booking keeps the price it was made at. Every option takes one 30-minute slot.
Prices are saved in prices.json next to bookings.json (or in Upstash).

## Blocking days and hours (barber dashboard)
Log in with "Barber login", then open the "Block time" tab.
- Pick a date, then tap "Block whole day", or tap the hours to close (orange = blocked) and press "Save hours".
- Blocked days are greyed out in the clients' calendar, and blocked hours can't be chosen.
- Existing bookings inside a blocked time are NOT cancelled. The dashboard tells you how many there are, and you cancel them in the Reservations tab.
- Press x next to a blocked entry to open that time again.
Blocks are saved in blocks.json next to bookings.json (same DATA_DIR).
