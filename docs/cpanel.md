# Putting both apps on cPanel (Asura Hosting)

MobiFinAcc runs at the web address and MobiPOS at `/pos/` below it. You need a plan with "Setup Node.js App" that offers **Node.js 22.13 or later**. [Asura lists a Node.js launcher](https://www.asurahosting.com/nodejs-hosting) with a choice of versions on its plans. You choose the version in cPanel; there is nothing to download or install yourself.

**Choose the address first.** The app takes over the whole address you give it. If www.dividendgroup.mw already shows a website you want to keep, create a subdomain such as `app.dividendgroup.mw` under Domains and use that instead.

In the steps, `USER` is your cPanel username.

## 1. Put the files there
In **Git Version Control**, choose Create, clone `https://github.com/ekbn79/finacc.git`, and set the path to `/home/USER/finacc`. Then open Manage, and under Checked-Out Branch choose **`main`**, because the other branches are unfinished work. If that menu is missing, download it from GitHub as a ZIP (branch `main`), upload it in File Manager, extract it, and rename the folder to `finacc`.

Do not put it inside `public_html`. The code and the books must not be reachable as web files.

## 2. Settings
In File Manager, create the folder `/home/USER/finacc-data`. Then create the file `/home/USER/finacc/mobifinacc/.env` (turn on "Show Hidden Files" to see it):

```
PUBLIC_URL=https://www.dividendgroup.mw
DATA_DIR=/home/USER/finacc-data
TIME_ZONE=Africa/Blantyre
BACKUP_PASSPHRASE=a long phrase you also keep somewhere else
BACKUP_DIR=/home/USER/finacc-backups
BACKUP_EMAIL=
SMTP_URL=
MAIL_FROM=
```

`.env.example` in the same folder lists the other settings: form reading, MobiPeya and MRA. Set the permissions of `.env` to 600.

## 3. Create the app
In **Setup Node.js App**, choose Create Application:

| Field | Value |
| --- | --- |
| Node.js version | 22.13 or later (22, 24 or 26) |
| Application mode | Production |
| Application root | `finacc/mobifinacc` |
| Application URL | `www.dividendgroup.mw`, or your subdomain, with nothing after it |
| Application startup file | `app.cjs` |

Create it, then press **Run NPM Install**, then **Restart**.

## 4. Turn on HTTPS
Under **SSL/TLS Status**, run AutoSSL for the address. Phones only allow the camera, installing and offline use over HTTPS.

## 5. Keep background work going
cPanel hosting puts a Node.js app to sleep when nobody is using it. Under **Cron Jobs**, add this every 5 minutes, so that MRA reports, payment checks and the daily backup still happen:

```
cd /home/USER/finacc/mobifinacc && /home/USER/nodevenv/finacc/mobifinacc/22/bin/node server/jobs.js >/dev/null 2>&1
```

Change `22` to the version you chose. It leaves at once when the app is awake and doing this itself.

## 6. First sign-in
Open the address. The setup code is in `/home/USER/finacc-data/setup-code.txt`, and the file disappears once the owner is created.

Then copy `data.key` from `finacc-data` to a safe place off the server. The books cannot be opened without it.

## 7. Let the tills through
On 28 December 2026, www.dividendgroup.mw answered with a "RynGuard" security check meant to stop robots. People pass it in a browser, but tills and client businesses' systems may not. Ask Asura to leave `/api/` out of that check. To test it, open `/health` in a browser, and also run `curl https://www.dividendgroup.mw/health` from any computer: both should show `{"ok":true,…}`.

## Updating
Pull the changes in Git Version Control (or upload the new files over the old ones, keeping `.env`), press Run NPM Install, and restart the app. The books are in `finacc-data` and are not touched.

## If something is wrong
- **"needs Node.js 22.13 or later"** in `stderr.log`: choose a newer version in Setup Node.js App.
- **The page does not open:** look at `stderr.log` in `finacc/mobifinacc`.
- **`npm install` complains about `node_modules`:** delete that folder. cPanel makes its own link there.
- **Moving from one address to another:** sync every till first, then pair it again at the new address.
