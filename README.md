# Prestige Operations Hub – with back-office uploads

Four dashboards (Inventory, Banking, Payroll, Reporting) served by a small Node.js server.
Everyone can **view** the dashboards. Only signed-in **back-office users** see the
**⬆ Upload raw data** button. Uploading an Excel file recalculates that dashboard's
KPIs, charts and tables right away, and open browsers refresh within 30 seconds.
**Admin** accounts additionally see a **👤 Manage users** button to add, disable or remove
logins and reset passwords — entirely from the browser, no terminal needed.

No `npm install` is needed: the server only uses Node's built-in modules.

## Dark mode

Every tab has a **Light mode / Dark mode** switch (bottom right on the dashboards, and in the bar on Banking).
The choice is remembered in the browser and is shared by all four tabs, so switching on one tab switches the others too.

## Hosting on Netlify (password-protected)

Netlify cannot run the upload server, so the hosted copy is a read-only static site:

1. Build it (needs Node.js 18+ on your computer, or let Netlify build it from a Git repository):

   ```
   SITE_PASSWORD='choose a password of 12+ characters' node scripts/build-static.js dist
   ```

   Windows PowerShell: `$env:SITE_PASSWORD="choose a password"; node scripts/build-static.js dist`

2. Deploy the contents of the `dist` folder. Drag the folder onto the Netlify deploy page, or connect a
   **private** Git repository and set `SITE_PASSWORD` under *Site configuration > Environment variables*
   (`netlify.toml` already runs the build).

Each dashboard page is encrypted with the password (AES-256-GCM, key from PBKDF2-SHA256 with 600,000 iterations), so the
employee, payroll and banking data are not readable in the published files. The password is asked once per browser tab.
Nothing is uploaded to Netlify except the encrypted pages, `index.html`, `_headers` and `robots.txt`.

To publish new data: upload the Excel files to the local app (or replace `data/*.json`), run the build again and redeploy.
Keep the password somewhere safe. If you lose it, build again with a new one and redeploy.

## Netlify setup: back-office sign-in and uploads on Netlify (GitHub storage)

The hosted site has two parts:

- **Dashboards** (`/`): encrypted with `SITE_PASSWORD`. Viewers enter the site password.
- **Back office** (`/backoffice.html`): staff sign in with a Login ID and password, then upload Excel files. A
  Netlify Function (`netlify/functions/api.mjs`) checks the login, stores accounts in Netlify Blobs, and saves each
  upload as `data/<dashboard>.json` in this GitHub repository. Netlify then rebuilds the encrypted dashboards.

Set these under *Site configuration > Environment variables* (Scopes: Builds and Functions):

| Name | What it is |
|---|---|
| `SITE_PASSWORD` | Password viewers enter for the dashboards (12+ characters). |
| `SESSION_SECRET` | Long random text (40+ characters) used to sign sign-in sessions. |
| `ADMIN_LOGIN` | Login ID of the admin account, for example `admin.office`. |
| `ADMIN_PASSWORD` | Password for that admin account (8+ characters). |
| `GITHUB_TOKEN` | GitHub fine-grained token for this repository only, with *Contents: Read and write*. |
| `GITHUB_REPO` | Repository as `owner/name`, for example `yourname/prestige-operations-hub`. |
| `GITHUB_BRANCH` | Optional. Defaults to `main`. |

Steps:

1. Make the repository **Private**. It holds payroll and banking data.
2. On GitHub, create a fine-grained token: *Settings > Developer settings > Personal access tokens > Fine-grained*.
   Choose only this repository and give it *Contents: Read and write*. Copy it once and paste it into `GITHUB_TOKEN`.
3. Add the variables above in Netlify, then *Deploys > Trigger deploy > Clear cache and deploy site*.
4. Open `https://<your-site>/backoffice.html`, sign in with `ADMIN_LOGIN` and `ADMIN_PASSWORD`, and go to
   *Back-office logins* to add staff.
5. Staff sign in, choose a dashboard, pick the Excel file, click **Check file only**, then **Upload and save**.
   The site updates after Netlify finishes the rebuild.

Notes:
- Every upload is a GitHub commit with the uploader's name, so you can see the history and roll back on GitHub.
- Uploads are limited to 5 MB. Netlify functions reject larger request bodies.
- Five wrong passwords in a row lock that Login ID for 15 minutes.
- The local app (`start-windows.bat`) keeps its own separate logins in `data/users.json`. Netlify logins are stored in
  Netlify Blobs and do not affect the local app.

## Run it locally

