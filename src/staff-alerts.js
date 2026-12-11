/**
 * Staff Portal Inquiry & Approval Alerting, Timestamps & 7-Day Stale SLA Engine
 * ==============================================================================
 * Guarantees that NO website "We Pull + Shop Install" appointment, booking,
 * or parts/VIN fitment inquiry ever enters /review unseen:
 *   1. Persists an in-portal alert in SQLite `staff_portal_alerts` immediately.
 *   2. Dispatches an owner email alert to Chris (default: paloozasaleslistings@gmail.com)
 *      via whichever transport is configured (Resend API, SendGrid API, native TLS SMTP,
 *      or configured email webhook), logging exact delivery status without ever blocking
 *      the customer's HTTP response.
 *   3. Enriches every appointment & inquiry with canonical `submitted_at`, human-readable
 *      Pacific Time `submitted_display`, `age_days`, `is_unactioned`, and `is_stale` (>7 days
 *      with no reply/action) for BOTH the Staff Portal UI and Go-fer's daily briefing.
 *
 * Standing Guardrail: NEVER auto-deletes or auto-closes existing records (including
 * seeded APT-8421 / INQ-3019). Any purge requires Chris's explicit go-ahead.
 */

const tls = require('node:tls');
const net = require('node:net');
const { db, getSettings, logSync } = require('./db');

const DEFAULT_OWNER_ALERT_EMAIL = 'paloozasaleslistings@gmail.com';
const STALE_THRESHOLD_DAYS = 7;
const STALE_THRESHOLD_MS = STALE_THRESHOLD_DAYS * 24 * 60 * 60 * 1000;

/* ==================== ADDITIVE SQLITE MIGRATIONS ==================== */
db.exec(`
  CREATE TABLE IF NOT EXISTS staff_portal_alerts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    alert_code TEXT UNIQUE NOT NULL,
    kind TEXT NOT NULL,
    record_table TEXT NOT NULL,
    record_id INTEGER,
    record_code TEXT NOT NULL,
    title TEXT NOT NULL,
    summary TEXT NOT NULL DEFAULT '',
    customer_name TEXT DEFAULT '',
    customer_contact TEXT DEFAULT '',
    target_tab TEXT NOT NULL DEFAULT 'staff-approvals',
    email_recipient TEXT NOT NULL DEFAULT 'paloozasaleslistings@gmail.com',
    email_status TEXT NOT NULL DEFAULT 'pending',
    email_provider TEXT DEFAULT '',
    email_error TEXT DEFAULT '',
    acknowledged INTEGER NOT NULL DEFAULT 0,
    acknowledged_at TEXT DEFAULT '',
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_staff_alerts_ack_created ON staff_portal_alerts(acknowledged, created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_staff_alerts_record ON staff_portal_alerts(record_table, record_code);
`);

function ensureColumn(tableName, colName, colDef) {
  try {
    const cols = db.prepare(`PRAGMA table_info(${tableName})`).all().map((c) => c.name);
    if (!cols.includes(colName)) {
      db.exec(`ALTER TABLE ${tableName} ADD COLUMN ${colName} ${colDef}`);
    }
  } catch (_) {}
}

ensureColumn('appointments', 'actioned_at', "TEXT DEFAULT ''");
ensureColumn('inquiries', 'actioned_at', "TEXT DEFAULT ''");

/* ==================== TIMESTAMP & 7-DAY STALE SLA HELPERS ==================== */

function formatPacificTimestamp(isoString) {
  const raw = String(isoString || '').trim();
  if (!raw) return 'Unknown';
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) return raw;
  try {
    return new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/Los_Angeles',
      year: 'numeric',
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
      timeZoneName: 'short'
    }).format(d);
  } catch (_) {
    return d.toISOString();
  }
}

