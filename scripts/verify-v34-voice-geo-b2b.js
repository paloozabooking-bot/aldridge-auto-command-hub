const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Always isolate test DB in a temporary directory — NEVER touch repo data/command_hub.db
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aldridge-v34-verify-'));
process.env.DATA_DIR = tmpDir;

const { server } = require('../src/server');
const { db } = require('../src/db');

const TINY_JPEG_DATA_URL =
  'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=';

async function main() {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;
  console.log(`[Verify v34.0] Running against isolated temp DATA_DIR=${tmpDir} on ${base}`);

  try {
    // 1. Verify /api/health v36.0 flags
    const healthRes = await fetch(`${base}/api/health`);
    assert.strictEqual(healthRes.status, 200);
    const health = await healthRes.json();
    assert.strictEqual(health.sw_version, 'v36.0');
    assert.strictEqual(health.universal_ruleset_version, 'v1.2');
    assert.strictEqual(health.ai_voice_receptionist_enabled, true);
    assert.strictEqual(health.b2b_growth_engine_enabled, true);
    console.log('  ✓ /api/health reports sw_version=v36.0 with Universal Ruleset v1.2, Voice, GEO & B2B enabled');

    // Seed 1 verified active OEM part from the 2010 Toyota Tundra donor (5TFHW5F12AX134337)
    const boot = await (await fetch(`${base}/api/bootstrap`)).json();
    const tundraDonor = boot.donors.find((d) => String(d.vin || '').toUpperCase() === '5TFHW5F12AX134337') || boot.donors[0];
    assert.ok(tundraDonor, 'Verified donor vehicle exists');

    const now = new Date().toISOString();
    db.prepare(`
      INSERT INTO inventory_items (
        sku, title, category, condition, brand, oem_part_number, hollander_number,
        donor_vehicle_id, verified_vin, fitment_years, fitment_make, fitment_model,
        price_we_pull, weight_lbs, length_in, width_in, height_in, shipping_class,
        quantity, status, photos_json, description, bin_location, security_mark_code,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      'ALD-V34-TUNDRA-HL',
      '2010 Toyota Tundra OEM Right Headlight Assembly',
      'Lighting & Lamps',
      'Used',
      'Toyota',
      '81110-0C051',
      '114-50234R',
      tundraDonor.id,
      '5TFHW5F12AX134337',
      '2010',
      'Toyota',
      'Tundra',
      280,
      12,
      22,
      14,
      12,
      'parcel_calculated',
      1,
      'active',
      JSON.stringify(['/assets/oem-parts.jpg']),
      'Tested OEM right headlight assembly pulled from verified 2010 Toyota Tundra.',
      'A-12',
      'SEC-V34TND',
      now,
      now
    );
    const dakotaDonor = boot.donors.find((d) => String(d.vin || '').toUpperCase() === '1D7HE48K56S679400') || boot.donors[0];
    db.prepare(`
      INSERT INTO inventory_items (
        sku, title, category, condition, brand, oem_part_number, hollander_number,
        donor_vehicle_id, verified_vin, fitment_years, fitment_make, fitment_model,
        price_we_pull, weight_lbs, length_in, width_in, height_in, shipping_class,
        quantity, status, photos_json, description, bin_location, security_mark_code,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      'ALD-V34-DAKOTA-ENG',
      '2006 Dodge Dakota 4.7L V8 OEM Engine Assembly',
      'Engines & Drivetrain',
      'Used',
      'Dodge',
      '53021800AB',
      '300-06234',
      dakotaDonor.id,
      '1D7HE48K56S679400',
      '2006',
      'Dodge',
      'Dakota',
      1650,
      380,
      36,
      30,
      32,
      'local_pickup_only',
      1,
      'active',
      JSON.stringify(['/assets/oem-parts.jpg']),
      'Tested OEM engine assembly from verified 2006 Dodge Dakota.',
      'BAY-1',
      'SEC-V34DAK',
      now,
      now
    );
    console.log('  ✓ Seeded verified 2010 Toyota Tundra headlight + 2006 Dodge Dakota engine SKUs');

    // 2. Test AI Voice Receptionist: Realistic Caller Scenarios + Twilio TwiML Webhooks
    const incomingRes = await fetch(`${base}/api/voice/twilio/incoming`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ CallSid: 'CA_TEST_INCOMING_1', From: '+12535550101' }).toString()
    });
    assert.strictEqual(incomingRes.status, 200);
    const incomingXml = await incomingRes.text();
    assert.ok(incomingXml.includes('<Gather') && incomingXml.includes('/api/voice/twilio/turn'), 'Incoming Twilio webhook returns valid TwiML <Gather>');

    const scenarios = [
      {
        name: 'OEM Part Lookup (Live Shelf Match)',
        payload: { caller_name: 'Mike', caller_phone: '(253) 555-0111', utterance: 'Do you have a 2010 Toyota Tundra headlight in stock?' },
        expectDept: 'parts',
        assertFn: (res) => {
          assert.ok(res.matched_parts.length >= 1 && res.matched_parts[0].sku === 'ALD-V34-TUNDRA-HL', 'Matched live Tundra headlight SKU');
          assert.ok(res.spoken_reply.includes('$280.00'), 'Quotes exact live shelf price');
          assert.ok(res.caller_sms_preview.includes('/parts/ALD-V34-TUNDRA-HL'), 'Caller SMS includes direct part URL');
          assert.ok(res.spoken_reply.includes('253-245-4206') && res.spoken_reply.includes('press zero'), 'Offers text/app/press-0 skip');
        }
      },
      {
        name: 'Wrong Model / Part Negative Match (2005 Dodge Durango Transmission must NOT return 2006 Dodge Dakota Engine)',
        payload: { caller_name: 'Chris', caller_phone: '(253) 555-0116', utterance: 'I am looking for a 2005 Dodge Durango transmission' },
        expectDept: 'parts',
        assertFn: (res) => {
          assert.strictEqual(res.matched_parts.length, 0, 'Durango transmission must NOT match Dakota engine');
          assert.ok(/don't have/i.test(res.spoken_reply) && /wholesale/i.test(res.spoken_reply), 'Honestly states not on shelf and offers wholesale sourcing');
          assert.ok(res.spoken_reply.includes('aldridgeautosupply.com') && res.spoken_reply.includes('press zero'), 'Offers app and press-0 skip');
        }
      },
      {
        name: 'B2B Shop Bulk Inquiry',
        payload: { caller_name: 'TSL Auto', caller_phone: '(253) 555-0112', utterance: 'We are a local repair shop looking for wholesale B2B pricing on a 2010 Toyota Tundra headlight.' },
        expectDept: 'b2b',
        assertFn: (res) => {
          assert.ok(res.spoken_reply.includes('$210.00') || res.spoken_reply.includes('25%'), 'Quotes B2B Shop Pro 25% wholesale tier ($210.00)');
          assert.ok(res.caller_sms_preview.includes('/b2b-wholesale-auto-parts'), 'Caller SMS links B2B portal');
        }
      },
      {
        name: 'Service & Repair Quote',
        payload: { caller_name: 'Sarah', caller_phone: '(253) 555-0113', utterance: 'My 2012 Honda CR-V check engine light is on, how much is a diagnostic and repair?' },
        expectDept: 'repair',
        assertFn: (res) => {
          assert.ok(res.spoken_reply.includes('$174.99'), 'Quotes verified $174.99/hr labor rate');
          assert.ok(/check engine/i.test(res.spoken_reply) && /book/i.test(res.spoken_reply), 'Offers bay appointment booking');
          assert.ok(res.caller_sms_preview.includes('/auto-repair-university-place-wa'), 'Caller SMS links repair page');
        }
      },
      {
        name: 'U-Haul #046117 Rental',
        payload: { caller_name: 'Devon', caller_phone: '(253) 555-0114', utterance: 'Do you have a U-Haul moving truck available and what are drop off hours?' },
        expectDept: 'uhaul',
        assertFn: (res) => {
          assert.strictEqual(res.matched_parts.length, 0, 'U-Haul call must NEVER return parts');
          assert.ok(res.spoken_reply.includes('046117') && !res.spoken_reply.includes('253-948-3487'), 'Cites U-Haul #046117 without 253-948-3487 call loop');
          assert.ok(res.caller_sms_preview.includes('uhaul.com'), 'Caller SMS links official U-Haul booking page');
        }
      },
      {
        name: 'Digital Vehicle Inspection ($99.99 locked)',
        payload: { caller_name: 'Kim', caller_phone: '(253) 555-0117', utterance: 'How much is a pre-purchase vehicle inspection for my 2010 Toyota RAV4?' },
        expectDept: 'repair',
        assertFn: (res) => {
          assert.ok(res.spoken_reply.includes('$99.99'), 'Quotes locked $99.99 inspection price');
          assert.ok(!res.spoken_reply.includes('$89.99') && !res.spoken_reply.includes('$100'), 'Never quotes old $89.99 or $100 inspection price');
        }
      },
      {
        name: 'Estate RV Inquiry (2018 DRV Mobile Suites $59,990 standalone — 2014 F-450 SOLD)',
        payload: { caller_name: 'Greg', caller_phone: '(253) 555-0115', utterance: 'Calling about the 2018 DRV Mobile Suites fifth wheel RV and Ford F-450.' },
        expectDept: 'sales',
        assertFn: (res) => {
          assert.ok(res.spoken_reply.includes('$59,990') && /sold/i.test(res.spoken_reply) && !res.spoken_reply.includes('$99,990'), 'Quotes $59,990 firm standalone RV and notes 2014 F-450 is sold');
          assert.ok(res.owner_sms_lead_card.includes('DEPT: SALES'), 'Owner SMS card flags SALES lead');
        }
      }
    ];

    for (const sc of scenarios) {
      const simRes = await fetch(`${base}/api/voice/simulate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(sc.payload)
      });
      assert.strictEqual(simRes.status, 200, `${sc.name} returned 200`);
      const data = await simRes.json();
      assert.strictEqual(data.department, sc.expectDept, `${sc.name} routed to ${sc.expectDept}`);
      assert.ok(data.inquiry_ticket && data.inquiry_ticket.startsWith('AI-'), `${sc.name} logged CRM inquiry ticket`);
      sc.assertFn(data);
    }

    // Multi-turn ZERO-CIRCLE Finality Test 1: Repair -> Vehicle/Issue -> Day/Time -> REAL SQLite Appointment + <Hangup />
    const repT1 = await (await fetch(`${base}/api/voice/simulate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ call_sid: 'SIM-REPAIR-FLOW', caller_phone: '(253) 555-0121', utterance: 'Repair' })
    })).json();
    assert.strictEqual(repT1.funnel_stage, 'repair_ask_details');
    assert.strictEqual(repT1.should_end, false);

    const repT2 = await (await fetch(`${base}/api/voice/simulate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ call_sid: 'SIM-REPAIR-FLOW', caller_phone: '(253) 555-0121', utterance: 'My 2010 Toyota Tundra brakes are squeaking' })
    })).json();
    assert.strictEqual(repT2.funnel_stage, 'repair_ask_slot');
    assert.ok(repT2.spoken_reply.includes('$249'), 'Repair Turn 2 quotes real $249 Brake Service Package');
    assert.ok(!/book a bay/i.test(repT2.spoken_reply), 'Repair Turn 2 NEVER says banned phrase "book a bay"');
    assert.ok(/schedule|calendar|appointment/i.test(repT2.spoken_reply), 'Repair Turn 2 explicitly offers calendar-linked repair appointment booking');

    const repT3 = await (await fetch(`${base}/api/voice/simulate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ call_sid: 'SIM-REPAIR-FLOW', caller_phone: '(253) 555-0121', utterance: 'Tom, tomorrow at 2 PM' })
    })).json();
    assert.strictEqual(repT3.funnel_stage, 'repair_booked');
    assert.strictEqual(repT3.should_end, true);
    assert.ok(repT3.booking_code && repT3.booking_code.startsWith('APT-'), 'Real appointment booking_code generated');
    assert.ok(repT3.twiml_preview.includes('<Hangup />') && !repT3.twiml_preview.includes('<Gather'), 'Final repair booking hangs up cleanly without looping');
    const apptRow = db.prepare('SELECT * FROM appointments WHERE booking_code = ?').get(repT3.booking_code);
    assert.ok(apptRow && apptRow.appointment_type === 'repair', 'Real repair appointment persisted in SQLite appointments table');

    // Multi-turn Test 1B: Component Repair Funnel Lock (Repair -> "alternator died" must stay in repair, quote book labor, NEVER hijack to parts)
    const altT1 = await (await fetch(`${base}/api/voice/simulate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ call_sid: 'SIM-REPAIR-ALT', caller_phone: '(253) 555-0124', utterance: 'Repair' })
    })).json();
    assert.strictEqual(altT1.department, 'repair');
    const altT2 = await (await fetch(`${base}/api/voice/simulate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ call_sid: 'SIM-REPAIR-ALT', caller_phone: '(253) 555-0124', utterance: 'My 2010 Toyota Tundra alternator died' })
    })).json();
    assert.strictEqual(altT2.department, 'repair', 'Saying alternator inside Repair must stay locked in repair');
    assert.strictEqual(altT2.funnel_stage, 'repair_ask_slot');
    assert.ok(altT2.spoken_reply.includes('$174.99') && /hours/i.test(altT2.spoken_reply), 'Quotes real book-time labor for alternator repair');
    const altT3 = await (await fetch(`${base}/api/voice/simulate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ call_sid: 'SIM-REPAIR-ALT', caller_phone: '(253) 555-0124', utterance: 'No thanks' })
    })).json();
    assert.strictEqual(altT3.funnel_stage, 'repair_declined');
    assert.strictEqual(altT3.should_end, true);
    assert.strictEqual(altT3.booking_code, '', 'Polite decline does not create a fake appointment');
    assert.ok(altT3.twiml_preview.includes('<Hangup />'));

    // Multi-turn ZERO-CIRCLE Finality Test 2: Parts -> Tundra Headlight -> Install Labor Quoted -> Install Booking + <Hangup />
    const partT1 = await (await fetch(`${base}/api/voice/simulate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ call_sid: 'SIM-PARTS-FLOW', caller_phone: '(253) 555-0122', utterance: '2010 Toyota Tundra headlight' })
    })).json();
    assert.strictEqual(partT1.funnel_stage, 'parts_confirm_hold');
    assert.ok(partT1.spoken_reply.includes('$280.00') && /install/i.test(partT1.spoken_reply) && /labor/i.test(partT1.spoken_reply), 'Parts counter quotes live shelf price + bay install labor');
    const partT2 = await (await fetch(`${base}/api/voice/simulate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ call_sid: 'SIM-PARTS-FLOW', caller_phone: '(253) 555-0122', utterance: 'Dave, install tomorrow at 3 PM' })
    })).json();
    assert.strictEqual(partT2.department, 'parts', 'Saying install inside parts_confirm_hold stays in parts funnel');
    assert.strictEqual(partT2.funnel_stage, 'parts_finalized');
    assert.strictEqual(partT2.should_end, true);
    assert.ok(partT2.booking_code.startsWith('APT-') && partT2.twiml_preview.includes('<Hangup />'));

    // Multi-turn Test 2B: Non-shelf Part -> Install Labor Quoted -> Confirm Wholesale Sourcing -> Persisted in part_sourcing_requests!
    const srcT1 = await (await fetch(`${base}/api/voice/simulate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ call_sid: 'SIM-SOURCING-FLOW', caller_phone: '(253) 555-0125', utterance: '2005 Dodge Durango transmission' })
    })).json();
    assert.strictEqual(srcT1.funnel_stage, 'parts_offer_sourcing');
    assert.strictEqual(srcT1.matched_parts.length, 0);
    assert.ok(/book labor/i.test(srcT1.spoken_reply) && /AutoZone/i.test(srcT1.spoken_reply), 'Non-shelf transmission quotes estimated book labor & ordered supplier hierarchy');
    const srcT2 = await (await fetch(`${base}/api/voice/simulate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ call_sid: 'SIM-SOURCING-FLOW', caller_phone: '(253) 555-0125', utterance: 'Mark, yes please' })
    })).json();
    assert.strictEqual(srcT2.funnel_stage, 'parts_sourcing_logged');
    assert.strictEqual(srcT2.should_end, true);
    assert.ok(srcT2.booking_code.startsWith('APT-') && srcT2.twiml_preview.includes('<Hangup />'));
    const srcRow = db.prepare("SELECT * FROM part_sourcing_requests WHERE symptom_category = 'ai_voice_sourcing'").get();
    assert.ok(srcRow && /durango/i.test(srcRow.part_query || ''), 'Wholesale sourcing lead persisted in part_sourcing_requests table');

    // Multi-turn ZERO-CIRCLE Finality Test 3: U-Haul -> 15 foot truck Saturday -> Logged Reservation + <Hangup />
    const uhT1 = await (await fetch(`${base}/api/voice/simulate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ call_sid: 'SIM-UHAUL-FLOW', caller_phone: '(253) 555-0123', utterance: 'U-Haul' })
    })).json();
    assert.strictEqual(uhT1.funnel_stage, 'uhaul_ask_details');
    assert.strictEqual(uhT1.matched_parts.length, 0);
    const uhT2 = await (await fetch(`${base}/api/voice/simulate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ call_sid: 'SIM-UHAUL-FLOW', caller_phone: '(253) 555-0123', utterance: 'Alex, 15 foot truck this Saturday' })
    })).json();
    assert.strictEqual(uhT2.funnel_stage, 'uhaul_booked');
    assert.strictEqual(uhT2.should_end, true);
    assert.strictEqual(uhT2.matched_parts.length, 0);
    assert.ok(uhT2.booking_code.startsWith('APT-') && uhT2.twiml_preview.includes('<Hangup />'));

    const vmRes = await fetch(`${base}/api/voice/twilio/voicemail`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        CallSid: 'CA_TEST_INCOMING_1',
        From: '+12535550101',
        RecordingUrl: 'https://api.twilio.com/recordings/RE123',
        TranscriptionText: 'Need a quote on 2004 4Runner front brakes.'
      }).toString()
    });
    assert.strictEqual(vmRes.status, 200);
    const voiceCalls = await (await fetch(`${base}/api/voice/calls`)).json();
    assert.ok(voiceCalls.calls.length >= 6, 'All simulated & Twilio calls persisted in voice_call_logs');
    console.log('  ✓ AI Voice Receptionist verified across all 5 departments + Twilio TwiML + Voicemail + CRM logging');

    // 3. Test AI Search (GEO) & Machine-Readable SEO Pages
    const robots = await (await fetch(`${base}/robots.txt`)).text();
    assert.ok(robots.includes('OAI-SearchBot') && robots.includes('PerplexityBot') && robots.includes('/sitemap.xml'));

    const llms = await (await fetch(`${base}/llms.txt`)).text();
    assert.ok(llms.includes('5115 66th St W, Bldg B'), 'llms.txt uses verified Bldg B address');
    assert.ok(llms.includes('Mon–Fri 12:00 PM – 6:00 PM'), 'llms.txt uses verified unified hours');
    assert.ok(llms.includes('5TFHW5F12AX134337'), 'llms.txt lists verified donor VIN');
    assert.ok(!/Chevy Equinox|Subaru Outback|11566 19th|aabcas\.com|drive\.google\.com/i.test(llms), 'Zero stale/extinct/forbidden strings in llms.txt');

    const llmsFull = await (await fetch(`${base}/llms-full.txt`)).text();
    assert.ok(llmsFull.includes('ALD-V34-TUNDRA-HL') && llmsFull.includes('81110-0C051'), 'llms-full.txt exposes live SKU & MPN');

    const agentsMd = await (await fetch(`${base}/agents.md`)).text();
    assert.ok(agentsMd.includes('/b2b-wholesale-auto-parts') && agentsMd.includes('/api/parts-aggregator/search'));

    const partHtml = await (await fetch(`${base}/parts/ALD-V34-TUNDRA-HL`)).text();
    assert.ok(partHtml.includes('"@type": "Product"') && partHtml.includes('isAccessoryOrSparePartFor') && partHtml.includes('81110-0C051'));
    assert.ok(!/drive\.google\.com|\.qr\.png/i.test(partHtml), 'Zero Drive URLs or QR leaks on SSR part page');

    for (const slug of ['/used-oem-auto-parts-tacoma-wa', '/b2b-wholesale-auto-parts', '/auto-repair-university-place-wa', '/uhaul-university-place-wa', '/pages/b2b-wholesale-auto-parts']) {
      const r = await fetch(`${base}${slug}`);
      assert.strictEqual(r.status, 200, `${slug} returns 200`);
      const html = await r.text();
      assert.ok(html.includes('application/ld+json') && html.includes('FAQPage'), `${slug} emits FAQPage JSON-LD`);
    }

    const privacyRes = await fetch(`${base}/privacy-policy`);
    assert.strictEqual(privacyRes.status, 200, '/privacy-policy returns 200');
    const privacyHtml = await privacyRes.text();
    assert.ok(/No mobile information will be shared with third parties/i.test(privacyHtml) && privacyHtml.includes('(253) 245-4206'), '/privacy-policy contains mandatory TCR SMS opt-in non-sharing clause');

    const termsRes = await fetch(`${base}/terms-and-conditions`);
    assert.strictEqual(termsRes.status, 200, '/terms-and-conditions returns 200');
    const termsHtml = await termsRes.text();
    assert.ok(termsHtml.includes('STOP') && termsHtml.includes('HELP') && termsHtml.includes('$99.99'), '/terms-and-conditions contains STOP/HELP disclosures and $99.99 inspection');

    const sitemap = await (await fetch(`${base}/sitemap.xml`)).text();
    assert.ok(sitemap.includes('/b2b-wholesale-auto-parts') && sitemap.includes('/parts/ALD-V34-TUNDRA-HL') && sitemap.includes('/privacy-policy') && sitemap.includes('/terms-and-conditions'));

    const shopBundle = await (await fetch(`${base}/api/seo/shopify-bundle`)).json();
    assert.ok(shopBundle.bundle.files['templates/agents.md.liquid'].includes('aldridgesales.myshopify.com'));
    const gbpKit = await (await fetch(`${base}/api/seo/gbp-kit`)).json();
    assert.strictEqual(gbpKit.kit.services_and_products_25.length, 25);
    assert.strictEqual(gbpKit.kit.weekly_donor_posts.length, 7);
    console.log('  ✓ GEO/SEO Engine (/robots.txt, /llms.txt, /llms-full.txt, /agents.md, /parts/:sku, 4 SSR pages, Shopify bundle, 25-service GBP kit) verified');

    // 4. Test B2B Parts Acquisition & Pierce/King County Shop Pipeline
    const b2bList = await (await fetch(`${base}/api/b2b/prospects`)).json();
    assert.ok(b2bList.prospects.length >= 20, `Seeded ${b2bList.prospects.length} real Pierce & King County shops`);

    const genDrafts = await (await fetch(`${base}/api/b2b/generate-drafts`, { method: 'POST', body: '{}' })).json();
    assert.strictEqual(genDrafts.approval_required, true);
    assert.ok(genDrafts.generated_count >= 20, 'Generated approval-gated B2B drafts for all shops');
    assert.strictEqual(genDrafts.drafts[0].status, 'draft', 'Drafts strictly default to draft (never auto-sent)');

    const applyRes = await fetch(`${base}/api/b2b/wholesale-apply`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        shop_name: 'Pierce County Collision Test',
        contact_name: 'Alex',
        phone: '(253) 555-0192',
        email: 'parts@pccollision.example',
        category: 'collision_body',
        notes: 'Need 2010 Tundra & 4Runner body panels regularly'
      })
    });
    assert.strictEqual(applyRes.status, 201);
    const applyData = await applyRes.json();
    assert.ok(applyData.ticket_number.startsWith('B2B-'), 'B2B signup creates inquiry ticket');

    const shopsCsv = await (await fetch(`${base}/api/b2b/shops.csv`)).text();
    assert.ok(shopsCsv.includes('TSL Automotive Specialists LLC') && shopsCsv.includes('Center Collision'));

    const carPartCsv = await (await fetch(`${base}/api/b2b/carpart-ipro-feed.csv`)).text();
    assert.ok(carPartCsv.includes('ALD-V34-TUNDRA-HL') && carPartCsv.includes('210.00'), 'Car-Part / iPro CSV exports active SKU with retail & B2B pricing');
    console.log('  ✓ B2B Parts Growth Engine (22 verified shops, donor-to-shop drafts, wholesale portal signup, CSV & Car-Part/iPro feeds) verified');

    console.log('\nALL v34.0 CHECKS PASSED!');
  } finally {
    server.close();
    try { db.close(); } catch (_) {}
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('[Verify v34.0 FAILED]', err);
  process.exit(1);
});
