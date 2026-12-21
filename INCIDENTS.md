# Incidents Report

This document summarizes the root-cause investigation, fixes, and verification for the six reported Lead Desk incidents.

---

## Issue 1: Missing leads in daily summary

- **Reported problem:** Leads submitted late at night are missing from the next morning's summary.
- **Investigation:**
  - Inspected `server/lib/digest.js`, `server/migrations/001_init.sql`, and `README.md`.
  - `leads.created_at` is stored in UTC ISO-8601 (`strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`).
  - `README.md` assumes AWS Lambda in `ap-south-1` has an IST server clock, whereas AWS Lambda runs in `UTC` by default.
  - Checked `digestWindow(now)` in `server/lib/digest.js` under both `TZ=UTC` and `TZ=Asia/Kolkata`. Under `TZ=UTC` at 9:00 AM IST (`2026-05-02T03:30:00.000Z`), `start` evaluated to `2026-05-01T00:00:00.000Z` (05:30 AM IST) instead of `2026-04-30T18:30:00.000Z` (00:00 AM IST).
- **Actual root cause:**
  - In `digestWindow(now)`, `start` was constructed as ``new Date(`${ymd}T00:00:00`)`` without the `+05:30` timezone offset (unlike `end`, which included `+05:30`). JavaScript parses timezone-less ISO strings in the host's local timezone, so on a UTC server all leads arriving between `00:00` and `05:29:59 IST` were excluded from the summary window.
- **Files and code involved:**
  - `server/lib/digest.js` (`digestWindow`, `runDigest`)
- **Fix implemented:**
  - Extracted `istDayBounds(date)` in `server/lib/digest.js` and explicitly anchored both bounds to IST:
    - `start = new Date(`${ymd}T00:00:00.000+05:30`)`
    - `end = new Date(`${ymd}T23:59:59.999+05:30`)`
  - Updated `digestWindow(now)` to use `istDayBounds(new Date(now.getTime() - 24 * 60 * 60 * 1000))`.
- **Regression test added:**
  - `test/leads.test.js`: `"daily summary includes late-night IST leads regardless of server TZ"` — forces `process.env.TZ = 'UTC'` and calls `POST /api/internal/digest` at 09:00 IST with leads at 23:55 IST (two days ago), 01:30 IST, 12:00 IST, 23:30 IST (yesterday), and 00:05 IST (today).
- **Verification:**
  - Failed before the fix (`'Post Midnight'` at 01:30 IST was omitted); passes after the fix (`node --test test/leads.test.js` / `npm test`).

---

## Issue 2: Leads today counter resets on live deployment

- **Reported problem:** The "Leads today" counter sometimes resets to zero on the live site while working locally.
- **Investigation:**
  - Reviewed `server/app.js` and the AWS Lambda deployment notes in `README.md`.
  - Found `leadsToday` and `counterDay` stored in module/closure memory inside `createApp` and updated only inside `POST /api/leads`.
- **Actual root cause:**
  - In production, AWS Lambda runs multiple concurrent instances and shuts down idle instances. Each new instance or cold start initializes `leadsToday = 0`, and requests to `GET /api/stats` can hit a different instance than the one that handled `POST /api/leads`.
  - Additionally, `GET /api/stats` never checked for day rollover when no new lead had arrived yet, and `clock().toDateString()` depended on the host's local timezone rather than IST.
- **Files and code involved:**
  - `server/app.js` (`createApp`, `POST /api/leads`, `GET /api/stats`)
  - `server/lib/digest.js` (`istDayBounds`)
- **Fix implemented:**
  - Removed the in-memory `leadsToday` and `counterDay` variables.
  - Updated `POST /api/leads` to store `created_at` using `clock().toISOString()`.
  - Updated `GET /api/stats` to compute today's IST bounds via `istDayBounds(clock())` and query SQLite directly (`SELECT COUNT(*) AS count FROM leads WHERE created_at >= ? AND created_at <= ?`).
- **Regression test added:**
  - `test/leads.test.js`: `"leads today counter persists across app restarts and resets at IST midnight"` — submits a lead via `POST /api/leads`, spins up a second `createApp` instance sharing the database to simulate a cold start / separate Lambda instance, verifies `leadsToday === 1`, then advances `clock` past IST midnight under `TZ=UTC` and verifies `leadsToday === 0`.
- **Verification:**
  - Failed before the fix (the second instance returned `0`); passes after the fix.

---

## Issue 3: Slow leads listing