function computeAgeAndStale(createdAt, isUnactioned, nowMs = Date.now(), kindLabel = 'record') {
  const parsedMs = createdAt ? Date.parse(createdAt) : NaN;
  const ageMs = Number.isFinite(parsedMs) ? Math.max(0, nowMs - parsedMs) : 0;
  const ageHours = Number((ageMs / (1000 * 60 * 60)).toFixed(1));
  const ageDays = Number((ageMs / (1000 * 60 * 60 * 24)).toFixed(1));
  const isStale = Boolean(isUnactioned && Number.isFinite(parsedMs) && ageMs > STALE_THRESHOLD_MS);
  const staleReason = isStale
    ? `${kindLabel === 'approval' ? 'Pending approval' : 'Open inquiry'} for ${ageDays} days (>${STALE_THRESHOLD_DAYS}d SLA) with no ${kindLabel === 'approval' ? 'staff action' : 'reply'}`
    : '';
  return {
    submitted_at: createdAt || '',
    submitted_display: formatPacificTimestamp(createdAt),
    age_hours: ageHours,
    age_days: ageDays,
    is_unactioned: Boolean(isUnactioned),
    is_stale: isStale,
    stale_threshold_days: STALE_THRESHOLD_DAYS,
    stale_reason: staleReason
  };
}

function enrichAppointmentRecord(row, nowMs = Date.now()) {
  if (!row) return row;
  const status = String(row.status || '').toLowerCase();
  const isPending = status === 'pending_approval' || status === 'pending_staff_approval' || status === 'pending';
  const isUnactioned = isPending && !String(row.actioned_at || '').trim();
  const sla = computeAgeAndStale(row.created_at, isUnactioned, nowMs, 'approval');
  const isSeededDemo =
    row.booking_code === 'APT-8421' &&
    String(row.customer_email || '').toLowerCase() === 'mvance@example.com';
  return {
    ...row,
    ...sla,
    is_seeded_demo: isSeededDemo
  };
}

function enrichInquiryRecord(row, nowMs = Date.now()) {
  if (!row) return row;
  const status = String(row.status || '').toLowerCase();
  const hasReply = Boolean(String(row.staff_reply || '').trim());
  const isUnactioned = status === 'open' && !hasReply && !String(row.actioned_at || '').trim();
  const sla = computeAgeAndStale(row.created_at, isUnactioned, nowMs, 'inquiry');
  const isSeededDemo =
    row.ticket_number === 'INQ-3019' &&
    String(row.customer_email || '').toLowerCase() === 'elena.r@example.com';
  return {
    ...row,
    ...sla,
    is_seeded_demo: isSeededDemo
  };
}

/* ==================== OWNER EMAIL TRANSPORT RESOLUTION ==================== */

function resolveOwnerAlertEmail(settings = null) {
  const s = settings || getSettings();
  return String(
    process.env.OWNER_ALERT_EMAIL ||
    s.owner_alert_email ||
    DEFAULT_OWNER_ALERT_EMAIL
  ).trim();
}

function getEmailTransportStatus(settings = null) {
  const s = settings || getSettings();
  if (process.env.RESEND_API_KEY) {
    return { configured: true, provider: 'resend' };
  }
  if (process.env.SENDGRID_API_KEY) {
    return { configured: true, provider: 'sendgrid' };
  }
  if (process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS) {
    return { configured: true, provider: 'smtp' };
  }
  const webhook = String(process.env.OWNER_EMAIL_WEBHOOK_URL || s.email_webhook_url || '').trim();
  if (webhook && /^https?:\/\//i.test(webhook)) {
    return { configured: true, provider: 'webhook', webhook_url: webhook };
  }
  return { configured: false, provider: 'unconfigured' };
}

/**
 * Lightweight zero-dependency SMTP over TLS (port 465) or STARTTLS (port 587).
 * Supports Gmail App Passwords (`SMTP_HOST=smtp.gmail.com`, `SMTP_PORT=465`, `SMTP_USER`, `SMTP_PASS`).
 */
