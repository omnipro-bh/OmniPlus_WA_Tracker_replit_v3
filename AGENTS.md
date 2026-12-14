# OmniPlus WA Tracker v3

## Environment

- Host: InstaPods container `omniplus-wa-tracker-replit-v3`
- SSH: `ssh -p 2271 instapod@137.74.204.201` (local key `~/.ssh/id_ed25519`)
- App directory: `/home/instapod/app` (git checkout, build output, and runtime — single directory)
- Process manager: **systemd**, unit `app.service` (there is no PM2)
- Entry point: `/home/instapod/app/server-dist/index.js`
- Port: **`3000`** (`PORT=3000`, `HOST=0.0.0.0` in the unit). Public site: wt.omniplus-bh.com
- App type: Node.js + TypeScript (Vite + Drizzle ORM, local PostgreSQL — `localhost:5432/instapod` via the `pg` driver)
- GitHub repo: github.com/omnipro-bh/OmniPlus_WA_Tracker_replit_v3

The former VPS (`srv1082592` / `109.106.244.186`, PM2 process `omniplus`, port 5000,
`/opt/omniplus`) is **retired** and unreachable. Do not follow old notes that reference it.

## Rules

- ONLY work on the InstaPods host above
- Push from a **local** checkout, never from the container (the container has no push credentials: no `gh`, no `~/.git-credentials`)
- NEVER reference `omnihub`, `/var/www/markhub`, or the OmniHub project
- Back up files before editing (on the container, git is the backup — the tree is clean)
- Show diff before applying

## Deploy Workflow

InstaPods deploys automatically: a push to `main` triggers pull, **`npm run db:push`**, build
and restart, usually within a minute. Watch it with:

```bash
ssh -p 2271 instapod@137.74.204.201 "journalctl -u app.service -f"
```

**The pipeline pushes the schema itself.** Schema changes are no longer a separate manual step
(`db:push` runs before the new build goes live), so:

1. Commit and push from local: `git push origin main`
2. Wait for the automatic pull + `db:push` + rebuild + restart, and confirm the new PID started
3. Do **not** run `npm run db:push` by hand as part of a deploy; it has already run

Because `db:push` is automatic and arrives in the same deploy as the code, every schema change
must be **additive-first**:

- Add columns/indexes/constraints before anything reads them; never rename, drop or retype a
  column the currently running build still uses.
- Adding a nullable column is safe (old code ignores it). Removing or renaming one is not:
  the old build queries it until the restart.
- For a unique index change, add the new column/index first, deploy, then swap the old index in
  a single transaction (`DROP` + `CREATE` together) — never leave a window without the
  constraint.
- `drizzle` renames constraints/indexes it manages; a constraint you add by hand may come back
  with a different name after the next push. Check `\d <table>` after deploying.

Manual rebuild/restart if auto-deploy does not fire:

```bash
ssh -p 2271 instapod@137.74.204.201 \
  "cd /home/instapod/app && git pull origin main && npm run build && sudo systemctl restart app.service"
```

## Runtime Configuration

`/home/instapod/app/.env` is the source of truth. InstaPods regenerates
`/etc/instapods/app.env` from it on every save — **never edit that file directly**.

Editing `.env` by hand over SSH is only safe if the guard's checksum is refreshed in the same
step. `instapods-env-guard` runs as `ExecStartPre`: when `.env` is newer than
`/etc/instapods/app.env` and the sha256 does not match, it **deletes** `app.env` and
`app.env.sha256`, and the app restarts with no environment at all (no `DATABASE_URL`, no
secrets). Prefer the dashboard editor. If you must use SSH, patch both files and re-stamp:

```bash
cd /home/instapod/app
cp -a .env .env.bak.$(date +%Y%m%d-%H%M%S)
sudo cp -a /etc/instapods/app.env /etc/instapods/app.env.bak.$(date +%Y%m%d-%H%M%S)
# ...edit .env, then mirror the same line into app.env (keep its 3 header comment lines)...
sha256sum .env | cut -d' ' -f1 | sudo tee /etc/instapods/app.env.sha256
sudo touch /etc/instapods/app.env   # make app.env newer so the guard exits early
sudo systemctl restart app.service
```

- `UPLOADS_DIR` — absolute path for user media. **Currently set to
  `/home/instapod/app-data/uploads`** (moved out of the checkout on 2026-11-28). Keep it
  outside the checkout: routine deploys are in-place pulls that keep untracked files, but a
  rebuilt or migrated container returns only what git tracked — which is how the previous
  migration lost its media. Unset = `/home/instapod/app/uploads`. A fresh directory is seeded
  from the committed files at boot; seeding copies only files that are missing, so it never
  overwrites a runtime upload.
- `UPLOADS_MISSING_MEDIA` — `404` (default) or `placeholder`. `placeholder` returns a
  neutral SVG with status 200 for missing images; non-images always 404.
- `CLEANUP_OLD_MEDIA` — `false` (default). `true` enables the daily 03:00 job that deletes
  uploads older than 30 days. Deleted attachments are **not** recoverable and the database
  keeps pointing at them.

## Page Access

`users.page_access_overrides` (jsonb) is the per-user matrix written by Admin → User Details &
Overrides. It layers over `plans.page_access` and the legacy
`subscriptions.page_access_override`, and only those three sources may feed the nav:
resolve them through `server/page-access.ts` (`computePageAccess`), which `/api/me`, the admin
user list, `/api/admin/users/:id/effective-limits` and the sidebar all share. An admin bypasses
the matrix until they have overrides of their own; the `/admin` console stays visible so a
mistake can always be undone. Page keys live in `shared/page-access.ts`.

## Important Paths

- systemd unit: `app.service` (`/etc/systemd/system/app.service`)
- Status: `systemctl status app.service`
- Logs: `journalctl -u app.service -n 100 --no-pager` (follow with `-f`)
- Restart: `sudo systemctl restart app.service`
- Uploads: `/home/instapod/app-data/uploads` (`UPLOADS_DIR`), served under `/uploads/*`
- App DB: `localhost:5432/instapod`

## Known pre-existing issues (do NOT chase these)

TypeScript — `npm run check` reports 9 errors in unrelated files; ignore them:
- client/src/pages/admin.tsx:1284
- client/src/pages/outbox.tsx:727
- client/src/pages/whapi-settings.tsx:24, 25, 145
- server/storage.ts:1156 (labelLog insert)
- shared/schema.ts:1536
- vite.config.ts:14, 16

Runtime errors that are expected, ignore:
- `[AutoExtend] Health check failed for channel 9/10`
- WHAPI/Cloudflare 524 timeouts (external gateway, retryable)

`EISDIR uploads/use-cases` no longer occurs: the media cleanup job only unlinks regular
files, and it is opt-in via `CLEANUP_OLD_MEDIA=true`.

`media_uploads` holds 21 rows whose files are not on disk (checked 2026-11-28). They predate
the InstaPods migration and are unrecoverable unless the old Hostinger box is revived; the
rows are kept so the UI can show the attachment metadata. The 19 `uploads/use-cases/*` images
that do exist are served correctly from `UPLOADS_DIR`.

`sent_messages` is empty by design — campaigns never wrote to it. Verified against
`fresh_backup_portable.sql.gz` (0 rows in the dump, 0 live), so it is not a restore gap.
