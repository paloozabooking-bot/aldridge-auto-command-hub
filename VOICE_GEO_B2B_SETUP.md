# Aldridge Auto's v34.0 — AI Voice Receptionist, AI Search (GEO/SEO) & B2B Growth Setup Guide

Everything runs directly inside `aldridge-auto-command-hub` on `https://aldridgeautosupply.com` (zero extra servers to host).

## 1. Activate AI Voice Receptionist (Replaces Samsung Call Assist)
1. **Twilio Number & Webhooks:**
   - In Twilio Console → Phone Numbers → your dedicated `(253)` number:
     - **A Call Comes In (POST):** `https://aldridgeautosupply.com/api/voice/twilio/incoming`
     - **Call Status Changes (POST):** `https://aldridgeautosupply.com/api/voice/twilio/status`
2. **Save Twilio Credentials:**
   - Paste `Account SID`, `Auth Token`, and `Twilio Phone Number` into **Staff Portal → Tab 6 (Business & API Settings Vault)** (or Render Environment Variables: `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_PHONE_NUMBER`, `VOICE_FORWARD_NUMBER=+12532454206`).
3. **Switch Galaxy S25 Ultra from Samsung Call Assist to Conditional Call Forwarding:**
   - Disable Samsung Call Assist / Bixby Text Call in Phone Settings.
   - Dial each code on your Galaxy S25 Ultra (replace `1253XXXXXXX` with your Twilio number — 1-click copy buttons are in **Tab 7**):
     - **When Unanswered:** `*61*1253XXXXXXX#`
     - **When Busy / Declined:** `*67*1253XXXXXXX#`
     - **When Unreachable:** `*62*1253XXXXXXX#`
     - **To Undo All Forwarding Anytime:** `##004#`
   - Calls you want to answer still ring your phone first; missed/declined calls route straight to the Aldridge Auto AI Receptionist, which checks live shelf inventory, texts callers direct links, logs tickets to Tab 5 CRM, and texts structured lead cards to `(253) 245-4206`.

## 2. AI Search (GEO) & Shopify Mirror
- Live automatically on `https://aldridgeautosupply.com` after Render deploy:
  - `/llms.txt`, `/llms-full.txt`, `/agents.md`, `/robots.txt`, `/sitemap.xml`
  - `/parts/<SKU>` (crawlable static fitment table + `Product`/`Car`/`mpn`/`UsedCondition` JSON-LD)
  - `/used-oem-auto-parts-tacoma-wa`, `/b2b-wholesale-auto-parts`, `/auto-repair-university-place-wa`, `/uhaul-university-place-wa`
- **Optional Shopify Co-Master Mirror (`aldridgesales.myshopify.com`):**
  - Open **Tab 7 → Launch Center** and use the 1-click copy buttons to drop `templates/agents.md.liquid` and `snippets/aldridge-product-geo-schema.liquid` into your Shopify theme.
- **Google Business Profile:**
  - Click **Copy GBP 25-Service + 7-Donor Post Kit** in **Tab 7** to paste verified categories (`Auto Repair Shop`, `Used Auto Parts Store`, `Truck Rental Agency`), 25 services/products, and weekly 7-donor posts.

## 3. Pierce & King County B2B Parts Growth Engine
- 22 verified local independent repair shops, Japanese/Toyota/Honda specialists, fleet yards, and collision centers are pre-loaded in **Tab 7**.
- Click **Match 7 Donors → Generate B2B Drafts** anytime new parts go live. All drafts are strictly approval-gated (`status = 'draft'`, never auto-sent).
- Download `tacoma_b2b_shops.csv` or `aldridge_carpart_ipro_feed.csv` (ready for Car-Part.com / iPro once WA DOL Motor Vehicle Wrecker endorsement is active).