function sendRawTlsSmtp({ host, port = 465, user, pass, from, to, subject, text }) {
  return new Promise((resolve, reject) => {
    const useImplicitTls = Number(port) === 465;
    let socket = null;
    let buffer = '';
    let step = 0;
    let settled = false;

    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      try { socket && socket.destroy(); } catch (_) {}
      if (err) reject(err);
      else resolve(val);
    };

    const timer = setTimeout(() => finish(new Error('SMTP timeout (10s)')), 10000);
    const done = (err, val) => {
      clearTimeout(timer);
      finish(err, val);
    };

    const safeHeader = (v) => String(v || '').replace(/[\r\n]+/g, ' ').trim();
    const mimeMsg = [
      `From: ${safeHeader(from)}`,
      `To: ${safeHeader(to)}`,
      `Subject: ${safeHeader(subject)}`,
      `Date: ${new Date().toUTCString()}`,
      'MIME-Version: 1.0',
      'Content-Type: text/plain; charset=UTF-8',
      '',
      String(text || '').replace(/\r?\n/g, '\r\n').replace(/^\./gm, '..'),
      '.'
    ].join('\r\n');

    const b64User = Buffer.from(String(user || '')).toString('base64');
    const b64Pass = Buffer.from(String(pass || '')).toString('base64');

    const commands = useImplicitTls
      ? [
          `EHLO aldridgeautosupply.com`,
          `AUTH LOGIN`,
          b64User,
          b64Pass,
          `MAIL FROM:<${safeHeader(from)}>`,
          `RCPT TO:<${safeHeader(to)}>`,
          `DATA`,
          mimeMsg,
          `QUIT`
        ]
      : [
          `EHLO aldridgeautosupply.com`,
          `STARTTLS`,
          `EHLO aldridgeautosupply.com`,
          `AUTH LOGIN`,
          b64User,
          b64Pass,
          `MAIL FROM:<${safeHeader(from)}>`,
          `RCPT TO:<${safeHeader(to)}>`,
          `DATA`,
          mimeMsg,
          `QUIT`
        ];

    const attachHandlers = (sock) => {
      sock.on('error', (err) => done(err));
      sock.on('data', (chunk) => {
        buffer += chunk.toString('utf8');
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() || '';
        for (const line of lines) {
          if (!line || /^\d{3}-/.test(line)) continue; // Wait for final response line
          const code = Number(line.slice(0, 3));
          if (!Number.isFinite(code) || code >= 400) {
            return done(new Error(`SMTP error (${code || 'unknown'}): ${line}`));
          }
          if (step > 0 && commands[step - 1] === 'STARTTLS' && code === 220) {
            const tlsSock = tls.connect({ socket: sock, servername: host });
            socket = tlsSock;
            attachHandlers(tlsSock);
            const nextCmd = commands[step++];
            tlsSock.write(`${nextCmd}\r\n`);
            return;
          }
          if (step >= commands.length) {
            return done(null, { ok: true, provider: 'smtp' });
          }
          const cmd = commands[step++];
          sock.write(`${cmd}\r\n`);
        }
      });
    };

    socket = useImplicitTls
      ? tls.connect({ host, port: Number(port), servername: host })
      : net.connect({ host, port: Number(port) });
    attachHandlers(socket);
  });
}