- **Reported problem:** The leads list takes several seconds to load when there are a few hundred records.
- **Investigation:**
  - Inspected `GET /api/leads` in `server/app.js`, `server/migrations/001_init.sql`, `server/migrations/002_notes.sql`, `web/src/LeadList.jsx`, and the production note in `README.md` (~10 ms network round trip per query on hosted SQLite).
  - Traced query execution for 400 seeded leads: `GET /api/leads` executed 1 query for all leads plus up to 2 queries per lead in a `.map()` loop (~668 sequential queries, ~6.7 seconds at 10 ms/query).
- **Actual root cause:**
  - A **2N+1 query pattern** in `GET /api/leads` (`SELECT name FROM users` and `SELECT COUNT(*) FROM notes` inside a per-lead loop).
  - Missing database indexes on `leads(created_at DESC)`, `leads(team, owner_id)`, and `notes(lead_id)`.
  - `SELECT *` transferred full `message` text bodies even though the list view does not display them.
- **Files and code involved:**
  - `server/app.js` (`GET /api/leads`)
  - `server/migrations/004_leads_indexes.sql` (new migration)
- **Fix implemented:**
  - Replaced the per-lead query loop in `GET /api/leads` with a single SQL query using `LEFT JOIN users` and `LEFT JOIN notes` with `GROUP BY leads.id` and `COUNT(notes.id) AS notes_count`, selecting only the needed list columns and supporting optional `?limit=&offset=` query parameters while preserving the default array response.
  - Added `server/migrations/004_leads_indexes.sql` creating `idx_leads_created_at`, `idx_leads_team_owner`, and `idx_notes_lead_id`.
- **Regression test added:**
  - `test/leads.test.js`: `"leads list avoids N+1 queries and uses indexes"` — seeds 200 leads with notes, wraps `db.prepare` to count SQL queries during `GET /api/leads`, and asserts `queryCount <= 2` (auth + list query) with accurate `owner_name` and `notes_count`.
- **Verification:**
  - Failed before the fix (`Expected <= 2 queries, got 302`); passes after the fix.

---

## Issue 4: Team data visibility

- **Reported problem:** A sales manager can see leads belonging to the Accounts team.
- **Investigation:**
  - Audited `server/lib/access.js` and all authenticated endpoints in `server/app.js` (`GET /api/leads`, `GET /api/leads/:id`, `POST /api/leads/:id/notes`).
- **Actual root cause:**
  - `leadScope(user)` in `server/lib/access.js` returned `{ where: '1 = 1', params: [] }` for both `admin` and `manager` (`if (user.role === 'admin' || user.role === 'manager')`), violating the documented policy that managers only see leads in their own team.
  - In addition, `GET /api/leads/:id` and `POST /api/leads/:id/notes` did not apply `leadScope(req.user)` at all, allowing any signed-in user to read or comment on leads across teams or owners by ID.
- **Files and code involved:**
  - `server/lib/access.js` (`leadScope`)
  - `server/app.js` (`findScopedLead`, `GET /api/leads/:id`, `POST /api/leads/:id/notes`)
- **Fix implemented:**
  - Updated `leadScope(user)` so `admin` sees `1 = 1`, `manager` sees `leads.team = ?` (`[user.team]`), and `member` (and default) sees `leads.team = ? AND (leads.owner_id = ? OR leads.owner_id IS NULL)`.
  - Added `findScopedLead(user, leadId, columns)` in `server/app.js` and enforced it in both `GET /api/leads/:id` and `POST /api/leads/:id/notes`, returning `404` when a lead does not exist or is outside the user's scope.
- **Regression test added:**
  - `test/leads.test.js`: `"managers and members are restricted to authorized leads across list, detail, and notes"` — verifies team-scoped listing for sales and accounts managers, owner/team scoping for members, full visibility for admins, and `404` rejection on cross-team `GET /api/leads/:id` and `POST /api/leads/:id/notes`.
- **Verification:**
  - Failed before the fix (sales manager received `'Accounts Lead'`); passes after the fix.

---

## Issue 5: Lead notes disappearing after migration

- **Reported problem:** After the latest database migration (`003_notes_content.sql`), notes on every lead appear empty.
- **Investigation:**
  - Inspected `server/migrations/002_notes.sql`, `server/migrations/003_notes_content.sql`, `server/app.js` (`GET /api/leads/:id`), `server/seed.js`, and the seeded `data/lead-desk.db`.
  - Checked `data/lead-desk.db` before fixing: `{ total: 399, non_null_content: 0, non_null_body: 399 }`.
