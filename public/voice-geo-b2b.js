(function initVoiceGeoB2bStudio() {
  let cachedState = {
    voiceStatus: null,
    voiceCalls: [],
    b2bProspects: [],
    b2bDrafts: [],
    b2bSummary: null,
    shopifyBundle: null,
    gbpKit: null
  };

  function esc(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function toast(msg, isError) {
    if (typeof window.showToast === 'function') {
      window.showToast(msg, isError);
    }
  }

  async function copyText(text, label) {
    try {
      await navigator.clipboard.writeText(String(text || ''));
      toast(`Copied ${label || 'text'} to clipboard!`);
    } catch (_) {
      toast('Clipboard blocked — select and copy manually.', true);
    }
  }

  async function fetchJson(url, opts) {
    const res = await fetch(url, {
      headers: { 'Content-Type': 'application/json' },
      ...(opts || {})
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    return data;
  }

  async function loadAllStudioData() {
    const [vs, vc, bp, bd] = await Promise.all([
      fetchJson('/api/voice/status'),
      fetchJson('/api/voice/calls?limit=20'),
      fetchJson('/api/b2b/prospects'),
      fetchJson('/api/b2b/drafts?limit=25')
    ]);
    cachedState.voiceStatus = vs;
    cachedState.voiceCalls = vc.calls || [];
    cachedState.b2bProspects = bp.prospects || [];
    cachedState.b2bSummary = bp.summary || bd.summary || null;
    cachedState.b2bDrafts = bd.drafts || [];
  }

  function renderStudioMarkup() {
    const host = document.getElementById('voice-geo-b2b-studio-host');
    if (!host) return;
    const cfg = cachedState.voiceStatus?.config || {};
    const vStats = cachedState.voiceStatus?.stats || {};
    const mmi = cfg.galaxy_s25_ultra_mmi_codes || {};
    const wh = cfg.webhooks || {};
    const b2bSum = cachedState.b2bSummary || {};

    host.innerHTML = `
      <div class="surface-card" style="margin-bottom:1.35rem;border-left:4px solid #0ea5e9;">
        <div class="eyebrow-label">v34.0 AI VOICE RECEPTIONIST • REPLACES SAMSUNG CALL ASSIST (TWILIO + GEMINI 2.5 FLASH)</div>
        <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:0.75rem;margin-bottom:0.85rem;">
          <div>
            <h3 style="margin:0.1rem 0 0.25rem;">AI Phone Receptionist, Call Router &amp; Galaxy S25 Ultra Forwarding</h3>
            <div style="font-size:0.83rem;color:var(--text-secondary);">
              Twilio Status: <strong>${cfg.twilio_configured ? 'LIVE READY' : 'SETUP NEEDED (Enter SID/Token/Number in Tab 6 Vault)'}</strong> •
              Twilio Line: <span class="mono">${esc(cfg.twilio_phone_display || 'Not set')}</span> •
              Gemini 2.5 Flash: <strong>${cfg.gemini_voice_ai_configured ? 'Connected' : 'Grounded Rule Fallback'}</strong> •
              Logged AI Calls: <strong>${vStats.total_calls || 0}</strong>
            </div>
          </div>
          <button type="button" class="btn btn-outline btn-sm" id="btn-v34-refresh">↻ Refresh Live Telemetry</button>
        </div>

        <div class="grid-2" style="margin-bottom:1rem;">
          <div style="background:var(--bg-subtle);padding:0.9rem;border-radius:8px;border:1px solid var(--border-subtle);">
            <div style="font-weight:700;font-size:0.86rem;margin-bottom:0.45rem;">1. Twilio Voice Webhook URLs (Paste in Twilio Phone Number Console)</div>
            <div style="font-size:0.8rem;display:flex;flex-direction:column;gap:0.4rem;">
              <div style="display:flex;justify-content:space-between;gap:0.5rem;align-items:center;">
                <span><strong>A Call Comes In (POST):</strong> <code class="mono">${esc(wh.voice_incoming_url || '')}</code></span>
                <button type="button" class="btn btn-outline btn-sm" data-copy-val="${esc(wh.voice_incoming_url || '')}" data-copy-label="Incoming Webhook URL">Copy</button>
              </div>
              <div style="display:flex;justify-content:space-between;gap:0.5rem;align-items:center;">
                <span><strong>Status Callback (POST):</strong> <code class="mono">${esc(wh.voice_status_callback_url || '')}</code></span>
                <button type="button" class="btn btn-outline btn-sm" data-copy-val="${esc(wh.voice_status_callback_url || '')}" data-copy-label="Status Callback URL">Copy</button>
              </div>
            </div>
            <div style="font-weight:700;font-size:0.86rem;margin:0.85rem 0 0.45rem;">2. Galaxy S25 Ultra / T-Mobile Conditional Forwarding Codes</div>
            <div style="font-size:0.8rem;display:grid;grid-template-columns:1fr auto;gap:0.35rem 0.5rem;align-items:center;">
              <span>When Unanswered: <code class="mono">${esc(mmi.forward_when_unanswered || '')}</code></span>
              <button type="button" class="btn btn-outline btn-sm" data-copy-val="${esc(mmi.forward_when_unanswered || '')}" data-copy-label="Unanswered MMI code">Copy</button>
              <span>When Busy / Declined: <code class="mono">${esc(mmi.forward_when_busy_or_declined || '')}</code></span>
              <button type="button" class="btn btn-outline btn-sm" data-copy-val="${esc(mmi.forward_when_busy_or_declined || '')}" data-copy-label="Busy MMI code">Copy</button>
              <span>When Unreachable: <code class="mono">${esc(mmi.forward_when_unreachable || '')}</code></span>
              <button type="button" class="btn btn-outline btn-sm" data-copy-val="${esc(mmi.forward_when_unreachable || '')}" data-copy-label="Unreachable MMI code">Copy</button>
              <span>Disable All Forwarding: <code class="mono">${esc(mmi.disable_all_conditional_forwarding || '##004#')}</code></span>
              <button type="button" class="btn btn-outline btn-sm" data-copy-val="##004#" data-copy-label="Disable MMI code">Copy</button>
            </div>
          </div>

          <div style="background:var(--bg-subtle);padding:0.9rem;border-radius:8px;border:1px solid var(--border-subtle);">
            <div style="font-weight:700;font-size:0.86rem;margin-bottom:0.45rem;">3. Live AI Call Simulator (Test Routing, Shelf Lookup &amp; SMS Cards — $0 Cost)</div>
            <div style="display:flex;gap:0.4rem;flex-wrap:wrap;margin-bottom:0.55rem;">
              <button type="button" class="btn btn-outline btn-sm v34-sim-preset" data-preset="parts">OEM Part Lookup</button>
              <button type="button" class="btn btn-outline btn-sm v34-sim-preset" data-preset="b2b">B2B Shop Bulk</button>
              <button type="button" class="btn btn-outline btn-sm v34-sim-preset" data-preset="repair">Repair Quote</button>
              <button type="button" class="btn btn-outline btn-sm v34-sim-preset" data-preset="uhaul">U-Haul #046117</button>
              <button type="button" class="btn btn-outline btn-sm v34-sim-preset" data-preset="sales">RV / F-450 Sale</button>
            </div>
            <div style="display:flex;gap:0.45rem;margin-bottom:0.5rem;">
              <input type="text" id="v34-sim-input" class="input" placeholder="Type what a caller says (e.g. Do you have a 2010 Toyota Tundra headlight?)" />
              <button type="button" class="btn btn-primary btn-sm" id="btn-v34-sim-run">Simulate</button>
            </div>
            <div id="v34-sim-output" style="font-size:0.8rem;max-height:170px;overflow-y:auto;background:#fff;padding:0.65rem;border-radius:6px;border:1px solid var(--border-subtle);display:none;"></div>
          </div>
        </div>

        <details style="margin-top:0.25rem;">
          <summary style="cursor:pointer;font-weight:700;font-size:0.84rem;">Recent AI Voice Receptionist Call Leads (${cachedState.voiceCalls.length})</summary>
          <div style="overflow-x:auto;margin-top:0.5rem;">
            <table class="data-table" style="font-size:0.8rem;">
              <thead><tr><th>Time</th><th>Caller</th><th>Dept</th><th>Summary &amp; Ticket</th><th>Owner SMS Lead Card</th></tr></thead>
              <tbody>
                ${cachedState.voiceCalls.length
                  ? cachedState.voiceCalls.slice(0, 10).map((c) => `
                    <tr>
                      <td class="mono">${esc((c.created_at || '').slice(0, 16).replace('T', ' '))}</td>
                      <td>${esc(c.caller_name || c.caller_phone || 'Caller')}<br /><span class="mono" style="color:var(--text-secondary);">${esc(c.source)}</span></td>
                      <td><span class="badge badge-dark">${esc(String(c.department || '').toUpperCase())}</span></td>
                      <td>${esc(c.summary || '')}${c.inquiry_ticket ? `<br /><span class="mono" style="color:#047857;">Ticket: ${esc(c.inquiry_ticket)}</span>` : ''}</td>
                      <td class="mono" style="max-width:280px;word-break:break-word;">${esc(c.sms_owner_body || '')}</td>
                    </tr>
                  `).join('')
                  : '<tr><td colspan="5" style="text-align:center;color:var(--text-secondary);">No AI voice calls logged yet — click a simulator button above to verify.</td></tr>'}
              </tbody>
            </table>
          </div>
        </details>
      </div>

      <div class="grid-2" style="margin-bottom:1.35rem;">
        <div class="surface-card" style="border-left:4px solid #10b981;">
          <div class="eyebrow-label">AI SEARCH (GEO) &amp; MACHINE-READABLE SEO ENGINE</div>
          <h3 style="margin:0.1rem 0 0.45rem;">Live Crawl-Ready AI Indexes, SSR Fitment Pages &amp; GBP Kit</h3>
          <p style="font-size:0.82rem;color:var(--text-secondary);margin:0 0 0.7rem;">
            Live directly on <code>aldridgeautosupply.com</code> — zero JS required for ChatGPT, Gemini, Perplexity &amp; Google AI Overviews. Strictly locked to the 7 verified donor VINs.
          </p>
          <div style="display:flex;gap:0.45rem;flex-wrap:wrap;margin-bottom:0.75rem;">
            <a href="/llms.txt" target="_blank" rel="noopener" class="btn btn-outline btn-sm">/llms.txt ↗</a>
            <a href="/llms-full.txt" target="_blank" rel="noopener" class="btn btn-outline btn-sm">/llms-full.txt ↗</a>
            <a href="/agents.md" target="_blank" rel="noopener" class="btn btn-outline btn-sm">/agents.md ↗</a>
            <a href="/used-oem-auto-parts-tacoma-wa" target="_blank" rel="noopener" class="btn btn-outline btn-sm">OEM Parts SEO Page ↗</a>
            <a href="/b2b-wholesale-auto-parts" target="_blank" rel="noopener" class="btn btn-outline btn-sm">B2B Wholesale Portal ↗</a>
            <a href="/auto-repair-university-place-wa" target="_blank" rel="noopener" class="btn btn-outline btn-sm">Auto Repair SEO Page ↗</a>
            <a href="/uhaul-university-place-wa" target="_blank" rel="noopener" class="btn btn-outline btn-sm">U-Haul #046117 Page ↗</a>
          </div>
          <div style="display:flex;gap:0.45rem;flex-wrap:wrap;">
            <button type="button" class="btn btn-dark btn-sm" id="btn-v34-copy-shopify-agents">Copy Shopify agents.md.liquid</button>
            <button type="button" class="btn btn-dark btn-sm" id="btn-v34-copy-shopify-schema">Copy Shopify Product JSON-LD Snippet</button>
            <button type="button" class="btn btn-primary btn-sm" id="btn-v34-copy-gbp-kit">Copy GBP 25-Service + 7-Donor Post Kit</button>
          </div>
        </div>

        <div class="surface-card" style="border-left:4px solid #f59e0b;">
          <div class="eyebrow-label">B2B PARTS ACQUISITION ENGINE • PIERCE &amp; KING COUNTY SHOPS</div>
          <h3 style="margin:0.1rem 0 0.45rem;">Verified Local Repair &amp; Collision Shop Pipeline</h3>
          <div style="font-size:0.82rem;color:var(--text-secondary);margin-bottom:0.7rem;">
            Verified Shops: <strong>${b2bSum.total_shops || cachedState.b2bProspects.length}</strong> •
            Inbound Wholesale Signups: <strong>${b2bSum.applied_shops || 0}</strong> •
            Approval-Gated Drafts: <strong>${b2bSum.pending_drafts || 0}</strong> (zero auto-send)
          </div>
          <div style="display:flex;gap:0.45rem;flex-wrap:wrap;margin-bottom:0.75rem;">
            <button type="button" class="btn btn-primary btn-sm" id="btn-v34-gen-b2b-drafts">⚡ Match 7 Donors → Generate B2B Drafts</button>
            <a href="/api/b2b/shops.csv" download="tacoma_b2b_shops.csv" class="btn btn-outline btn-sm">⬇ tacoma_b2b_shops.csv</a>
            <a href="/api/b2b/carpart-ipro-feed.csv" download="aldridge_carpart_ipro_feed.csv" class="btn btn-outline btn-sm" title="Ready once WA DOL Wrecker endorsement is active">⬇ Car-Part / iPro Feed CSV</a>
          </div>
          <div id="v34-b2b-drafts-box" style="max-height:210px;overflow-y:auto;display:flex;flex-direction:column;gap:0.5rem;">
            ${cachedState.b2bDrafts.length
              ? cachedState.b2bDrafts.slice(0, 8).map((d) => `
                <div style="background:var(--bg-subtle);padding:0.55rem 0.7rem;border-radius:6px;border:1px solid var(--border-subtle);font-size:0.79rem;">
                  <div style="display:flex;justify-content:space-between;gap:0.5rem;align-items:center;">
                    <strong>${esc(d.shop_name)}</strong>
                    <span class="badge badge-dark">${esc(d.status)}</span>
                  </div>
                  <div style="color:var(--text-secondary);margin:0.2rem 0;">${esc(d.subject)}</div>
                  <div style="display:flex;gap:0.4rem;flex-wrap:wrap;margin-top:0.35rem;">
                    <button type="button" class="btn btn-outline btn-sm" data-copy-val="${esc(d.email_body)}" data-copy-label="B2B email for ${esc(d.shop_name)}">Copy Email</button>
                    <button type="button" class="btn btn-outline btn-sm" data-copy-val="${esc(d.sms_body)}" data-copy-label="B2B SMS for ${esc(d.shop_name)}">Copy SMS</button>
                    ${d.recipient_email ? `<a class="btn btn-outline btn-sm" href="mailto:${encodeURIComponent(d.recipient_email)}?subject=${encodeURIComponent(d.subject)}&body=${encodeURIComponent(d.email_body)}">Open Email ↗</a>` : ''}
                  </div>
                </div>
              `).join('')
              : '<div style="font-size:0.8rem;color:var(--text-secondary);">Click <strong>Match 7 Donors → Generate B2B Drafts</strong> to build personalized outreach drafts for local Toyota/Honda/Dodge &amp; collision shops.</div>'}
          </div>
        </div>
      </div>
    `;

    host.querySelectorAll('[data-copy-val]').forEach((btn) => {
      btn.addEventListener('click', () => copyText(btn.getAttribute('data-copy-val'), btn.getAttribute('data-copy-label')));
    });

    const refreshBtn = document.getElementById('btn-v34-refresh');
    if (refreshBtn) {
      refreshBtn.addEventListener('click', () => window.renderVoiceGeoB2bStudio(true));
    }

    const presets = {
      parts: { caller_name: 'Mike', utterance: 'Hi, do you have a used OEM alternator or headlight for a 2010 Toyota Tundra in stock?' },
      b2b: { caller_name: 'TSL Auto Parts Desk', utterance: 'Calling from TSL Automotive in Tacoma, we need wholesale B2B pricing on multiple Toyota 4Runner parts for a shop job.' },
      repair: { caller_name: 'Sarah', utterance: 'My 2012 Honda CR-V check engine light is on and brakes are squeaking, how much is a diagnostic and repair?' },
      uhaul: { caller_name: 'Devon', utterance: 'Do you have a U-Haul moving truck or trailer available this weekend and can I drop it off after hours?' },
      sales: { caller_name: 'Greg', utterance: 'I am calling about the 2018 DRV Mobile Suites fifth wheel RV and Ford F-450 package deal for sale.' }
    };

    host.querySelectorAll('.v34-sim-preset').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const p = presets[btn.getAttribute('data-preset')];
        if (!p) return;
        const inp = document.getElementById('v34-sim-input');
        if (inp) inp.value = p.utterance;
        await runSimulation(p.utterance, p.caller_name);
      });
    });

    const simBtn = document.getElementById('btn-v34-sim-run');
    if (simBtn) {
      simBtn.addEventListener('click', async () => {
        const inp = document.getElementById('v34-sim-input');
        const txt = String(inp?.value || '').trim();
        if (!txt) return toast('Enter a caller phrase first.', true);
        await runSimulation(txt, 'Test Caller');
      });
    }

    const btnShopAgents = document.getElementById('btn-v34-copy-shopify-agents');
    if (btnShopAgents) {
      btnShopAgents.addEventListener('click', async () => {
        if (!cachedState.shopifyBundle) {
          const r = await fetchJson('/api/seo/shopify-bundle');
          cachedState.shopifyBundle = r.bundle;
        }
        await copyText(cachedState.shopifyBundle.files['templates/agents.md.liquid'], 'Shopify agents.md.liquid');
      });
    }

    const btnShopSchema = document.getElementById('btn-v34-copy-shopify-schema');
    if (btnShopSchema) {
      btnShopSchema.addEventListener('click', async () => {
        if (!cachedState.shopifyBundle) {
          const r = await fetchJson('/api/seo/shopify-bundle');
          cachedState.shopifyBundle = r.bundle;
        }
        await copyText(cachedState.shopifyBundle.files['snippets/aldridge-product-geo-schema.liquid'], 'Shopify Product JSON-LD snippet');
      });
    }

    const btnGbpKit = document.getElementById('btn-v34-copy-gbp-kit');
    if (btnGbpKit) {
      btnGbpKit.addEventListener('click', async () => {
        if (!cachedState.gbpKit) {
          const r = await fetchJson('/api/seo/gbp-kit');
          cachedState.gbpKit = r.kit;
        }
        const k = cachedState.gbpKit;
        const text = [
          `GBP NAP: ${k.nap_verified.name} | ${k.nap_verified.address} | ${k.nap_verified.phone_primary} | ${k.nap_verified.hours}`,
          `Primary Category: ${k.categories.primary}`,
          `Secondary Categories: ${k.categories.secondary.join(', ')}`,
          '',
          '--- 25 GBP SERVICES & PRODUCTS ---',
          ...k.services_and_products_25.map((s, i) => `${i + 1}. ${s.name} — ${s.price} [${s.category}]`),
          '',
          '--- WEEKLY 7-DONOR GOOGLE POSTS ---',
          ...k.weekly_donor_posts.map((p) => `[${p.donor}]\n${p.post_text}\n`)
        ].join('\n');
        await copyText(text, 'GBP 25-Service + 7-Donor Post Kit');
      });
    }

    const btnGenB2b = document.getElementById('btn-v34-gen-b2b-drafts');
    if (btnGenB2b) {
      btnGenB2b.addEventListener('click', async () => {
        btnGenB2b.disabled = true;
        try {
          const out = await fetchJson('/api/b2b/generate-drafts', { method: 'POST', body: '{}' });
          toast(`Generated ${out.generated_count} approval-gated B2B outreach drafts (zero auto-send)!`);
          await window.renderVoiceGeoB2bStudio(true);
        } catch (err) {
          toast(err.message, true);
        } finally {
          btnGenB2b.disabled = false;
        }
      });
    }
  }

  async function runSimulation(utterance, callerName) {
    const outBox = document.getElementById('v34-sim-output');
    if (outBox) {
      outBox.style.display = 'block';
      outBox.innerHTML = 'Running grounded AI receptionist turn...';
    }
    try {
      const res = await fetchJson('/api/voice/simulate', {
        method: 'POST',
        body: JSON.stringify({ utterance, caller_name: callerName, use_ai: false })
      });
      if (outBox) {
        outBox.innerHTML = `
          <div><strong>Dept:</strong> <span class="badge badge-dark">${esc(String(res.department || '').toUpperCase())}</span> • <strong>Ticket:</strong> <span class="mono">${esc(res.inquiry_ticket || '')}</span></div>
          <div style="margin-top:0.35rem;"><strong>AI Spoken Reply:</strong> ${esc(res.spoken_reply || '')}</div>
          ${res.caller_sms_preview ? `<div style="margin-top:0.35rem;color:#0369a1;"><strong>Caller SMS:</strong> ${esc(res.caller_sms_preview)}</div>` : ''}
          <div style="margin-top:0.35rem;color:#047857;"><strong>Chris SMS Card:</strong> <span class="mono">${esc(res.owner_sms_lead_card || '')}</span></div>
        `;
      }
      toast(`Simulated ${res.department.toUpperCase()} call — logged to CRM (${res.inquiry_ticket})`);
      await loadAllStudioData();
    } catch (err) {
      if (outBox) outBox.textContent = err.message;
      toast(err.message, true);
    }
  }

  window.renderVoiceGeoB2bStudio = async function renderVoiceGeoB2bStudio(force) {
    const host = document.getElementById('voice-geo-b2b-studio-host');
    if (!host) return;
    if (!force && cachedState.voiceStatus) {
      renderStudioMarkup();
      return;
    }
    try {
      await loadAllStudioData();
      renderStudioMarkup();
    } catch (err) {
      host.innerHTML = `<div class="surface-card" style="margin-bottom:1rem;color:#b91c1c;">AI Voice / GEO / B2B Studio error: ${esc(err.message)}</div>`;
    }
  };

  document.addEventListener('DOMContentLoaded', () => {
    const launchBtn = document.getElementById('tab-btn-launch');
    if (launchBtn) {
      launchBtn.addEventListener('click', () => window.renderVoiceGeoB2bStudio(true));
    }
  });
})();