async function dispatchOwnerEmail({ to, subject, text, html, meta = {}, settings = null }) {
  const s = settings || getSettings();
  const recipient = String(to || resolveOwnerAlertEmail(s)).trim();
  const fromEmail = String(
    process.env.ALERT_FROM_EMAIL ||
    process.env.SMTP_FROM ||
    process.env.SMTP_USER ||
    'alerts@aldridgeautosupply.com'
  ).trim();
  const transport = getEmailTransportStatus(s);

  if (!transport.configured) {
    return {
      ok: false,
      status: 'queued_email_transport_unconfigured',
      provider: 'unconfigured',
      error: 'No email transport env var set on server (configure RESEND_API_KEY, SENDGRID_API_KEY, SMTP_HOST+SMTP_USER+SMTP_PASS, or OWNER_EMAIL_WEBHOOK_URL).'
    };
  }

  try {
    if (transport.provider === 'resend') {
      const resp = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${process.env.RESEND_API_KEY}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          from: `Aldridge Auto Command Hub <${fromEmail}>`,
          to: [recipient],
          subject,
          text,
          html: html || undefined
        }),
        signal: AbortSignal.timeout(8000)
      });
      if (!resp.ok) {
        const bodyTxt = await resp.text().catch(() => '');
        return { ok: false, status: 'failed', provider: 'resend', error: `HTTP ${resp.status}: ${bodyTxt.slice(0, 180)}` };
      }
      return { ok: true, status: 'sent_resend', provider: 'resend', error: '' };
    }

    if (transport.provider === 'sendgrid') {
      const resp = await fetch('https://api.sendgrid.com/v3/mail/send', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${process.env.SENDGRID_API_KEY}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          personalizations: [{ to: [{ email: recipient }] }],
          from: { email: fromEmail, name: 'Aldridge Auto Command Hub' },
          subject,
          content: [
            { type: 'text/plain', value: text },
            ...(html ? [{ type: 'text/html', value: html }] : [])
          ]
        }),
        signal: AbortSignal.timeout(8000)
      });
      if (!resp.ok) {
        const bodyTxt = await resp.text().catch(() => '');
        return { ok: false, status: 'failed', provider: 'sendgrid', error: `HTTP ${resp.status}: ${bodyTxt.slice(0, 180)}` };
      }
      return { ok: true, status: 'sent_sendgrid', provider: 'sendgrid', error: '' };
    }

    if (transport.provider === 'smtp') {
      await sendRawTlsSmtp({
        host: process.env.SMTP_HOST,
        port: Number(process.env.SMTP_PORT || 465),
        user: process.env.SMTP_USER,
        pass: process.env.SMTP_PASS,
        from: fromEmail,
        to: recipient,
        subject,
        text
      });
      return { ok: true, status: 'sent_smtp', provider: 'smtp', error: '' };
    }

    if (transport.provider === 'webhook') {
      const resp = await fetch(transport.webhook_url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          channel: 'email',
          event_type: meta.event_type || 'owner_portal_alert',
          to: recipient,
          from: fromEmail,
          subject,
          body: text,
          html: html || '',
          record_code: meta.record_code || '',
          kind: meta.kind || '',
          shop: s.google_listing_name || "Aldridge Auto's Service & Repair"
        }),
        signal: AbortSignal.timeout(8000)
      });
      if (!resp.ok) {
        const bodyTxt = await resp.text().catch(() => '');
        return { ok: false, status: 'failed', provider: 'webhook', error: `HTTP ${resp.status}: ${bodyTxt.slice(0, 180)}` };
      }
      return { ok: true, status: 'sent_webhook', provider: 'webhook', error: '' };
    }
  } catch (err) {
    return {
      ok: false,
      status: 'failed',
      provider: transport.provider,
      error: String(err?.message || err || 'Email dispatch error').slice(0, 240)
    };
  }

  return { ok: false, status: 'failed', provider: 'unknown', error: 'Unhandled email transport' };
}

/* ==================== CORE ALERT TRIGGERS (APPROVALS & INQUIRIES) ==================== */