- **Actual root cause:**
  - `003_notes_content.sql` added `content TEXT` (leaving existing rows as `NULL`) and then executed `UPDATE notes SET content = body WHERE content IS NOT NULL;`. Because the `WHERE` predicate was inverted (`IS NOT NULL` instead of `IS NULL`), zero rows were backfilled.
  - `GET /api/leads/:id` queried `notes.content AS text`, returning `null` for all pre-migration notes (and `server/seed.js` also only inserted `body`).
  - Per `README.md`, `003_notes_content.sql` has already run in production and must not be modified.
- **Files and code involved:**
  - `server/migrations/005_notes_content_backfill.sql` (new migration)
  - `server/app.js` (`GET /api/leads/:id`)
  - `server/seed.js`
- **Fix implemented:**
  - Left `003_notes_content.sql` untouched and added `server/migrations/005_notes_content_backfill.sql`:
    `UPDATE notes SET content = body WHERE content IS NULL AND body IS NOT NULL;`
  - Updated `GET /api/leads/:id` to select `COALESCE(notes.content, notes.body) AS text`.
  - Updated `server/seed.js` to populate both `body` and `content` when inserting sample notes.
- **Regression test added:**
  - `test/leads.test.js`: `"migration backfills pre-existing note bodies into content without overwriting existing content"` — builds a database with `001`–`003` applied and a legacy note (`content = NULL`) plus an edited post-003 note (`content = 'Edited content'`), runs `migrate(db)`, and verifies both DB state and `GET /api/leads/:id` output.
- **Verification:**
  - Failed before the fix (`content` remained `null`); passes after the fix. Also ran `npm run migrate` on `data/lead-desk.db` and verified all 399 seeded notes now have `non_null_content: 399`.

---

## Issue 6: Duplicate leads and thank-you messages

- **Reported problem:** Some users receive duplicate thank-you messages, and duplicate leads appear in the list.
- **Investigation:**
  - Inspected `web/src/EnquiryForm.jsx`, `server/app.js` (`POST /api/leads`), `server/migrations/001_init.sql`, and `README.md` (noting mobile users on slow connections often tap Send more than once).
- **Actual root cause:**
  - `EnquiryForm.jsx` generated a `submission_id` UUID, but did not disable the Send button or guard against double-submission while a request was in flight.
  - On the server, `leads.submission_id` had no `UNIQUE` constraint/index, and `POST /api/leads` called `await mailer.send(...)` **before** inserting into `leads`. As a result, concurrent double-taps or retries both inserted rows and both sent thank-you emails before either insert occurred.
- **Files and code involved:**
  - `server/migrations/006_leads_unique_submission_id.sql` (new migration)
  - `server/app.js` (`POST /api/leads`)
  - `web/src/EnquiryForm.jsx` (`submit`, Send button)
- **Fix implemented:**
  - Added partial unique index `idx_leads_submission_id` on `leads(submission_id) WHERE submission_id IS NOT NULL` in `server/migrations/006_leads_unique_submission_id.sql` (allowing independent submissions when `submission_id` is omitted/`NULL`).
  - Updated `POST /api/leads` to normalize `submission_id` and insert first using `ON CONFLICT(submission_id) WHERE submission_id IS NOT NULL DO NOTHING`. When `result.changes === 0`, the handler looks up and returns the existing lead (`200 { id, duplicate: true }`) without sending another email; only newly inserted leads trigger `mailer.send(...)` and return `201`.
  - Updated `web/src/EnquiryForm.jsx` with a `submitting` state that guards `submit` and disables the Send button while the request is in flight.
- **Regression test added:**
  - `test/leads.test.js`: `"concurrent and repeated submissions with the same submission_id create one lead and one email"` — sends two concurrent `POST /api/leads` requests via `Promise.all` plus a sequential retry with the same `submission_id`, asserting 1 row in `leads`, 1 row in `outbox`, identical returned lead IDs, and normal behavior when `submission_id` is omitted.
- **Verification:**
  - Failed before the fix (duplicate rows and `201` on retry); passes after the fix.

---

## Note on Windows Test Command Compatibility

- Running `npm test` (`node --test test/`) on Windows with Node `v22.24.0` failed with `ERR_MODULE_NOT_FOUND` for `...\test` because Node 22 treated `test/` as a module path rather than a directory glob.
- Updated `"test"` in `package.json` to `"node --test \"test/*.test.js\""` so `npm test` runs all tests cleanly across Windows, macOS, and Linux.