1. Install Node.js 18 or newer (https://nodejs.org, LTS version).
2. Open a terminal in this folder and run:

   ```
   node server.js
   ```

   On Windows you can also double-click `start-windows.bat`.
3. Open http://localhost:3000. Since there are no accounts yet, a **Set up admin account**
   screen opens automatically — pick your own username and password right there (no terminal,
   nothing to copy from the console). You're signed in immediately afterwards.

> **Replacing these files with an updated copy of the app?** The server notices its own code
> changed since the last run and automatically clears the previous login, so the **Set up admin
> account** screen reappears next time you open it — one less thing to carry over by hand.
> This only ever clears logins, never your uploaded dashboard data. If you don't want this (e.g.
> you're patching the app in place on a server people are actively using), start it with
> `KEEP_LOGINS_ACROSS_UPDATES=1 node server.js` instead.

To let other computers on your network open it, start with `HOST=0.0.0.0 node server.js`
(Windows PowerShell: `$env:HOST="0.0.0.0"; node server.js`) and browse to `http://<this-pc-ip>:3000`.
Use HTTPS before putting it on the internet (see "Going live" below).

## Creating logins (in the browser — no terminal needed)

**The very first account** is created on the sign-in page itself: when the app has no
accounts yet, opening it shows a **Set up admin account** screen where you pick your own
username and password — you're signed in with it immediately after. For safety, that
one-time screen only works when you open the app from the same computer the server is
running on (`http://localhost:3000`); if you've started the server with `HOST=0.0.0.0` and
try to do first-time setup from another device on the network, it's refused — start it once
from the server's own machine first, or set `ALLOW_REMOTE_SETUP=1` if you understand the
risk of allowing that over your network.

**Built-in admin login:** the app also creates a fixed admin login, ID `admin`, when it starts
and that account doesn't exist yet. This keeps it available after every update. If the account
already exists, the app never overwrites it, so a password changed later in Manage users stays.
Change this password as soon as you can, because the default is written in the shipped code
(`SEED_ADMIN` in `server.js`) and anyone with this folder can read it.

**Every other login** is created from inside the app. Sign in with an **admin** account, then click **👤 Manage users** (top right, next to
**⬆ Upload raw data**). From there you can:

- **+ Add user** — set their full name, username, a password (or click **Generate** for a
  random one), and a role:
  - **Back office** — can sign in and upload raw data.
  - **Admin** — can also do everything on this Manage users screen.
- **Reset password** for anyone — signs out any of their open sessions immediately.
- **Disable / Enable** — blocks sign-in right away without deleting the account.
- **Make admin / Make back office** — change a user's role.
- **Remove** — deletes the account entirely.

Give each person their own login, so the audit log shows who uploaded what.
Password rules: at least 10 characters, with three of these four: lowercase, uppercase,
digits, symbols. It must not contain the username.
After 5 wrong passwords an account is locked for 15 minutes.
Everything here is also available from the terminal, which is handy for scripting or if you
are locked out of every admin account:

```
node scripts/users.js list
node scripts/users.js add sunita --name "Sunita Rao" --role admin   # prompts for the password
node scripts/users.js passwd backoffice                              # change a password (signs that user out)
node scripts/users.js role sunita backoffice                         # change a user's role
node scripts/users.js disable sunita                                 # takes effect immediately
node scripts/users.js enable sunita
node scripts/users.js remove sunita
```

> Upgrading from an older copy of this app where the only account has the `backoffice` role?
> Run `node scripts/users.js role backoffice admin` once to unlock the Manage users screen for it.

> Prefer not to use the browser setup screen at all (e.g. scripting a deployment)? Run
> `node scripts/users.js add backoffice --name "Back Office" --role admin` once, before
> anyone opens the app — since an account already exists, the setup screen won't appear.

## Uploading raw data

1. Click **Back-office sign in** (top right) and sign in.
2. Open the dashboard tab you want to update and click **⬆ Upload raw data**.
3. Drop in an `.xlsx` (or `.csv`) file and choose a mode:
   - **Add / update months in this file** (default): the months in your file replace the same
     months on the dashboard. Other months are kept. For monthly updates, upload just the new month.
   - **Replace everything in the sheets I upload**: for a full reload, or to delete rows.
4. Use **Check file only** to test a file without changing anything.

The easiest template is **Download current data as Excel** in the upload panel. It holds the
current data in exactly the right layout, plus a *How to use* sheet.
Column names are matched loosely ("Store #", "Store No", "store" all work). Title rows above
the header row, extra columns and blank/total rows are ignored. Dates and times can be real
Excel dates or text.

If a file has a problem (missing column, unknown store, month that can't be read), the upload is
refused with the reasons and **nothing changes**. Every successful upload keeps the previous
version, and **Previous versions → Restore** undoes a mistake.

### Sheets per tab

| Tab | Sheets |
|---|---|
| Inventory | **Stores** (Store #, Store Name, District Manager) · **Variances** (Month, Store #, Product, IMEI / Serial, Comment, Outcome, Status, Loss $, Value $) · Period (optional) |
| Banking | **Stores** · **Cash** · **Card** · **Cash Variances** · Offset Groups (optional) · **BreadPay** · BreadPay Exceptions · BreadPay Returns · **Progressive** · Progressive Deposits · Progressive Items |
| Payroll | **Employee Punches** (time-clock rows) · Store Coverage (optional – calculated from the punches) · **Store Hours** |
| Reporting | **Sales** (Location, Employee ID, Employee Name, Month, Gross Adds, Upgrades, Accessories, District Manager) |

What gets calculated for you:
- Banking: Actual Cash, Net Variance, card Total and Difference, BreadPay Difference, variance
  Category/Resolution, and Offset Group totals, whenever those cells are left blank.
- Payroll: Day, Schedule Status, missing-punch reviews, and the whole Store Coverage sheet.
- All tabs: the period shown in headers, filters and per-month averages follows the months in the data.

Valid Inventory outcomes are: *Found in store, Sold, With Sam / Office, Missing / Removed*.

## Files

```
server.js            web server + API
lib/auth.js          logins, password hashing (scrypt), sessions
lib/xlsx.js          Excel/CSV reader and writer
lib/convert.js       raw rows -> dashboard data, merging, validation
lib/tabs.js          sheet/column layout for each tab   <- edit here if your exports differ
views/*.html         the four dashboards (data is injected by the server)
public/index.html    hub page, sign-in and upload panel
scripts/users.js     user management
scripts/build-static.js  builds the password-protected static site into dist/ (Netlify)
static-site/         password screen and landing page used by that build
netlify.toml         Netlify build settings (for a Git-connected site)
data/*.json          current dashboard data
data/history/        previous versions (last 30 per tab)
data/audit.log       sign-ins, uploads, exports, restores
data/users.json      accounts (password hashes only)
```

Back up the `data/` folder. Do not share `data/users.json`.

## Security notes

- Passwords are stored only as salted scrypt hashes. Sessions use a random token in an
  HttpOnly, SameSite=Strict cookie. They expire after 8 hours, or 60 minutes without activity.
- Every upload, restore and export needs a signed-in session plus a per-session CSRF token;
  viewers can't reach those endpoints. Managing users needs an **admin** session as well.
- An admin can't disable, remove, or demote the account they're currently signed in as, so no
  one can accidentally lock every admin out.
- Text from uploads is cleaned so it can't inject HTML into the dashboards.
- The server listens only on this computer (127.0.0.1) unless you set `HOST`.
- The one-time "Set up admin account" screen only appears while zero accounts exist, and (unless
  `ALLOW_REMOTE_SETUP=1`) only accepts the request from the server's own computer — so if the app
  is reachable on your network before you've created the first account, a stranger can't race you
  to claim it.

### Going live (beyond local testing)

- Serve it over **HTTPS** behind a reverse proxy (IIS, nginx, Caddy), and set
  `COOKIE_SECURE=1 TRUST_PROXY=1`.
- Better still, put company single sign-on in front of the upload function: Microsoft Entra ID
  if you use Microsoft 365, or Google Workspace. Then staff use their work account with MFA, and
  leavers lose access automatically.

Environment variables: `PORT` (3000), `HOST` (127.0.0.1), `DATA_DIR`, `MAX_UPLOAD_MB` (40),
`SESSION_HOURS` (8), `SESSION_IDLE_MINUTES` (60), `COOKIE_SECURE`, `TRUST_PROXY`, `DISPLAY_TZ`,
`ALLOW_REMOTE_SETUP` (0), `KEEP_LOGINS_ACROSS_UPDATES` (0)
(e.g. `America/Los_Angeles` for "Last updated" times).

## Banking: monthly upload

Upload the monthly reconciliation reports directly in the Banking tab, one file at a time:

- **Cash & Card** report (e.g. `Prestige_Enterprises_Cash__Card_Reconciliation_Dec26.xlsx`)
- **Progressive** report (e.g. `Prestige_Progressive_Reconciliation_Dec26.xlsx`)
- **BreadPay** report (e.g. `Prestige_BreadPay_Reconciliation_Dec26.xlsx`)

Each report replaces only the months it covers. Variance notes, offset groups, card credits,
BreadPay exceptions and returns are kept as they are. A BreadPay invoice that appears in more
than one report is counted once.