async function createAndDispatchStaffAlert({
  kind,
  recordTable,
  recordId = null,
  recordCode,
  title,
  summary,
  customerName = '',
  customerContact = '',
  targetTab = 'staff-approvals',
  emailSubject = '',
  emailBody = '',
  baseUrl = 'https://aldridgeautosupply.com'
}) {
  const settings = getSettings();
  const recipient = resolveOwnerAlertEmail(settings);
  const now = new Date().toISOString();
  const alertCode = `ALT-${Date.now().toString(36).toUpperCase()}-${Math.floor(100 + Math.random() * 899)}`;

  const portalLink = `${String(baseUrl || 'https://aldridgeautosupply.com').replace(/\/+$/, '')}/review`;
  const subject = emailSubject || `[Aldridge Auto Portal] ${title}`;
  const bodyText = emailBody || [
    `New ${kind === 'inquiry' ? 'Customer Inquiry' : 'Staff Approval Request'} in Aldridge Auto Command Hub`,
    `Reference: ${recordCode}`,
    `Customer: ${customerName || 'Unknown'} (${customerContact || 'No contact provided'})`,
    `Submitted: ${formatPacificTimestamp(now)} (${now})`,
    '',
    summary,
    '',
    `Open Staff Portal (/review): ${portalLink}`
  ].join('\n');

  const ins = db.prepare(`
    INSERT INTO staff_portal_alerts (
      alert_code, kind, record_table, record_id, record_code, title, summary,
      customer_name, customer_contact, target_tab, email_recipient, email_status,
      email_provider, email_error, acknowledged, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', '', '', 0, ?)
  `).run(
    alertCode, kind, recordTable, recordId || null, recordCode, title, summary,
    customerName || '', customerContact || '', targetTab, recipient, now
  );
  const alertId = Number(ins.lastInsertRowid);

  const emailResult = await dispatchOwnerEmail({
    to: recipient,
    subject,
    text: bodyText,
    meta: { event_type: `new_${kind}`, record_code: recordCode, kind },
    settings
  });

  db.prepare(`
    UPDATE staff_portal_alerts
    SET email_status = ?, email_provider = ?, email_error = ?
    WHERE id = ?
  `).run(emailResult.status, emailResult.provider || '', emailResult.error || '', alertId);

  logSync(
    'outbound',
    'staff_portal_alerts',
    `new_${kind}_alert`,
    recordCode,
    emailResult.ok ? 'success' : 'warning',
    `In-portal alert ${alertCode} created for ${recordCode} (${customerName || 'Customer'}). Owner email -> ${recipient}: ${emailResult.status}${emailResult.error ? ` (${emailResult.error})` : ''}`
  );

  return db.prepare('SELECT * FROM staff_portal_alerts WHERE id = ?').get(alertId);
}

async function notifyOwnerNewApproval(appointment, { baseUrl = 'https://aldridgeautosupply.com', source = 'website' } = {}) {
  if (!appointment) return null;
  const code = appointment.booking_code || `APT-${appointment.id || 'NEW'}`;
  const contact = [appointment.customer_phone, appointment.customer_email].filter(Boolean).join(' • ');
  const summaryLines = [
    `Service: ${appointment.service_category || appointment.appointment_type || 'Shop Appointment'}`,
    `Requested Slot: ${appointment.preferred_date || 'TBD'} ${appointment.preferred_time || ''}`.trim(),
    appointment.vehicle_ymm || appointment.vehicle_vin
      ? `Vehicle: ${[appointment.vehicle_ymm, appointment.vehicle_vin ? `VIN ${appointment.vehicle_vin}` : ''].filter(Boolean).join(' • ')}`
      : '',
    appointment.linked_sku ? `SKU: ${appointment.linked_sku}` : '',
    appointment.customer_notes ? `Customer Note: ${appointment.customer_notes}` : '',
    `Source: ${source}`
  ].filter(Boolean);

  return createAndDispatchStaffAlert({
    kind: 'approval',
    recordTable: 'appointments',
    recordId: appointment.id || null,
    recordCode: code,
    title: `New Approval Needed: ${code} — ${appointment.service_category || 'Appointment'}`,
    summary: summaryLines.join(' | '),
    customerName: appointment.customer_name || 'Customer',
    customerContact: contact,
    targetTab: 'staff-approvals',
    emailSubject: `[Aldridge Auto ACTION NEEDED] ${code} — ${appointment.service_category || 'Staff Approval'} (${appointment.customer_name || 'Customer'})`,
    emailBody: [
      `New Staff Approval / Bay Request Submitted`,
      `========================================`,
      `Code: ${code} (Status: ${appointment.status || 'pending_approval'})`,
      `Submitted: ${formatPacificTimestamp(appointment.created_at || new Date().toISOString())}`,
      `Customer: ${appointment.customer_name || 'Unknown'}`,
      `Phone / Email: ${contact || 'N/A'}`,
      ...summaryLines,
      '',
      `Review & Approve in Staff Portal: ${String(baseUrl || 'https://aldridgeautosupply.com').replace(/\/+$/, '')}/review`
    ].join('\n'),
    baseUrl
  });
}

