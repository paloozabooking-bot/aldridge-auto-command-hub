#!/usr/bin/env node
/**
 * Isolated End-to-End Verification: Staff Portal Alerts, Owner Email Dispatch,
 * Submitted Timestamps & >7-Day Stale SLA Flags (for /review + Go-fer Daily Briefing).
 *
 * Uses a disposable temp DATA_DIR + local loopback mock email webhook — NEVER
 * touches repo data/command_hub.db and NEVER sends external emails or SMS!
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const assert = require('assert');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aldridge-staff-alerts-'));
process.env.DATA_DIR = tmpDir;
process.env.PORT = '0';

// Clear any inherited outbound email keys so ONLY our local mock webhook receives payloads
delete process.env.RESEND_API_KEY;
delete process.env.SENDGRID_API_KEY;
delete process.env.SMTP_HOST;
delete process.env.SMTP_USER;
delete process.env.SMTP_PASS;

async function run() {
  // 1. Start local mock owner-email webhook receiver
  const capturedEmails = [];
  const mockEmailServer = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      try { capturedEmails.push(JSON.parse(body)); } catch (_) {}
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
  });
  await new Promise((resolve) => mockEmailServer.listen(0, '127.0.0.1', resolve));
  const mockPort = mockEmailServer.address().port;
  process.env.OWNER_EMAIL_WEBHOOK_URL = `http://127.0.0.1:${mockPort}/send-email`;

  const { db } = require('../src/db');
  const { server } = require('../src/server');
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  console.log(`[Verify Staff Alerts] Running E2E against isolated DATA_DIR=${tmpDir} on ${base}`);

  try {
    // 1. Verify seeded APT-8421 and INQ-3019 were NOT deleted or closed, and carry submitted timestamps
    const boot0 = await (await fetch(`${base}/api/bootstrap`)).json();
    const apt8421 = boot0.appointments.find((a) => a.booking_code === 'APT-8421');
    const inq3019 = boot0.inquiries.find((i) => i.ticket_number === 'INQ-3019');
    assert.ok(apt8421 && apt8421.status === 'pending_approval', 'APT-8421 must remain untouched & pending_approval');
    assert.ok(inq3019 && inq3019.status === 'open', 'INQ-3019 must remain untouched & open');
    assert.ok(apt8421.submitted_at && apt8421.submitted_display, 'APT-8421 must expose submitted_at + submitted_display');
    assert.ok(inq3019.submitted_at && inq3019.submitted_display, 'INQ-3019 must expose submitted_at + submitted_display');
    assert.strictEqual(apt8421.is_seeded_demo, true);
    assert.strictEqual(inq3019.is_seeded_demo, true);
    console.log('  ✓ Seeded APT-8421 & INQ-3019 preserved untouched with submitted timestamps');

    // 2. Create a new We Pull + Shop Install approval request via POST /api/appointments
    const aptRes = await fetch(`${base}/api/appointments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        customer_name: 'Jordan Rivera',
        customer_email: 'jordan@example.test',
        customer_phone: '(253) 555-0177',
        appointment_type: 'we_pull_and_install',
        service_category: 'We Pull + Shop Install (Alternator)',
        vehicle_vin: '5TFHW5F12AX134337',
        vehicle_ymm: '2010 Toyota Tundra 5.7L',
        linked_sku: 'ALD-10TOY-ALT-001',
        preferred_date: '2026-12-15',
        preferred_time: '2:00 PM',
        booking_mode: 'staff_approval',
        customer_notes: 'Need labor quote before pulling.'
      })
    });
    assert.strictEqual(aptRes.status, 201);
    const aptJson = await aptRes.json();
    assert.ok(aptJson.submitted_at && aptJson.submitted_display, 'New appointment includes submitted_at & submitted_display');
    assert.strictEqual(aptJson.is_stale, false, 'Fresh appointment is not stale');
    assert.ok(aptJson.alert && aptJson.alert.email_recipient === 'paloozasaleslistings@gmail.com', 'Owner alert targets paloozasaleslistings@gmail.com');
    assert.strictEqual(aptJson.alert.email_status, 'sent_webhook', 'Owner email dispatched via transport');

    // 3. Create a new VIN fitment inquiry via POST /api/inquiries
    const inqRes = await fetch(`${base}/api/inquiries`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        customer_name: 'Taylor Kim',
        customer_email: 'taylor@example.test',
        customer_phone: '(253) 555-0188',
        pillar: 'parts',
        subject: 'VIN Fitment Check for 2010 Tundra Headlight',
        message: 'Does this fit my CrewMax SR5?',
        related_sku: 'ALD-10TOY-HDL-001',
        vehicle_vin: '5TFHW5F12AX134337'
      })
    });
    assert.strictEqual(inqRes.status, 201);
    const inqJson = await inqRes.json();
    assert.ok(inqJson.inquiry && inqJson.inquiry.submitted_at && inqJson.inquiry.submitted_display);
    assert.strictEqual(inqJson.inquiry.is_stale, false);
    assert.ok(inqJson.alert && inqJson.alert.email_recipient === 'paloozasaleslistings@gmail.com');
    assert.strictEqual(inqJson.alert.email_status, 'sent_webhook');

    // Verify both emails landed at paloozasaleslistings@gmail.com
    assert.strictEqual(capturedEmails.length, 2, 'Both new approval and new inquiry must dispatch owner email');
    assert.ok(capturedEmails.every((e) => e.to === 'paloozasaleslistings@gmail.com'), 'All owner emails addressed to paloozasaleslistings@gmail.com');
    assert.ok(capturedEmails[0].subject.includes(aptJson.booking_code), 'Approval email subject contains booking code');
    assert.ok(capturedEmails[1].subject.includes(inqJson.ticket_number), 'Inquiry email subject contains ticket number');
    console.log('  ✓ New approval & inquiry fire immediate owner emails (-> paloozasaleslistings@gmail.com) + in-portal alerts');

    // 4. Backdate the two new test records by 9 days to verify >7-day STALE SLA flag across /api/bootstrap, /api/briefing/inbox, /api/staff/alerts, and /api/health
    const nineDaysAgo = new Date(Date.now() - 9 * 24 * 60 * 60 * 1000).toISOString();
    db.prepare('UPDATE appointments SET created_at = ? WHERE id = ?').run(nineDaysAgo, aptJson.id);
    db.prepare('UPDATE inquiries SET created_at = ? WHERE id = ?').run(nineDaysAgo, inqJson.inquiry.id);

    const briefing = await (await fetch(`${base}/api/briefing/inbox`)).json();
    assert.strictEqual(briefing.ok, true);
    assert.strictEqual(briefing.owner_alert_email, 'paloozasaleslistings@gmail.com');
    assert.strictEqual(briefing.stale_threshold_days, 7);
    assert.ok(briefing.stale_approvals.some((a) => a.booking_code === aptJson.booking_code && a.is_stale && a.age_days >= 8.9), '9-day pending approval flagged STALE in /api/briefing/inbox');
    assert.ok(briefing.stale_inquiries.some((i) => i.ticket_number === inqJson.ticket_number && i.is_stale && i.age_days >= 8.9), '9-day open inquiry flagged STALE in /api/briefing/inbox');
    assert.ok(briefing.total_stale_count >= 2 && briefing.unread_alerts_count >= 2);

    const health = await (await fetch(`${base}/api/health`)).json();
    assert.ok(health.inbox_alert_summary, '/api/health exposes inbox_alert_summary for Go-fer');
    assert.strictEqual(health.inbox_alert_summary.owner_alert_email, 'paloozasaleslistings@gmail.com');
    assert.ok(health.inbox_alert_summary.total_stale_count >= 2, '/api/health reports stale count >= 2');
    assert.ok(health.inbox_alert_summary.unread_alerts_count >= 2, '/api/health reports unread alerts count >= 2');

    const boot1 = await (await fetch(`${base}/api/bootstrap`)).json();
    assert.ok(boot1.appointments.find((a) => a.id === aptJson.id).is_stale === true, '/api/bootstrap flags stale appointment');
    assert.ok(boot1.inquiries.find((i) => i.id === inqJson.inquiry.id).is_stale === true, '/api/bootstrap flags stale inquiry');
    assert.ok(boot1.staffInboxAlerts && boot1.staffInboxAlerts.total_stale_count >= 2);
    console.log('  ✓ >7-day STALE SLA flag verified across /api/bootstrap, /api/briefing/inbox, /api/staff/alerts & /api/health');

    // 5. Action both records -> clears STALE flag, sets actioned_at, and auto-acknowledges in-portal alerts!
    const updApt = await (await fetch(`${base}/api/appointments/${aptJson.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'approved', assigned_bay: 'Bay 2' })
    })).json();
    assert.strictEqual(updApt.is_stale, false, 'Approved appointment is no longer stale');
    assert.ok(updApt.actioned_at, 'Approved appointment records actioned_at');

    const updInq = await (await fetch(`${base}/api/inquiries/${inqJson.inquiry.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'replied', staff_reply: 'Yes, confirmed fitment for your 2010 Tundra.' })
    })).json();
    assert.strictEqual(updInq.inquiry.is_stale, false, 'Replied inquiry is no longer stale');
    assert.ok(updInq.inquiry.actioned_at, 'Replied inquiry records actioned_at');

    const briefingAfter = await (await fetch(`${base}/api/staff/alerts`)).json();
    assert.strictEqual(briefingAfter.stale_approvals.some((a) => a.booking_code === aptJson.booking_code), false);
    assert.strictEqual(briefingAfter.stale_inquiries.some((i) => i.ticket_number === inqJson.ticket_number), false);
    assert.strictEqual(briefingAfter.unread_alerts_count, 0, 'Actioning both records auto-acknowledges their in-portal alerts');
    console.log('  ✓ Approving / replying clears stale flag, sets actioned_at, and auto-acknowledges alerts');

    console.log('\n✅ ALL STAFF PORTAL ALERTS + OWNER EMAIL + TIMESTAMPS + 7-DAY STALE SLA CHECKS PASSED 100%!');
  } finally {
    server.close();
    mockEmailServer.close();
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
  }
}

run().catch((err) => {
  console.error('❌ Verification failed:', err);
  process.exit(1);
});
