# Prestige Operations Hub (v4): Netlify, Blobs storage, back-office logins

Same sign-in and storage design as the Operational Excellence project:

- The **admin** account is set in Netlify (`ADMIN_LOGIN` and `ADMIN_PASSWORD`).
- The admin creates **back-office logins** (Login ID + name + temporary password). Staff can change their own password. The admin can reset passwords, disable or enable a login, change its role, or remove it.
- Staff sign in and upload Excel (or CSV) files. Admins can also load a saved `data/<tab>.json` file.
- **Anyone with the link** can view the four dashboards at `/view/inventory`, `/view/banking`, `/view/payroll`, `/view/reporting`.
- Data, previous versions (Restore) and the upload log are stored in **Netlify Blobs** (store `operational-hub`). Nothing is written to Git.

## Files

- `public/index.html`: the front page with sign-in, upload, Manage users and Change password.
- `netlify/functions/api.mjs`: sign-in, users, upload, history, restore, export.
- `netlify/functions/view.mjs`: serves a dashboard page with the stored data.
- `netlify/functions/views-bundle.mjs`: generated from `views/` by `scripts/bundle-views.js` at build time.
- `lib/`: Excel reading and the dashboard rules (unchanged from v3).

## Netlify setup

1. Create a **private** GitHub repository and upload these files (do not upload the `data/` folder; keep payroll and banking data out of Git).
2. In Netlify, choose **Add new site > Import an existing project** and select the repository. The build command and publish folder come from `netlify.toml`.
3. Under **Site configuration > Environment variables**, add (scope: Builds and Functions):

| Name | Value |
|---|---|
| `ADMIN_LOGIN` | the admin Login ID, for example `admin` |
| `ADMIN_PASSWORD` | a long admin password (at least 12 characters) |
| `SESSION_SECRET` | a long random text (at least 32 characters) |
| `DISPLAY_TZ` | optional, for example `America/Los_Angeles` |

4. Deploy. Sign in as the admin ("Back-office sign in"), then **Manage users** to add staff.
5. Load the current data once: sign in as the admin, open **Upload raw data** for each dashboard, and load the saved `data/<tab>.json` file (admin only). After that, staff upload the Excel files each day.

## Things to know

- Anyone with the link can see the dashboards, including **payroll and banking**. Keep the link private, or tell me if you want the view pages to require a sign-in.
- Each sign-in lasts 12 hours and is kept for the browser tab only (sessionStorage). Changing a password, a disable or a reset signs that person out everywhere.
- A failed sign-in is slowed down and temporarily blocked after repeated attempts.
- Uploads are limited to 5 MB. Keep the last 30 versions of each dashboard for Restore.
- `ADMIN_PASSWORD` is set in Netlify only. Changing it signs the admin out.

## Local checks

`node scripts/bundle-views.js` regenerates the view bundle. Netlify runs it on every deploy.