async function notifyOwnerNewInquiry(inquiry, { baseUrl = 'https://aldridgeautosupply.com', source = 'website' } = {}) {
  if (!inquiry) return null;
  const code = inquiry.ticket_number || `INQ-${inquiry.id || 'NEW'}`;
  const contact = [inquiry.customer_phone, inquiry.customer_email].filter(Boolean).join(' • ');
  const summaryLines = [
    `Subject: ${inquiry.subject || 'Customer Question'}`,
    `Department: ${inquiry.pillar || 'parts'}`,
    inquiry.related_sku ? `SKU: ${inquiry.related_sku}` : '',
    inquiry.vehicle_vin ? `VIN: ${inquiry.vehicle_vin}` : '',
    inquiry.message ? `Message: ${inquiry.message}` : '',
    `Source: ${source}`
  ].filter(Boolean);

  return createAndDispatchStaffAlert({
    kind: 'inquiry',
    recordTable: 'inquiries',
    recordId: inquiry.id || null,
    recordCode: code,
    title: `New Customer Inquiry: ${code} — ${inquiry.subject || 'Question'}`,
    summary: summaryLines.join(' | '),
    customerName: inquiry.customer_name || 'Customer',
    customerContact: contact,
    targetTab: 'staff-crm',
    emailSubject: `[Aldridge Auto INQUIRY] ${code} — ${inquiry.subject || 'Customer Inquiry'} (${inquiry.customer_name || 'Customer'})`,
    emailBody: [
      `New Customer Inquiry Submitted`,
      `==============================`,
      `Ticket: ${code} (Status: ${inquiry.status || 'open'})`,
      `Submitted: ${formatPacificTimestamp(inquiry.created_at || new Date().toISOString())}`,
      `Customer: ${inquiry.customer_name || 'Unknown'}`,
      `Phone / Email: ${contact || 'N/A'}`,
      ...summaryLines,
      '',
      `Reply in Staff Portal: ${String(baseUrl || 'https://aldridgeautosupply.com').replace(/\/+$/, '')}/review`
    ].join('\n'),
    baseUrl
  });
}

function acknowledgeAlertsForRecord(recordTable, recordCodeOrId) {
  const now = new Date().toISOString();
  if (typeof recordCodeOrId === 'number') {
    db.prepare(`
      UPDATE staff_portal_alerts
      SET acknowledged = 1, acknowledged_at = ?
      WHERE record_table = ? AND record_id = ? AND acknowledged = 0
    `).run(now, recordTable, recordCodeOrId);
  } else {
    db.prepare(`
      UPDATE staff_portal_alerts
      SET acknowledged = 1, acknowledged_at = ?
      WHERE record_table = ? AND record_code = ? AND acknowledged = 0
    `).run(now, recordTable, String(recordCodeOrId || ''));
  }
}

function acknowledgeAlertById(id) {
  const now = new Date().toISOString();
  db.prepare(`
    UPDATE staff_portal_alerts
    SET acknowledged = 1, acknowledged_at = ?
    WHERE id = ?
  `).run(now, Number(id));
  return db.prepare('SELECT * FROM staff_portal_alerts WHERE id = ?').get(Number(id));
}

function acknowledgeAllAlerts() {
  const now = new Date().toISOString();
  const r = db.prepare(`
    UPDATE staff_portal_alerts
    SET acknowledged = 1, acknowledged_at = ?
    WHERE acknowledged = 0
  `).run(now);
  return { acknowledged_count: Number(r.changes || 0) };
}

