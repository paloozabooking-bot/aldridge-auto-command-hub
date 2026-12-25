# Shopify → eBay Sync + Manual-Lane Queue — Setup

## What this does

Shopify is the source of truth. When a Shopify product changes, this service
pushes the change out automatically — no browser, no copy-pasting:

- **eBay (API lane):** price changes, title changes, and description changes
  are revised on the matching live eBay listing. If a Shopify product is
  **archived**, its eBay listing is **ended**. Listings are matched by SKU
  (the SKU in each listing's "Custom label" field). The service **never
  creates** a new eBay listing — first listing is still a deliberate step.
- **OfferUp + Craigslist (manual lanes):** neither platform has an API for
  this account (OfferUp publishes no public developer API and bans
  third-party posting tools; its Shopify sync is only in the paid "OfferUp
  for Business" program, and Craigslist guest posts are managed through
  email links). So instead of syncing, every change to a SKU that has an
  OfferUp or Craigslist listing lands in a **persistent queue** —
  `data/manual-lane-queue.md` — where it stays open until a person works it
  and marks it done. Nothing in that queue expires or disappears on its
  own. **That queue is how OfferUp/Craigslist changes get worked off, in
  batches** (see "Working the manual-lane queue" below).

Until the eBay steps below are done, the service runs in **dry-run**: it
logs everything it *would* do and changes nothing on eBay. The manual-lane
queue works either way.

## Switch on the eBay lane (one-time, ~15 minutes)

### 1. Get a free eBay developer keyset

1. Go to **developer.ebay.com** and sign in with the eBay account
   (the one that owns **aldridge-auto-supply**).
2. Top menu: **Hi <name> → Application Keys** (under "My Account").
3. **Create a keyset** → choose **Production**. Name it anything
   (e.g. "Aldridge Sync").
4. You'll get two values: **App ID (Client ID)** and **Cert ID (Client
   Secret)**. Keep that page open.

### 2. Put the keys in Render

1. Go to **dashboard.render.com** → service **aldridge-autos-command-hub**
   → **Environment**.
2. Add these variables (they're already stubbed in `render.yaml`):
   - `EBAY_CLIENT_ID` = the App ID from step 1
   - `EBAY_CLIENT_SECRET` = the Cert ID from step 1
   - `EBAY_ENV` = `production`
   - `EBAY_SYNC_DRY_RUN` = `1` (leave it on for now)
3. Save. (The refresh token comes next.)

### 3. Grant the app access to your seller account (one click-through)

This produces the **refresh token** — the thing that lets the service act
as your seller account without your password.

1. In the developer portal, open your keyset → **User Tokens** →
   set up a redirect URL name (**RuName**) if it asks — any placeholder
   URL is fine (e.g. https://aldridgeautosupply.com); copy the RuName.
2. Build this link (replace the two placeholders) and open it in your
   browser, signed in as **aldridge-auto-supply**:

   ```
   https://auth.ebay.com/oauth2/authorize?client_id=<YOUR_APP_ID>&response_type=code&redirect_uri=<YOUR_RUNAME>&scope=https://api.ebay.com/oauth/api_scope/sell.inventory%20https://api.ebay.com/oauth/api_scope/sell.account
   ```

3. Click **Agree / Allow**. eBay redirects you to your placeholder URL —
   the address bar now contains `code=<A_LONG_CODE>`. Copy that code
   (it expires in ~5 minutes, so do the next step right away).
4. Trade the code for a refresh token. From any terminal:

   ```
   curl -s -X POST https://api.ebay.com/identity/v1/oauth2/token \
     -H "Content-Type: application/x-www-form-urlencoded" \
     -H "Authorization: Basic $(echo -n '<APP_ID>:<CERT_ID>' | base64)" \
     -d "grant_type=authorization_code&code=<THE_CODE>&redirect_uri=<YOUR_RUNAME>"
   ```

   The reply contains `"refresh_token": "..."`. Copy it.
   (If the code expired, just repeat from step 2 — it takes a minute.)

### 4. Paste the refresh token into Render

- `EBAY_REFRESH_TOKEN` = the token from step 3 → Save → let it redeploy.

### 5. Watch it dry-run, then go live

1. In Render → **Logs**, look for `[eBay Sync]` lines after a Shopify
   change: `[DRY-RUN] would REVISE ...` / `[DRY-RUN] would END ...`.
   Also check `data/manual-lane-queue.md` for queued OfferUp/Craigslist
   work appearing at the same time.
2. When the dry-run lines match what you actually changed in Shopify,
   set `EBAY_SYNC_DRY_RUN` = `0` in Render and save. It's live.
   From then on: edit in Shopify → eBay revises itself within ~15
   minutes (usually seconds, via the webhook); archive in Shopify →
   the eBay listing ends, and OfferUp/Craigslist delete tasks queue up.

**Notes**
- The refresh token lasts about **18 months**. When it expires, eBay
  changes stop and the logs show token errors — just redo step 3–4.
- Kill switch: `EBAY_SYNC_DISABLED=1` in Render turns the whole sync off.
- The SKU → listing mappings were seeded from the Dec 24 proliferation
  records (`data/ebay-listing-map-seed.json`, `data/manual-lane-seed.json`).
  If more listings are created by hand later, re-run
  `node scripts/seed-ebay-mapping.js` after updating the records.

## Working the manual-lane queue

Open work lives in **`data/manual-lane-queue.md`** (regenerated by the
service whenever it changes). Each task says: platform, SKU, what changed
(new price / new title / DELETE), and the listing URL where one is known.

Do the change on OfferUp (edit the post in place — edits don't use a post
slot; delete the post for DELETE tasks) or Craigslist (use the manage
link in the sales-Gmail email for that posting), then mark it done:

```
node scripts/manual-lane-queue.js list
node scripts/manual-lane-queue.js done <task-number>
```

A task only leaves the open queue when it's marked done (or when a
DELETE for the same listing supersedes a pending edit). That's on
purpose — manual-lane updates can't be forgotten, because the queue
never clears itself.

## Tests

```
node scripts/test-ebay-sync.js
```

Runs fully offline against a throwaway database: change detection,
dry-run pass, and the manual-lane queue (enqueue / merge / supersede /
mark-applied) — 27 checks.