/* ==================== DAILY BRIEFING & PORTAL SUMMARY (FOR GO-FER + /review) ==================== */

function getBriefingInboxSummary(nowMs = Date.now()) {
  const settings = getSettings();
  const ownerEmail = resolveOwnerAlertEmail(settings);
  const transport = getEmailTransportStatus(settings);

  const appointments = db.prepare('SELECT * FROM appointments ORDER BY id DESC LIMIT 200').all()
    .map((a) => enrichAppointmentRecord(a, nowMs));
  const inquiries = db.prepare('SELECT * FROM inquiries ORDER BY id DESC LIMIT 200').all()
    .map((inq) => enrichInquiryRecord(inq, nowMs));
  const alerts = db.prepare('SELECT * FROM staff_portal_alerts ORDER BY acknowledged ASC, id DESC LIMIT 50').all()
    .map((al) => ({
      ...al,
      submitted_display: formatPacificTimestamp(al.created_at)
    }));

  const pendingApprovals = appointments.filter((a) => a.is_unactioned);
  const openInquiries = inquiries.filter((i) => i.is_unactioned);
  const staleApprovals = pendingApprovals.filter((a) => a.is_stale);
  const staleInquiries = openInquiries.filter((i) => i.is_stale);
  const unreadAlerts = alerts.filter((a) => !a.acknowledged);

  return {
    generated_at: new Date(nowMs).toISOString(),
    owner_alert_email: ownerEmail,
    email_transport_configured: transport.configured,
    email_transport_provider: transport.provider,
    stale_threshold_days: STALE_THRESHOLD_DAYS,
    unread_alerts_count: unreadAlerts.length,
    pending_approvals_count: pendingApprovals.length,
    open_inquiries_count: openInquiries.length,
    stale_approvals_count: staleApprovals.length,
    stale_inquiries_count: staleInquiries.length,
    total_stale_count: staleApprovals.length + staleInquiries.length,
    stale_approvals: staleApprovals.map((a) => ({
      id: a.id,
      booking_code: a.booking_code,
      customer_name: a.customer_name,
      customer_phone: a.customer_phone,
      customer_email: a.customer_email,
      service_category: a.service_category,
      linked_sku: a.linked_sku,
      preferred_date: a.preferred_date,
      preferred_time: a.preferred_time,
      status: a.status,
      submitted_at: a.submitted_at,
      submitted_display: a.submitted_display,
      age_days: a.age_days,
      is_stale: true,
      stale_reason: a.stale_reason,
      is_seeded_demo: a.is_seeded_demo
    })),
    stale_inquiries: staleInquiries.map((i) => ({
      id: i.id,
      ticket_number: i.ticket_number,
      customer_name: i.customer_name,
      customer_phone: i.customer_phone,
      customer_email: i.customer_email,
      subject: i.subject,
      related_sku: i.related_sku,
      vehicle_vin: i.vehicle_vin,
      status: i.status,
      submitted_at: i.submitted_at,
      submitted_display: i.submitted_display,
      age_days: i.age_days,
      is_stale: true,
      stale_reason: i.stale_reason,
      is_seeded_demo: i.is_seeded_demo
    })),
    pending_approvals: pendingApprovals,
    open_inquiries: openInquiries,
    unread_alerts: unreadAlerts,
    recent_alerts: alerts
  };
}

module.exports = {
  DEFAULT_OWNER_ALERT_EMAIL,
  STALE_THRESHOLD_DAYS,
  STALE_THRESHOLD_MS,
  formatPacificTimestamp,
  enrichAppointmentRecord,
  enrichInquiryRecord,
  resolveOwnerAlertEmail,
  getEmailTransportStatus,
  dispatchOwnerEmail,
  notifyOwnerNewApproval,
  notifyOwnerNewInquiry,
  acknowledgeAlertsForRecord,
  acknowledgeAlertById,
  acknowledgeAllAlerts,
  getBriefingInboxSummary
};
