(function () {
  const rwState = {
    loaded: false,
    subview: 'reviewer', // reviewer | rules | platforms
    items: [],
    counts: { total: 0, unreviewed: 0, approved: 0, needs_fix: 0, hold: 0, archived: 0 },
    reviewedPct: 0,
    rules: [],
    rulesetVersion: 'v1.0',
    rulesetSpec: [],
    rulesetSummary: null,
    latestSweep: null,
    rootCauseCategories: [],
    validationGate: null,
    lastValidationRun: null,
    lastLiveSyncReport: null,
    intakeDirectives: '',
    platforms: [],
    universalEndpoints: {},
    currentIndex: 0,
    selectedPhotoIdx: 0,
    filters: {
      review_status: 'all',
      tier: 'top200', // Default: Top 200 Active
      shipping_class: 'all',
      rule: 'all',
      ruleset_state: 'all',
      sort: 'price_desc', // Default: Highest Price -> Lowest Price
      search: ''
    },
    syncShopifyOnSave: true, // Default: Immediate live push to Shopify + all 16 feeds
    lastPropagationPreview: null
  };

  function esc(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function toast(msg, type = 'ok') {
    if (typeof window.showToast === 'function') {
      window.showToast(msg, type === 'err' ? 'error' : type);
    } else {
      console.log(`[ReviewWorkspace:${type}]`, msg);
    }
  }

  async function apiJson(url, opts = {}) {
    const res = await fetch(url, {
      headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
      ...opts
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
    return data;
  }

  async function loadReviewWorkspace(preserveSku = null) {
    const host = document.getElementById('staff-item-review-host');
    if (!host) return;
    try {
      const qs = new URLSearchParams();
      if (rwState.filters.review_status && rwState.filters.review_status !== 'all') qs.set('review_status', rwState.filters.review_status);
      if (rwState.filters.tier && rwState.filters.tier !== 'all') qs.set('tier', rwState.filters.tier);
      if (rwState.filters.shipping_class && rwState.filters.shipping_class !== 'all') qs.set('shipping_class', rwState.filters.shipping_class);
      if (rwState.filters.rule && rwState.filters.rule !== 'all') qs.set('rule', rwState.filters.rule);
      if (rwState.filters.ruleset_state && rwState.filters.ruleset_state !== 'all') qs.set('ruleset_state', rwState.filters.ruleset_state);
      if (rwState.filters.sort) qs.set('sort', rwState.filters.sort);
      if (rwState.filters.search) qs.set('search', rwState.filters.search);

      const [queueRes, rulesRes, platRes] = await Promise.all([
        apiJson(`/api/review-workspace/queue?${qs.toString()}`),
        apiJson('/api/review-workspace/rules'),
        apiJson('/api/platforms/registry')
      ]);

      rwState.loaded = true;
      rwState.items = queueRes.items || [];
      rwState.counts = queueRes.counts || rwState.counts;
      rwState.reviewedPct = queueRes.reviewed_pct || 0;
      rwState.rulesetVersion = queueRes.ruleset_version || 'v1.0';
      rwState.rulesetSpec = queueRes.ruleset_spec || [];
      rwState.rulesetSummary = queueRes.ruleset_summary || null;
      rwState.latestSweep = queueRes.latest_sweep || null;
      rwState.rootCauseCategories = queueRes.root_cause_categories || [];
      rwState.validationGate = queueRes.validation_gate || null;
      if (queueRes.validation_gate?.latest_run && !rwState.lastValidationRun) {
        rwState.lastValidationRun = queueRes.validation_gate.latest_run;
      }
      rwState.rules = rulesRes.rules || [];
      rwState.intakeDirectives = rulesRes.intake_directives || '';
      rwState.platforms = platRes.platforms || [];
      rwState.universalEndpoints = platRes.universal_endpoints || {};

      if (preserveSku) {
        const idx = rwState.items.findIndex((it) => it.sku === preserveSku);
        rwState.currentIndex = idx >= 0 ? idx : Math.min(rwState.currentIndex, Math.max(0, rwState.items.length - 1));
      } else {
        rwState.currentIndex = Math.min(rwState.currentIndex, Math.max(0, rwState.items.length - 1));
      }
      rwState.selectedPhotoIdx = 0;

      renderWorkspace();
      renderIntakeRulesBanner();
    } catch (err) {
      host.innerHTML = `<div class="surface-card" style="border-left:4px solid #dc2626;"><strong>Failed to load Manual Review Workspace:</strong> ${esc(err.message)}</div>`;
    }
  }

  function renderIntakeRulesBanner() {
    const banner = document.getElementById('staff-intake-global-rules-banner');
    if (!banner) return;
    const activeRules = rwState.rules.filter((r) => r.enabled);
    if (activeRules.length === 0) {
      banner.innerHTML = `
        <div style="display:flex;justify-content:space-between;align-items:center;gap:0.75rem;flex-wrap:wrap;padding:0.65rem 0.9rem;background:var(--bg-subtle);border:1px solid var(--border-light);border-radius:8px;margin-bottom:1rem;font-size:0.8rem;">
          <span><strong>Global Review Rules Engine Active:</strong> 0 custom standing rules yet. Any root-cause fix hard-coded in <strong>0B. Item Review &amp; Global Rules</strong> enforces here and inside Gemini Vision prompts automatically.</span>
          <button type="button" class="btn btn-outline btn-sm" onclick="switchStaffTab('staff-item-review');window.setRwSubview('rules');">⚙ Manage Global Rules</button>
        </div>`;
      return;
    }
    banner.innerHTML = `
      <div style="padding:0.7rem 0.9rem;background:rgba(22,163,74,0.08);border:1px solid rgba(22,163,74,0.32);border-radius:8px;margin-bottom:1rem;font-size:0.8rem;">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:0.5rem;flex-wrap:wrap;margin-bottom:0.35rem;">
          <strong style="color:#15803d;">✓ ${activeRules.length} Hard-Coded Global Rule(s) Auto-Enforced on This Intake Window + Gemini AI</strong>
          <button type="button" class="btn btn-outline btn-sm" onclick="switchStaffTab('staff-item-review');window.setRwSubview('rules');">Edit Global Rules</button>
        </div>
        <div style="display:flex;gap:0.35rem;flex-wrap:wrap;">
          ${activeRules.slice(0, 6).map((r) => `<span class="badge badge-ok" title="${esc(JSON.stringify(r.action_payload))}">${esc(r.name)}</span>`).join('')}
          ${activeRules.length > 6 ? `<span class="badge badge-dark">+${activeRules.length - 6} more</span>` : ''}
        </div>
      </div>`;
  }

  function renderValidationGatePanel() {
    const vg = rwState.validationGate || { approved_count: 0, reviewed_count: 0, min_gate_target: 20, full_gate_target: 50, pct_to_min_gate: 0, pct_to_full_gate: 0, status: 'building_batch' };
    const run = rwState.lastValidationRun;
    const statusBadge = vg.status === 'gate_passed_50'
      ? '<span class="badge badge-ok">✓ 50-ITEM GATE PASSED</span>'
      : vg.status === 'gate_passed_20'
        ? '<span class="badge badge-ok">✓ 20-ITEM GATE PASSED</span>'
        : vg.status === 'gate_failed'
          ? '<span class="badge badge-warn" style="background:#fee2e2;color:#b91c1c;">✕ GATE ERRORS FOUND</span>'
          : vg.status === 'ready_for_gate_20'
            ? '<span class="badge badge-warn">⚡ READY FOR 20-ITEM GATE RUN</span>'
            : `<span class="badge badge-dark">BUILDING BATCH (${vg.approved_count}/20 min • ${vg.approved_count}/50 full)</span>`;

    const channelChips = run && run.channels
      ? Object.values(run.channels).map((ch) => `
          <span class="badge ${ch.passed ? 'badge-ok' : 'badge-warn'}" style="${ch.passed ? '' : 'background:#fee2e2;color:#b91c1c;'}" title="${esc((ch.errors || []).join(' | ') || '0 errors')}">
            ${ch.passed ? '✓' : '✕'} ${esc(ch.label)} (${ch.row_count} rows, ${ch.error_count} err)
          </span>`).join('')
      : '';

    return `
      <div style="margin-bottom:0.85rem;padding:0.75rem 0.9rem;border-radius:8px;background:rgba(15,23,42,0.035);border:1px solid var(--border-light);">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:0.75rem;flex-wrap:wrap;margin-bottom:0.45rem;">
          <div style="display:flex;align-items:center;gap:0.5rem;flex-wrap:wrap;">
            <strong style="font-size:0.84rem;">🧪 First 20–50 Items Multi-Platform Validation Gate</strong>
            ${statusBadge}
            <span style="font-size:0.76rem;color:var(--text-secondary);">Approved: <strong>${vg.approved_count}</strong> / 20 min (50 full)</span>
          </div>
          <div style="display:flex;gap:0.4rem;flex-wrap:wrap;">
            <button type="button" class="btn btn-primary btn-sm" id="btn-run-validation-gate" onclick="window.runRwValidationGate()">🧪 Run Multi-Platform Gate Test Now</button>
          </div>
        </div>
        <div style="height:8px;background:#e2e8f0;border-radius:999px;overflow:hidden;margin-bottom:0.45rem;">
          <div style="height:100%;width:${vg.pct_to_full_gate}%;background:${run && !run.overall_pass ? '#dc2626' : '#16a34a'};transition:width 0.25s;"></div>
        </div>
        ${run ? `
          <div style="font-size:0.76rem;color:var(--text-secondary);margin-bottom:0.4rem;">
            Last run (${esc((run.ran_at || '').slice(0, 19).replace('T', ' '))} • <strong>${esc(run.cohort_mode === 'approved_items' ? 'Approved Cohort' : 'Pre-Flight Top Items')}</strong> • ${run.tested_count} SKUs):
            <strong style="color:${run.overall_pass ? '#15803d' : '#b91c1c'};">${run.overall_pass ? '0 CROSS-PLATFORM ERRORS — ALL FEEDS CLEAN' : `${run.total_errors} ERROR(S) DETECTED`}</strong>
            • Shopify Linked: <strong>${run.shopify_linked_count}/${run.tested_count}</strong> • Parcel/Local: ${run.parcel_count}/${run.local_pickup_count} • Parcel-Only Filter (TikTok/Amazon): ${run.parcel_only_channels_clean ? '✓' : '✕'}
          </div>
          <div style="display:flex;gap:0.35rem;flex-wrap:wrap;">${channelChips}</div>
          ${(run.extra_errors || []).length ? `<div style="margin-top:0.35rem;color:#b91c1c;font-size:0.75rem;">${esc(run.extra_errors.join(' | '))}</div>` : ''}
        ` : `<div style="font-size:0.76rem;color:var(--text-secondary);">Verifies zero-error imports, exports, CSV round-trip integrity, and live pushes across Shopify, Crosslist, eBay US, Craigslist, Google XML, Meta, and all 16 platform feeds.</div>`}
      </div>
    `;
  }

  function renderUniversalRulesetSweepBanner() {
    const sum = rwState.rulesetSummary || { version: rwState.rulesetVersion, total_rules: 23, clean: 0, can_approve: 0, blocked: 0, safety_hold: 0, fix_only: 0, by_rule: {} };
    const sw = rwState.latestSweep;
    const ruleOptions = (rwState.rulesetSpec || []).map((r) => {
      const cnt = sum.by_rule?.[r.id]?.count || 0;
      return `<option value="${esc(r.id)}">${esc(r.id)} (${esc(r.severity)}) — ${esc(r.name)} [${cnt}]</option>`;
    }).join('');
    return `
      <div style="margin-bottom:0.85rem;padding:0.8rem 0.95rem;border-radius:8px;background:rgba(37,99,235,0.045);border:1px solid rgba(37,99,235,0.28);">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:0.65rem;flex-wrap:wrap;margin-bottom:0.55rem;">
          <div style="display:flex;align-items:center;gap:0.45rem;flex-wrap:wrap;">
            <strong style="font-size:0.86rem;">🛡️ Universal Fix Ruleset ${esc(sum.version || 'v1.0')} (31 Rules • R1–R31)</strong>
            <span class="badge badge-ok">✓ ${sum.can_approve} Can Approve (${sum.clean} 100% Clean)</span>
            <span class="badge badge-warn" style="background:#fee2e2;color:#b91c1c;">⛔ ${sum.blocked} Blocked</span>
            <span class="badge badge-warn" style="background:#7f1d1d;color:#fff;">🛑 ${sum.safety_hold} Safety Hold (R18)</span>
            <span class="badge badge-warn">⚠ ${sum.fix_only} Fix-Only</span>
          </div>
          <div style="display:flex;gap:0.4rem;flex-wrap:wrap;align-items:center;">
            <button type="button" class="btn btn-outline btn-sm" id="btn-rw-run-sweep" onclick="window.runRwCatalogSweep()">🧹 Run 31-Rule Sweep Now</button>
          </div>
        </div>
        <div style="display:flex;justify-content:space-between;align-items:center;gap:0.6rem;flex-wrap:wrap;padding-top:0.5rem;border-top:1px dashed rgba(37,99,235,0.23);">
          <div style="display:flex;gap:0.4rem;flex-wrap:wrap;align-items:center;">
            <span style="font-size:0.75rem;font-weight:800;color:#1e293b;">BATCH ACTIONS (Manual Trigger Only):</span>
            <button type="button" class="btn btn-primary btn-sm" onclick="window.runRwBatchDecision('approve_all_clean')">✓ Approve All Clean (${sum.can_approve})</button>
            <select id="rw-batch-deny-rule" class="select" style="font-size:0.75rem;padding:0.24rem 0.45rem;width:auto;max-width:255px;">
              ${ruleOptions || '<option value="R1">R1 — Hollander Blank</option>'}
            </select>
            <button type="button" class="btn btn-dark btn-sm" onclick="window.runRwBatchDecision('deny_by_rule')">✕ Deny All With Rule</button>
            <button type="button" class="btn btn-outline btn-sm" style="border-color:#991b1b;color:#991b1b;" onclick="window.runRwBatchDecision('hold_all_safety')">🛑 Hold All R18 Safety (${sum.safety_hold})</button>
          </div>
          <div style="font-size:0.73rem;color:var(--text-secondary);">
            ${sw
              ? `Last Sweep (<strong>${esc(sw.trigger_source)}</strong> • ${esc((sw.created_at || '').slice(0, 19).replace('T', ' '))}): ${sw.total_scanned} scanned • ${sw.blocked_count} blocked • ${sw.hold_count} safety holds • ${sw.drift_count} R17 drift • ${sw.broken_photo_count} R7 photo`
              : 'Nightly Sweep scheduled automatically (02:00 PT) — read-only audit, never auto-approves.'}
          </div>
        </div>
      </div>
    `;
  }

  function renderItemUniversalRulesetPanel(item) {
    const ur = item.universal_ruleset || {
      ruleset_version: rwState.rulesetVersion,
      passed_all: true,
      can_approve: true,
      requires_safety_hold: false,
      block_count: 0,
      hold_count: 0,
      fix_count: 0,
      failures: []
    };
    const failures = ur.failures || [];
    const headerBg = ur.requires_safety_hold
      ? 'rgba(153,27,27,0.12)'
      : (!ur.can_approve
        ? 'rgba(230,38,38,0.09)'
        : (failures.length > 0 ? 'rgba(217,119,6,0.10)' : 'rgba(23,163,74,0.09)'));
    const headerBorder = ur.requires_safety_hold
      ? '#991b1b'
      : (!ur.can_approve ? '#dc2626' : (failures.length > 0 ? '#d97706' : '#16a34a'));
    const headerTitle = ur.requires_safety_hold
      ? `🛑 SAFETY HOLD REQUIRED (${ur.hold_count} HOLD, ${ur.block_count} BLOCK, ${ur.fix_count} FIX) — Physical Inspection Required`
      : (!ur.can_approve
        ? `⛔ APPROVE BLOCKED — ${ur.block_count} Hard Rule(s) Must Be Fixed (${ur.fix_count} Additional Fix)`
        : (failures.length > 0
          ? `⚠ ${ur.fix_count} Non-Blocking Fix Flag(s) — Review Before Approving`
          : '✓ ALL 23 UNIVERSAL RULES CLEAN — READY TO APPROVE'));

    return `
      <div style="margin-bottom:0.95rem;padding:0.8rem 0.95rem;border-radius:8px;background:${headerBg};border:1.5px solid ${headerBorder};">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:0.5rem;flex-wrap:wrap;margin-bottom:${failures.length ? '0.55rem' : '0'};">
          <strong style="font-size:0.84rem;color:${headerBorder};">${headerTitle}</strong>
          <span style="font-size:0.72rem;color:var(--text-secondary);">Ruleset ${esc(ur.ruleset_version || 'v1.0')} • Checked Live</span>
        </div>
        ${failures.length > 0 ? `
          <div style="display:flex;flex-direction:column;gap:0.4rem;max-height:240px;overflow-y:auto;">
            ${failures.map((f) => {
              const sevBg = f.severity === 'HOLD' ? '#7f1d1d' : (f.severity === 'BLOCK' ? '#dc2626' : '#d97706');
              return `
                <div style="padding:0.45rem 0.6rem;background:#fff;border:1px solid var(--border-light);border-left:4px solid ${sevBg};border-radius:6px;font-size:0.78rem;">
                  <div style="display:flex;align-items:center;gap:0.4rem;flex-wrap:wrap;margin-bottom:0.15rem;">
                    <span style="background:${sevBg};color:#fff;font-size:0.68rem;font-weight:800;padding:0.1rem 0.4rem;border-radius:4px;">${esc(f.rule_id)} • ${esc(f.severity)}</span>
                    <strong>${esc(f.name)}</strong>
                  </div>
                  <div style="color:#1e293b;"><strong>Found:</strong> ${esc(f.detail)}</div>
                  <div style="color:#15803d;"><strong>Fix Needed:</strong> ${esc(f.fix)}</div>
                </div>
              `;
            }).join('')}
          </div>
        ` : ''}
      </div>
    `;
  }

  function renderWorkspace() {
    const host = document.getElementById('staff-item-review-host');
    if (!host) return;
    const c = rwState.counts;
    const activeRulesCount = rwState.rules.filter((r) => r.enabled).length;
    const activePlatCount = rwState.platforms.filter((p) => p.stage === 'active').length;
    const plannedPlatCount = rwState.platforms.filter((p) => p.stage === 'planned').length;
    const futurePlatCount = rwState.platforms.filter((p) => p.stage === 'future').length;

    host.innerHTML = `
      <div class="surface-card" style="margin-bottom:1.1rem;border-left:4px solid #2563eb;">
        <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:1rem;flex-wrap:wrap;margin-bottom:0.8rem;">
          <div>
            <div class="eyebrow-label" style="color:#2563eb;">UNIVERSAL 31-RULE GATE (R1–R31) • ITEM-SPECIFIC PRICING &amp; BOOK LABOR ($174.99/HR) • NIGHTLY SWEEP</div>
            <h3 style="margin:0.15rem 0 0.3rem;">Item-by-Item Manual Review &amp; Global Workflow Propagation Studio (v36.0)</h3>
            <p style="margin:0;font-size:0.82rem;color:var(--text-secondary);">
              Sorted <strong>Highest Price → Lowest Price</strong> (Top 200 Active default). Every item is evaluated live against all 31 Universal Fix Rules — <strong>Approve is blocked</strong> whenever any BLOCK or Safety HOLD rule fails. Nothing auto-approves.
            </p>
          </div>
          <div style="display:flex;gap:0.45rem;flex-wrap:wrap;">
            <button type="button" class="btn btn-outline btn-sm" id="btn-rw-backfill-pl" onclick="window.runRwBackfillPricingLabor()">💰 Backfill All SKUs Pricing &amp; Labor</button>
            <button type="button" class="btn btn-outline btn-sm" id="btn-rw-purge-overviews" onclick="window.runRwPurgeOverviews()">🧹 Merge Dup Engine &amp; Purge Overviews</button>
            <button type="button" class="btn btn-primary btn-sm" id="btn-rw-batch-photo2" onclick="window.runRwBatchStockPhoto2()">🖼 Batch Stamp Photo 2 (Top 25)</button>
            <button type="button" class="btn btn-outline btn-sm" onclick="window.refreshReviewWorkspace()">🔄 Refresh Queue</button>
            <a href="/api/review-workspace/export.csv" download="aldridge-manual-review-audit-report.csv" class="btn btn-outline btn-sm">⬇ Review Report CSV</a>
            <a href="/api/review-workspace/export.json" download="aldridge-manual-review-backup.json" class="btn btn-dark btn-sm">⬇ Full Backup JSON</a>
          </div>
        </div>

        <!-- KPI Strip -->
        <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(130px,1fr));gap:0.55rem;margin-bottom:0.85rem;">
          <div style="padding:0.55rem 0.75rem;border-radius:8px;background:var(--bg-subtle);border:1px solid var(--border-light);">
            <div style="font-size:0.71rem;color:var(--text-secondary);font-weight:700;">TOTAL SKUS</div>
            <div style="font-size:1.25rem;font-weight:900;">${c.total} <span style="font-size:0.75rem;color:#2563eb;">(${rwState.reviewedPct}%)</span></div>
          </div>
          <div style="padding:0.55rem 0.75rem;border-radius:8px;background:var(--bg-subtle);border:1px solid var(--border-light);">
            <div style="font-size:0.71rem;color:var(--text-secondary);font-weight:700;">UNREVIEWED</div>
            <div style="font-size:1.25rem;font-weight:900;color:#64748b;">${c.unreviewed}</div>
          </div>
          <div style="padding:0.55rem 0.75rem;border-radius:8px;background:rgba(23,163,74,0.08);border:1px solid rgba(23,163,74,0.28);">
            <div style="font-size:0.71rem;color:#15803d;font-weight:700;">✓ APPROVED</div>
            <div style="font-size:1.25rem;font-weight:900;color:#15803d;">${c.approved}</div>
          </div>
          <div style="padding:0.55rem 0.75rem;border-radius:8px;background:rgba(217,119,6,0.09);border:1px solid rgba(217,119,6,0.3);">
            <div style="font-size:0.71rem;color:#b45309;font-weight:700;">⚠ NEEDS FIX</div>
            <div style="font-size:1.25rem;font-weight:900;color:#b45309;">${c.needs_fix}</div>
          </div>
          <div style="padding:0.55rem 0.75rem;border-radius:8px;background:rgba(153,27,27,0.08);border:1px solid rgba(153,27,27,0.28);">
            <div style="font-size:0.71rem;color:#991b1b;font-weight:700;">🛑 HOLD</div>
            <div style="font-size:1.25rem;font-weight:900;color:#991b1b;">${c.hold}</div>
          </div>
          <div style="padding:0.55rem 0.75rem;border-radius:8px;background:var(--bg-subtle);border:1px solid var(--border-light);">
            <div style="font-size:0.71rem;color:var(--text-secondary);font-weight:700;">PLATFORMS</div>
            <div style="font-size:0.88rem;font-weight:800;margin-top:0.2rem;">${activePlatCount} Live • ${plannedPlatCount} Soon • ${futurePlatCount} Deck</div>
          </div>
        </div>

        ${renderUniversalRulesetSweepBanner()}
        ${renderValidationGatePanel()}

        <!-- Sub-view Switcher -->
        <div style="display:flex;gap:0.5rem;flex-wrap:wrap;">
          <button type="button" class="btn btn-sm ${rwState.subview === 'reviewer' ? 'btn-primary' : 'btn-outline'}" onclick="window.setRwSubview('reviewer')">🔍 1. Approve / Deny Reviewer (${rwState.items.length})</button>
          <button type="button" class="btn btn-sm ${rwState.subview === 'rules' ? 'btn-primary' : 'btn-outline'}" onclick="window.setRwSubview('rules')">⚡ 2. Hard-Coded Rules &amp; System Propagation (${activeRulesCount})</button>
          <button type="button" class="btn btn-sm ${rwState.subview === 'platforms' ? 'btn-primary' : 'btn-outline'}" onclick="window.setRwSubview('platforms')">🌐 3. All-Platform Registry (16 Channels) + Feeds</button>
        </div>
      </div>

      <div id="rw-subview-body"></div>
      <div id="rw-photo-lightbox" style="display:none;position:fixed;inset:0;z-index:9999;background:rgba(2,6,23,0.92);align-items:center;justify-content:center;padding:1.5rem;" onclick="window.closeRwPhotoLightbox()">
        <div style="position:relative;max-width:95vw;max-height:92vh;" onclick="event.stopPropagation()">
          <button type="button" class="btn btn-dark btn-sm" style="position:absolute;top:-12px;right:-12px;z-index:2;" onclick="window.closeRwPhotoLightbox()">✕ Close</button>
          <img id="rw-photo-lightbox-img" src="" alt="Full size part photo" style="max-width:92vw;max-height:88vh;object-fit:contain;border-radius:10px;background:#0f172a;" />
        </div>
      </div>
    `;

    if (rwState.subview === 'reviewer') renderReviewerSubview();
    else if (rwState.subview === 'rules') renderRulesSubview();
    else renderPlatformsSubview();
  }

  function renderLastLiveSyncBanner() {
    const rep = rwState.lastLiveSyncReport;
    if (!rep) return '';
    const feeds = rep.feeds || {};
    const okAll = Boolean(feeds.all_channels_clean);
    const chips = Object.values(feeds.channels || {}).map((ch) => `
      <span class="badge ${ch.passed ? 'badge-ok' : 'badge-warn'}" style="font-size:0.7rem;${ch.passed ? '' : 'background:#fee2e2;color:#b91c1c;'}">
        ${ch.passed ? '✓' : '✕'} ${esc(ch.label)}
      </span>`).join('');
    if (rep.review_status === 'deleted') {
      const delShopifyLabel = rep.shopify_action === 'deleted'
        ? '✓ PERMANENTLY DELETED FROM SHOPIFY'
        : rep.shopify_action === 'archived_and_tagged_deleted'
          ? '✓ ARCHIVED & TAGGED PERMANENTLY DELETED ON SHOPIFY'
          : esc(rep.shopify_detail?.reason || 'Deleted locally + tombstoned');
      return `
        <div style="margin-bottom:0.85rem;padding:0.65rem 0.85rem;border-radius:8px;background:rgba(220,38,38,0.08);border:1px solid rgba(220,38,38,0.35);font-size:0.78rem;">
          <strong style="color:#b91c1c;">
            🗑 Permanently Deleted SKU (${esc(rep.sku)}):
            DB = ✓ REMOVED (inventory_items + item_review_audits) •
            Shopify = ${delShopifyLabel} •
            Storefront &amp; Feeds = ✓ REMOVED
          </strong>
        </div>`;
    }
    const shopifyLabel = rep.shopify_synced
      ? (rep.shopify_action === 'archived_hold'
          ? '✓ HELD OFF STOREFRONT & ARCHIVED ON SHOPIFY'
          : (rep.shopify_action === 'archived' ? '✓ ARCHIVED ON SHOPIFY' : '✓ PUSHED LIVE'))
      : esc(rep.shopify_detail?.reason || rep.shopify_detail?.error || 'Saved locally (Shopify sync not active)');
    return `
      <div style="margin-bottom:0.85rem;padding:0.65rem 0.85rem;border-radius:8px;background:${okAll ? 'rgba(23,163,74,0.08)' : 'rgba(230,38,38,0.08)'};border:1px solid ${okAll ? 'rgba(23,163,74,0.35)' : 'rgba(230,38,38,0.35)'};font-size:0.78rem;">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:0.5rem;flex-wrap:wrap;margin-bottom:0.35rem;">
          <strong style="color:${okAll ? '#15803d' : '#b91c1c'};">
            ⚡ Last Save Live Push (${esc(rep.sku)}):
            Shopify = ${shopifyLabel} •
            Feeds = ${okAll ? '✓ 0 ERRORS ACROSS ALL CHANNELS' : `${feeds.total_errors} ERROR(S)`}
          </strong>
        </div>
        <div style="display:flex;gap:0.3rem;flex-wrap:wrap;">${chips}</div>
      </div>`;
  }

  function renderReviewerSubview() {
    const body = document.getElementById('rw-subview-body');
    if (!body) return;
    const f = rwState.filters;
    const item = rwState.items[rwState.currentIndex] || null;
    const rootCats = rwState.rootCauseCategories.length
      ? rwState.rootCauseCategories
      : [
          { key: 'ai_vision_misread', label: 'AI Vision Misread (Part / MPN / Condition)' },
          { key: 'shipping_weight_dim_error', label: 'Shipping Weight / Dims / Parcel vs Local Pickup' },
          { key: 'title_seo_format', label: 'Title SEO / Length / Abbreviation Formatting' },
          { key: 'pricing_or_labor_mismatch', label: 'Pricing Floor / Rounding / Bay Install Labor' },
          { key: 'fitment_or_donor_data', label: 'Fitment Years / Make / Model / Engine Gap' },
          { key: 'description_or_policy_gap', label: 'Description / Defect Disclosure / Policy Copy' },
          { key: 'category_or_taxonomy_error', label: 'Category / Crosslist UUID / Platform Taxonomy' },
          { key: 'platform_compliance_leak', label: 'Platform Compliance (eBay Links / QR / Field Rule)' }
        ];

    const sumByRule = rwState.rulesetSummary?.by_rule || {};
    const ruleFilterOptions = (rwState.rulesetSpec || []).map((r) => {
      const cnt = sumByRule[r.id]?.count || 0;
      return `<option value="${esc(r.id)}" ${f.rule === r.id ? 'selected' : ''}>${esc(r.id)} (${esc(r.severity)}) ${esc(r.name)} [${cnt}]</option>`;
    }).join('');

    const filterBar = `
      <div class="surface-card" style="margin-bottom:1rem;padding:0.85rem 1rem;">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:0.65rem;flex-wrap:wrap;">
          <div style="display:flex;gap:0.35rem;flex-wrap:wrap;">
            ${[
              ['all', `All (${rwState.counts.total})`],
              ['unreviewed', `Unreviewed (${rwState.counts.unreviewed})`],
              ['needs_fix', `Needs Fix (${rwState.counts.needs_fix})`],
              ['approved', `Approved (${rwState.counts.approved})`],
              ['hold', `Hold (${rwState.counts.hold})`]
            ].map(([val, label]) => `
              <button type="button" class="cl-pill ${f.review_status === val ? 'active' : ''}" onclick="window.setRwFilter('review_status','${val}')">${label}</button>
            `).join('')}
          </div>
          <div style="display:flex;gap:0.45rem;flex-wrap:wrap;align-items:center;">
            <select class="select" style="font-size:0.78rem;padding:0.28rem 0.5rem;width:auto;font-weight:700;" onchange="window.setRwFilter('ruleset_state', this.value)" title="Filter by 23-rule verdict">
              <option value="all" ${f.ruleset_state === 'all' ? 'selected' : ''}>🛡️ All Rule States</option>
              <option value="can_approve" ${f.ruleset_state === 'can_approve' ? 'selected' : ''}>✓ Can Approve (0 Block/Hold)</option>
              <option value="clean" ${f.ruleset_state === 'clean' ? 'selected' : ''}>✓ 100% Clean (0 Failures)</option>
              <option value="blocked" ${f.ruleset_state === 'blocked' ? 'selected' : ''}>⛔ Blocked (BLOCK)</option>
              <option value="hold" ${f.ruleset_state === 'hold' ? 'selected' : ''}>🛑 Safety Hold (R18)</option>
              <option value="fix" ${f.ruleset_state === 'fix' ? 'selected' : ''}>⚠ Has Fix Flag</option>
            </select>
            <select class="select" style="font-size:0.78rem;padding:0.28rem 0.5rem;width:auto;max-width:210px;" onchange="window.setRwFilter('rule', this.value)" title="Filter by specific rule R1–R31">
              <option value="all" ${f.rule === 'all' ? 'selected' : ''}>All 31 Rules (R1–R31)</option>
              ${ruleFilterOptions}
            </select>
            <select class="select" style="font-size:0.78rem;padding:0.28rem 0.5rem;width:auto;font-weight:700;" onchange="window.setRwFilter('sort', this.value)" title="Sort order">
              <option value="price_desc" ${f.sort === 'price_desc' ? 'selected' : ''}>💰 Highest Price → Lowest</option>
              <option value="price_asc" ${f.sort === 'price_asc' ? 'selected' : ''}>Lowest Price → Highest</option>
              <option value="sku_asc" ${f.sort === 'sku_asc' ? 'selected' : ''}>SKU A → Z</option>
              <option value="newest" ${f.sort === 'newest' ? 'selected' : ''}>Newest First</option>
            </select>
            <select class="select" style="font-size:0.78rem;padding:0.28rem 0.5rem;width:auto;font-weight:700;" onchange="window.setRwFilter('tier', this.value)">
              <option value="top200" ${f.tier === 'top200' ? 'selected' : ''}>🎯 Top 200 Active</option>
              <option value="all" ${f.tier === 'all' ? 'selected' : ''}>All Tiers (${rwState.counts.total})</option>
              <option value="overflow" ${f.tier === 'overflow' ? 'selected' : ''}>Overflow Reserve</option>
            </select>
            <select class="select" style="font-size:0.78rem;padding:0.28rem 0.5rem;width:auto;" onchange="window.setRwFilter('shipping_class', this.value)">
              <option value="all" ${f.shipping_class === 'all' ? 'selected' : ''}>All Shipping</option>
              <option value="parcel_calculated" ${f.shipping_class === 'parcel_calculated' ? 'selected' : ''}>Parcel Shippable</option>
              <option value="local_pickup_only" ${f.shipping_class === 'local_pickup_only' ? 'selected' : ''}>Local Pickup Only</option>
            </select>
            <input type="search" class="input" style="max-width:190px;font-size:0.8rem;padding:0.3rem 0.55rem;" placeholder="Search SKU, OEM, vehicle..." value="${esc(f.search)}" oninput="window.setRwSearchDebounced(this.value)" />
          </div>
        </div>
      </div>
    `;

    if (!item) {
      body.innerHTML = filterBar + renderLastLiveSyncBanner() + `
        <div class="surface-card" style="text-align:center;padding:2.2rem 1.25rem;">
          <h3 style="margin:0 0 0.5rem;">No items match this filter</h3>
          <p style="font-size:0.85rem;color:var(--text-secondary);max-width:560px;margin:0 auto 1rem;">
            ${rwState.counts.total === 0
              ? 'Your local database currently has 0 inventory items. On production, Shopify Co-Master hydrates all active SKUs automatically.'
              : 'Try switching Tier to <strong>All Tiers</strong> or clearing your rule/search filter.'}
          </p>
          <button type="button" class="btn btn-outline btn-sm" onclick="window.resetRwFilters()">Reset Filters</button>
        </div>`;
      return;
    }

    const photos = (item.photos || []).filter((u) => !/\.qr\.png(\?|$)/i.test(String(u)));
    const activePhoto = photos[rwState.selectedPhotoIdx] || photos[0] || '';
    const pr = item.platform_readiness || { summary: { ready: 0, warn: 0, blocked: 0, total: 16 }, platforms: {} };
    const ur = item.universal_ruleset || { can_approve: true, requires_safety_hold: false, block_count: 0, hold_count: 0, fix_count: 0, failures: [] };
    const canApprove = Boolean(ur.can_approve);
    const hardBlockTotal = (ur.block_count || 0) + (ur.hold_count || 0);
    const platEntries = Object.values(pr.platforms || {});
    const statusColors = {
      approved: 'badge-ok',
      needs_fix: 'badge-warn',
      hold: 'badge-dark',
      archived: 'badge-dark',
      unreviewed: 'badge-dark'
    };

    body.innerHTML = filterBar + renderLastLiveSyncBanner() + `
      <div class="surface-card" style="margin-bottom:1rem;">
        <!-- Navigation Header + Prominent Title / Price / Approve-Deny Bar -->
        <div style="display:flex;justify-content:space-between;align-items:center;gap:0.75rem;flex-wrap:wrap;padding-bottom:0.85rem;margin-bottom:0.85rem;border-bottom:1px solid var(--border-light);">
          <div style="display:flex;align-items:center;gap:0.5rem;flex-wrap:wrap;">
            <button type="button" class="btn btn-outline btn-sm" onclick="window.stepRwItem(-1)" ${rwState.currentIndex <= 0 ? 'disabled' : ''}>← Prev</button>
            <strong class="mono" style="font-size:0.9rem;">Item ${rwState.currentIndex + 1} / ${rwState.items.length}</strong>
            <button type="button" class="btn btn-outline btn-sm" onclick="window.stepRwItem(1)" ${rwState.currentIndex >= rwState.items.length - 1 ? 'disabled' : ''}>Next →</button>
            <span class="badge badge-ok mono" style="font-size:0.95rem;">$${Number(item.price_we_pull || 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</span>
            <span class="badge badge-dark mono">${esc(item.sku)}</span>
            <span class="badge ${statusColors[item.review_status] || 'badge-dark'}">${esc(String(item.review_status || 'unreviewed').toUpperCase())}</span>
            <span class="badge ${item.deployment_tier === 'top200' ? 'badge-ok' : 'badge-warn'}">${item.deployment_tier === 'top200' ? '🎯 TOP 200' : '📦 OVERFLOW'}</span>
          </div>
          <div style="display:flex;align-items:center;gap:0.65rem;flex-wrap:wrap;">
            <label style="font-size:0.78rem;display:flex;align-items:center;gap:0.3rem;cursor:pointer;font-weight:700;color:#15803d;">
              <input type="checkbox" id="rw-sync-shopify-chk" ${rwState.syncShopifyOnSave ? 'checked' : ''} onchange="window.toggleRwShopifySync(this.checked)" />
              ⚡ Auto-Push Live to Shopify on Approve
            </label>
            <span style="font-size:0.74rem;color:var(--text-secondary);"><code>Alt+←/→</code> Nav • <code>Alt+A</code> Approve • <code>Alt+F</code> Deny</span>
          </div>
        </div>

        <div style="margin-bottom:0.8rem;">
          <h4 style="margin:0 0 0.25rem;font-size:1.05rem;">${esc(item.title || '(Untitled Listing)')}</h4>
          <div style="font-size:0.78rem;color:var(--text-secondary);">
            Donor: <strong>${esc(`${item.fitment_years || ''} ${item.fitment_make || ''} ${item.fitment_model || ''}`.trim() || 'Unknown')}</strong>
            • Engine: <strong>${esc(item.fitment_engine || 'BLANK (R2)')}</strong>
            • Hollander: <strong class="mono">${esc(item.hollander_number || item.interchange_number || 'BLANK (R1)')}</strong>
            • OEM MPN: <strong class="mono">${esc(item.oem_part_number || 'Unstamped')}</strong>
            • Bin: <strong class="mono">${esc(item.bin_location || 'N/A')}</strong>
          </div>
        </div>

        ${renderItemUniversalRulesetPanel(item)}

        <div class="grid-2" style="align-items:start;">
          <!-- LEFT COLUMN: Full-Size Product Photo + Multi-Platform Readiness Matrix -->
          <div style="display:flex;flex-direction:column;gap:0.9rem;">
            <div style="background:#0f172a;border-radius:10px;overflow:hidden;min-height:360px;display:flex;align-items:center;justify-content:center;position:relative;">
              ${activePhoto
                ? `<img src="${esc(activePhoto)}" alt="${esc(item.title)}" onclick="window.openRwPhotoLightbox('${esc(activePhoto)}')" title="Click to view full size" style="max-width:100%;max-height:520px;object-fit:contain;cursor:zoom-in;" />`
                : `<div style="color:#f87171;padding:2rem;text-align:center;font-weight:700;">⛔ R7 BLOCK: No actual removed-part photo attached</div>`}
              <div style="position:absolute;top:8px;left:8px;background:${/\.ref2\.(jpe?g|png)(\?|$)/i.test(activePhoto) ? 'rgba(217,119,6,0.94)' : 'rgba(23,163,74,0.92)'};color:#fff;font-size:0.71rem;font-weight:800;padding:0.2rem 0.55rem;border-radius:4px;">
                ${/\.ref2\.(jpe?g|png)(\?|$)/i.test(activePhoto) ? 'PHOTO 2 — STOCK / REFERENCE ILLUSTRATION' : `PHOTO ${rwState.selectedPhotoIdx + 1} — ACTUAL PHYSICAL PART`}
              </div>
              ${activePhoto ? `<button type="button" class="btn btn-dark btn-sm" style="position:absolute;top:8px;right:8px;font-size:0.72rem;padding:0.2rem 0.5rem;" onclick="window.openRwPhotoLightbox('${esc(activePhoto)}')">🔍 Full Size</button>` : ''}
              <div style="position:absolute;bottom:8px;right:8px;background:rgba(15,23,42,0.82);color:#fff;font-size:0.72rem;padding:0.2rem 0.5rem;border-radius:4px;">
                ${photos.length} clean photo(s) • Security: ${esc(item.security_mark_code || 'N/A')}
              </div>
            </div>

            <div style="display:flex;justify-content:space-between;align-items:center;gap:0.5rem;flex-wrap:wrap;">
              <div style="display:flex;gap:0.4rem;flex-wrap:wrap;">
                ${photos.map((u, idx) => {
                  const isRef2 = /\.ref2\.(jpe?g|png)(\?|$)/i.test(String(u));
                  return `
                    <div onclick="window.selectRwPhoto(${idx})" style="position:relative;cursor:pointer;">
                      <img src="${esc(u)}" style="width:62px;height:62px;object-fit:cover;border-radius:6px;border:2px solid ${idx === rwState.selectedPhotoIdx ? '#2563eb' : (isRef2 ? '#d97706' : 'transparent')};" />
                      <span style="position:absolute;bottom:2px;left:2px;right:2px;text-align:center;font-size:0.58rem;font-weight:800;border-radius:3px;padding:1px 2px;background:${isRef2 ? 'rgba(217,119,6,0.92)' : 'rgba(15,23,42,0.82)'};color:#fff;">
                        ${isRef2 ? 'P2 REF' : (idx === 0 ? 'P1 REAL' : `P${idx + 1}`)}
                      </span>
                    </div>`;
                }).join('')}
              </div>
              <button type="button" class="btn ${item.has_stock_photo_2 ? 'btn-outline' : 'btn-primary'} btn-sm" id="btn-rw-attach-photo2" onclick="window.attachRwStockPhoto2()">
                ${item.has_stock_photo_2 ? '✓ Photo 2 Stamped — Refresh Stock Ref' : '🖼 Fetch & Stamp Photo 2 (Stock Ref)'}
              </button>
            </div>

            <div style="padding:0.75rem;border-radius:8px;background:var(--bg-subtle);border:1px solid var(--border-light);font-size:0.78rem;">
              <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:0.45rem;">
                <strong>16-Platform Live Readiness Matrix</strong>
                <span>
                  <span class="badge badge-ok">${pr.summary.ready} Ready</span>
                  <span class="badge badge-warn">${pr.summary.warn} Warn</span>
                  <span class="badge badge-dark">${pr.summary.blocked} Excl/Block</span>
                </span>
              </div>
              <div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(165px,1fr));gap:0.35rem;">
                ${platEntries.map((pe) => {
                  const bg = pe.state === 'ready' ? 'rgba(23,163,74,0.1)' : pe.state === 'warn' ? 'rgba(217,119,6,0.12)' : 'rgba(230,38,38,0.1)';
                  const fg = pe.state === 'ready' ? '#15803d' : pe.state === 'warn' ? '#b45309' : '#b91c1c';
                  const icon = pe.state === 'ready' ? '✓' : pe.state === 'warn' ? '!' : '✕';
                  const tip = [...(pe.issues || []), ...(pe.warnings || [])].join(' | ') || 'Ready for export';
                  return `<div title="${esc(tip)}" style="padding:0.32rem 0.45rem;border-radius:5px;background:${bg};color:${fg};font-size:0.72rem;font-weight:700;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">
                    ${icon} ${esc(pe.name)} <span style="opacity:0.7;font-weight:500;">(${esc(pe.stage)})</span>
                  </div>`;
                }).join('')}
              </div>
            </div>

            <!-- Change & Root Cause Audit Log for this SKU -->
            <div style="padding:0.75rem;border-radius:8px;background:var(--bg-subtle);border:1px solid var(--border-light);font-size:0.77rem;">
              <strong>Item Change &amp; Root-Cause History (${(item.change_log || []).length})</strong>
              <div style="max-height:170px;overflow-y:auto;margin-top:0.4rem;display:flex;flex-direction:column;gap:0.35rem;">
                ${(item.change_log || []).length === 0
                  ? '<span style="color:var(--text-secondary);">No manual review edits logged yet.</span>'
                  : (item.change_log || []).slice(0, 8).map((entry) => `
                    <div style="padding:0.35rem 0.45rem;background:#fff;border:1px solid var(--border-light);border-radius:5px;">
                      <div><strong>${esc(entry.review_status || 'update')}</strong> • ${esc(entry.by || '')} • <span style="color:var(--text-secondary);">${esc((entry.at || '').slice(0, 19).replace('T', ' '))}</span></div>
                      ${entry.root_cause_category ? `<div style="color:#7c3aed;font-weight:700;">Root Cause: ${esc(entry.root_cause_category)}${entry.root_cause_notes ? ` — ${esc(entry.root_cause_notes)}` : ''}</div>` : ''}
                      ${entry.notes ? `<div style="color:#1e293b;">Note: ${esc(entry.notes)}</div>` : ''}
                      ${(entry.changed_fields || []).length ? `<div style="color:#475569;font-size:0.72rem;">Changed: ${esc(entry.changed_fields.map((d) => d.field).join(', '))}</div>` : ''}
                    </div>
                  `).join('')}
              </div>
            </div>
          </div>

          <!-- RIGHT COLUMN: Complete Inline Item Editor + Root Cause + Approve / Deny / Safety Hold -->
          <form id="rw-item-form" onsubmit="event.preventDefault();window.saveRwCurrentItem('approved', true);">
            <div class="form-group">
              <label for="rw-title">Listing Title (<span id="rw-title-len">${String(item.title || '').length}</span>/70 R10 cap)</label>
              <input type="text" id="rw-title" class="input" value="${esc(item.title)}" oninput="document.getElementById('rw-title-len').textContent=this.value.length" />
            </div>

            <div class="grid-3">
              <div class="form-group">
                <label for="rw-category">Category</label>
                <input type="text" id="rw-category" class="input" value="${esc(item.category)}" />
              </div>
              <div class="form-group">
                <label for="rw-condition">Condition</label>
                <select id="rw-condition" class="select">
                  <option value="Used" ${item.condition !== 'New' ? 'selected' : ''}>Used (3000)</option>
                  <option value="New" ${item.condition === 'New' ? 'selected' : ''}>New (1000)</option>
                </select>
              </div>
              <div class="form-group">
                <label for="rw-condition-grade">Condition Grade</label>
                <select id="rw-condition-grade" class="select">
                  <option value="used_tested_oem" ${!['core_rebuildable', 'new_oem', 'for_parts_needs_repair', 'aftermarket_used'].includes(item.condition_grade) ? 'selected' : ''}>Tested Working OEM</option>
                  <option value="for_parts_needs_repair" ${item.condition_grade === 'for_parts_needs_repair' ? 'selected' : ''}>For Parts / Needs Repair</option>
                  <option value="core_rebuildable" ${item.condition_grade === 'core_rebuildable' ? 'selected' : ''}>Rebuildable Core</option>
                  <option value="aftermarket_used" ${item.condition_grade === 'aftermarket_used' ? 'selected' : ''}>Aftermarket (Used)</option>
                  <option value="new_oem" ${item.condition_grade === 'new_oem' ? 'selected' : ''}>New OEM</option>
                </select>
              </div>
            </div>

            <div class="grid-3">
              <div class="form-group">
                <label for="rw-brand">Brand</label>
                <input type="text" id="rw-brand" class="input" value="${esc(item.brand || 'OEM')}" />
              </div>
              <div class="form-group">
                <label for="rw-oem">OEM Part # (MPN)</label>
                <input type="text" id="rw-oem" class="input mono" value="${esc(item.oem_part_number)}" placeholder="Blank if unstamped" />
              </div>
              <div class="form-group">
                <label for="rw-hollander">Hollander / Interchange # (R1)</label>
                <input type="text" id="rw-hollander" class="input mono" value="${esc(item.hollander_number || item.interchange_number)}" />
              </div>
            </div>

            <div class="grid-4">
              <div class="form-group">
                <label for="rw-years">Years</label>
                <input type="text" id="rw-years" class="input" value="${esc(item.fitment_years)}" />
              </div>
              <div class="form-group">
                <label for="rw-make">Make</label>
                <input type="text" id="rw-make" class="input" value="${esc(item.fitment_make)}" />
              </div>
              <div class="form-group">
                <label for="rw-model">Model</label>
                <input type="text" id="rw-model" class="input" value="${esc(item.fitment_model)}" />
              </div>
              <div class="form-group">
                <label for="rw-engine">Engine (R2)</label>
                <input type="text" id="rw-engine" class="input" value="${esc(item.fitment_engine)}" />
              </div>
            </div>

            <div class="grid-4">
              <div class="form-group">
                <label for="rw-price">Part Price ($) *</label>
                <input type="number" step="0.01" min="0.01" id="rw-price" class="input mono" value="${Number(item.price_we_pull || 0)}" oninput="window.recalcRwBayInstall()" />
              </div>
              <div class="form-group">
                <label for="rw-labor">Book Labor Hrs *</label>
                <input type="number" step="0.25" min="0.25" id="rw-labor" class="input mono" value="${Number(item.labor_hours || item.install_labor_hours || 0)}" oninput="window.recalcRwBayInstall()" />
              </div>
              <div class="form-group">
                <label for="rw-install">Bay Install Total ($ @ $174.99/hr)</label>
                <input type="number" step="0.01" id="rw-install" class="input mono" value="${Number(item.bay_install_total || item.price_pull_install || 0).toFixed(2)}" readonly style="background:var(--bg-subtle);font-weight:800;" />
              </div>
              <div class="form-group">
                <label for="rw-qty">Qty (R22)</label>
                <input type="number" min="0" id="rw-qty" class="input mono" value="${Number(item.quantity ?? 1)}" />
              </div>
            </div>

            <div class="grid-4">
              <div class="form-group">
                <label for="rw-bin">Shop Bin / Yard Location</label>
                <input type="text" id="rw-bin" class="input mono" value="${esc(item.bin_location)}" />
              </div>
              <div class="form-group">
                <label for="rw-weight">Weight (lb)</label>
                <input type="number" step="0.1" id="rw-weight" class="input mono" value="${Number(item.weight_lbs || 0)}" />
              </div>
              <div class="form-group">
                <label for="rw-len">L (in)</label>
                <input type="number" id="rw-len" class="input mono" value="${Number(item.length_in || 0)}" />
              </div>
              <div class="form-group">
                <label for="rw-wid">W × H (in)</label>
                <div style="display:flex;gap:0.25rem;">
                  <input type="number" id="rw-wid" class="input mono" value="${Number(item.width_in || 0)}" title="Width (in)" />
                  <input type="number" id="rw-hgt" class="input mono" value="${Number(item.height_in || 0)}" title="Height (in)" />
                </div>
              </div>
            </div>

            <div class="grid-2">
              <div class="form-group">
                <label for="rw-ship-class">Shipping Profile</label>
                <select id="rw-ship-class" class="select">
                  <option value="parcel_calculated" ${item.shipping_class !== 'local_pickup_only' ? 'selected' : ''}>Calculated Parcel + $10 Handling (&lt;70 lb)</option>
                  <option value="local_pickup_only" ${item.shipping_class === 'local_pickup_only' ? 'selected' : ''}>Local Pickup Only — 98467 (70+ lb / Oversize)</option>
                </select>
              </div>
              <div class="form-group">
                <label for="rw-status">Catalog Status</label>
                <select id="rw-status" class="select">
                  <option value="active" ${item.status === 'active' ? 'selected' : ''}>Active</option>
                  <option value="pending_verification" ${item.status === 'pending_verification' ? 'selected' : ''}>Pending Verification</option>
                  <option value="sold" ${item.status === 'sold' ? 'selected' : ''}>Sold</option>
                  <option value="archived" ${item.status === 'archived' ? 'selected' : ''}>Archived</option>
                </select>
              </div>
            </div>

            <div class="form-group">
              <label for="rw-bay-disclaimer">Item-Specific Bay Installation Quote &amp; Condition Disclaimer (Embedded on Shopify/Google/Meta/Crosslist/CL; Auto-Stripped on eBay US)</label>
              <textarea id="rw-bay-disclaimer" class="textarea" rows="3">${esc(item.bay_install_disclaimer || '')}</textarea>
            </div>

            <div class="form-group">
              <label for="rw-desc">Universal Description</label>
              <textarea id="rw-desc" class="textarea" rows="3">${esc(item.description)}</textarea>
            </div>

            <div class="form-group">
              <label for="rw-defect">Defect Disclosure / Condition Inspection Note (R21 — Actual Defects or Blank)</label>
              <input type="text" id="rw-defect" class="input" value="${esc(item.defect_disclosure)}" />
            </div>

            <!-- Root Cause Capture + 1-Click Hard-Code Into Intake & Pipeline -->
            <div class="form-group" style="background:rgba(124,58,237,0.06);padding:0.8rem;border-radius:8px;border:1px solid rgba(124,58,237,0.28);">
              <label for="rw-root-cat" style="color:#6d28d9;font-weight:800;">🔒 Root Cause Capture &amp; 1-Click Pipeline Hard-Coding (Never Recur)</label>
              <div class="grid-2" style="margin-bottom:0.45rem;">
                <select id="rw-root-cat" class="select" style="font-size:0.8rem;">
                  <option value="">-- Select Root Cause (If You Edited Anything) --</option>
                  ${rootCats.map((rc) => `<option value="${esc(rc.key)}" ${item.root_cause_category === rc.key ? 'selected' : ''}>${esc(rc.label)}</option>`).join('')}
                </select>
                <input type="text" id="rw-root-kw" class="input" style="font-size:0.8rem;" placeholder="Apply to keyword(s) (blank = all future intake)" />
              </div>
              <input type="text" id="rw-root-notes" class="input" style="margin-bottom:0.45rem;font-size:0.8rem;" value="${esc(item.root_cause_notes)}" placeholder="Root cause & permanent prevention rule (e.g. Always mark transfer cases Local Pickup 85lb)" />
              <textarea id="rw-notes" class="textarea" rows="2" placeholder="Item-specific manual review note...">${esc(item.review_notes)}</textarea>
              <div style="margin-top:0.5rem;display:flex;gap:0.45rem;flex-wrap:wrap;">
                <button type="button" class="btn btn-dark btn-sm" style="background:#6d28d9;border-color:#6d28d9;" onclick="window.hardcodeCurrentFixIntoPipeline()">🔒 1-Click Hard-Code Fix Into Intake, Gemini &amp; All Exports</button>
                <button type="button" class="btn btn-outline btn-sm" onclick="window.promoteCurrentNoteToGlobalRule()">⚙ Custom Rule Builder</button>
              </div>
            </div>

            <div style="display:flex;gap:0.5rem;flex-wrap:wrap;">
              <button type="submit" class="btn btn-primary" style="flex:2;${canApprove ? '' : 'opacity:0.65;background:#94a3b8;border-color:#94a3b8;'}" title="${canApprove ? 'Approve & push live' : 'Fix all BLOCK/HOLD rules above first (or save edits below to re-evaluate)'}">
                ${canApprove ? '✓ Approve & Push Live → Next' : `⛔ Approve Blocked (${hardBlockTotal} Hard Rule(s)) — Save Fixes First`}
              </button>
              <button type="button" class="btn btn-dark" style="flex:1;" onclick="window.saveRwCurrentItem('needs_fix', true)">✕ Deny (Needs Fix) → Next</button>
              <button type="button" class="btn btn-outline" style="${ur.requires_safety_hold ? 'border-color:#991b1b;color:#991b1b;font-weight:800;' : ''}" onclick="window.saveRwCurrentItem('hold', true)">🛑 Safety Hold</button>
              <button type="button" id="btn-rw-delete-sku" class="btn btn-outline" style="border-color:#dc2626;color:#dc2626;font-weight:800;" title="Permanently delete this SKU from DB, Shopify, and all feeds" onclick="window.deleteRwCurrentItem()">🗑 Delete SKU</button>
            </div>
          </form>
        </div>
      </div>
    `;
  }

  function renderRulesSubview() {
    const body = document.getElementById('rw-subview-body');
    if (!body) return;
    const preview = rwState.lastPropagationPreview;

    body.innerHTML = `
      <div class="grid-2" style="align-items:start;">
        <div class="surface-card">
          <div class="eyebrow-label" style="color:#7c3aed;">CHANGE ONCE → IMPLEMENT EVERYWHERE</div>
          <h3 style="margin-top:0;">Create Global Propagation Rule</h3>
          <p style="font-size:0.81rem;color:var(--text-secondary);margin-top:0;">
            Every enabled rule applies automatically to: <strong>existing SKUs</strong> (via Propagate), <strong>all Intake Windows &amp; Gemini Vision prompts</strong>, <strong>Web &amp; Mobile App</strong>, <strong>Shopify</strong>, and <strong>every current &amp; future platform export</strong>.
          </p>
          <form id="rw-rule-create-form" onsubmit="event.preventDefault();window.createRwGlobalRule();">
            <div class="form-group">
              <label for="rwr-name">Rule Name *</label>
              <input type="text" id="rwr-name" class="input" required placeholder="e.g. Force all Sunroof Assemblies to Local Pickup Only (65lb)" />
            </div>
            <div class="grid-2">
              <div class="form-group">
                <label for="rwr-type">Rule Action Type *</label>
                <select id="rwr-type" class="select" onchange="window.renderRwRuleActionFields()">
                  <option value="intake_policy_note">Standing Intake &amp; Gemini AI Directive</option>
                  <option value="title_replace">Title Find &amp; Replace</option>
                  <option value="description_append">Append Text to All Descriptions</option>
                  <option value="description_replace">Description Find &amp; Replace</option>
                  <option value="shipping_override">Shipping Class / Weight / Dims Override</option>
                  <option value="pricing_rule">Pricing Floor / Rounding / Bay Labor Rule</option>
                  <option value="category_override">Category Override</option>
                  <option value="field_default">Field Default / Overwrite (Brand, Bin, Condition, Defect)</option>
                  <option value="platform_rule">Platform Include / Exclude Toggle</option>
                </select>
              </div>
              <div class="form-group">
                <label for="rwr-source-sku">Inspired By SKU (Optional)</label>
                <input type="text" id="rwr-source-sku" class="input mono" placeholder="ALD-..." />
              </div>
            </div>

            <div style="padding:0.65rem;border-radius:8px;background:var(--bg-subtle);border:1px solid var(--border-light);margin-bottom:0.8rem;">
              <div style="font-size:0.74rem;font-weight:800;margin-bottom:0.45rem;">OPTIONAL SCOPE FILTER (LEAVE BLANK TO APPLY TO ALL ITEMS)</div>
              <div class="grid-3">
                <div class="form-group" style="margin-bottom:0.35rem;">
                  <label for="rwr-scope-kw">Keyword(s) (comma-sep)</label>
                  <input type="text" id="rwr-scope-kw" class="input" placeholder="e.g. sunroof, axle, ecm" />
                </div>
                <div class="form-group" style="margin-bottom:0.35rem;">
                  <label for="rwr-scope-make">Vehicle Make</label>
                  <input type="text" id="rwr-scope-make" class="input" placeholder="e.g. Toyota" />
                </div>
                <div class="form-group" style="margin-bottom:0.35rem;">
                  <label for="rwr-scope-ship">Shipping Class</label>
                  <select id="rwr-scope-ship" class="select">
                    <option value="all">Any</option>
                    <option value="parcel_calculated">Parcel Only</option>
                    <option value="local_pickup_only">Local Pickup Only</option>
                  </select>
                </div>
              </div>
            </div>

            <div id="rwr-dynamic-action-fields"></div>

            <button type="submit" class="btn btn-primary" style="width:100%;">+ Save Global Rule</button>
          </form>
        </div>

        <div style="display:flex;flex-direction:column;gap:1rem;">
          <div class="surface-card" style="border-left:4px solid #16a34a;">
            <div class="eyebrow-label" style="color:#16a34a;">1-CLICK SYSTEM-WIDE IMPLEMENTATION</div>
            <h3 style="margin-top:0;">Propagate Active Rules Across Entire Ecosystem</h3>
            <p style="font-size:0.8rem;color:var(--text-secondary);margin-top:0;">
              Preview exact item changes first (dry run), then commit across all SKUs, intake windows, storefront, and every marketplace export.
            </p>
            <div style="display:flex;gap:0.5rem;flex-wrap:wrap;align-items:center;margin-bottom:0.6rem;">
              <button type="button" class="btn btn-outline btn-sm" onclick="window.runRwPropagate(true)">🔍 Preview Impact (Dry Run)</button>
              <button type="button" class="btn btn-primary btn-sm" onclick="window.runRwPropagate(false)">🚀 Apply All Active Rules Now</button>
              <label style="font-size:0.76rem;display:flex;align-items:center;gap:0.3rem;cursor:pointer;">
                <input type="checkbox" id="rwr-prop-shopify-chk" checked />
                Also Push Modified SKUs to Shopify Live
              </label>
            </div>
            ${preview ? `
              <div style="padding:0.65rem 0.8rem;border-radius:8px;background:var(--bg-subtle);border:1px solid var(--border-light);font-size:0.79rem;">
                <strong>${preview.dry_run ? 'DRY-RUN PREVIEW' : 'PROPAGATION COMPLETE'}:</strong>
                Scanned ${preview.total_scanned} SKUs across ${preview.rules_evaluated} active rule(s) →
                <strong>${preview.impacted_count} item(s) ${preview.dry_run ? 'will change' : 'updated'}</strong>
                ${preview.shopify_synced ? ` • Shopify synced: ${preview.shopify_synced}` : ''}.
                ${(preview.impacted_preview || []).length > 0 ? `
                  <div style="max-height:140px;overflow-y:auto;margin-top:0.45rem;">
                    ${preview.impacted_preview.slice(0, 12).map((p) => `
                      <div style="font-size:0.74rem;padding:0.2rem 0;border-top:1px dashed var(--border-light);">
                        <code class="mono">${esc(p.sku)}</code>: ${esc(p.changes.map((c) => `${c.field} (${c.before} → ${c.after})`).join('; '))}
                      </div>
                    `).join('')}
                  </div>` : ''}
              </div>` : ''}
          </div>

          <div class="surface-card">
            <h3 style="margin-top:0;">Saved Global Change Rules (${rwState.rules.length})</h3>
            ${rwState.rules.length === 0
              ? '<p style="font-size:0.82rem;color:var(--text-secondary);">No global rules created yet. Add one on the left or click Hard-Code Fix while reviewing items 1-by-1.</p>'
              : `<div style="display:flex;flex-direction:column;gap:0.55rem;max-height:380px;overflow-y:auto;">
                  ${rwState.rules.map((r) => `
                    <div style="padding:0.65rem 0.75rem;border-radius:8px;border:1px solid var(--border-light);background:${r.enabled ? '#fff' : 'var(--bg-subtle)'};opacity:${r.enabled ? '1' : '0.68'};">
                      <div style="display:flex;justify-content:space-between;align-items:center;gap:0.5rem;flex-wrap:wrap;">
                        <div>
                          <span class="badge ${r.enabled ? 'badge-ok' : 'badge-dark'}">${esc(r.rule_type)}</span>
                          <strong style="margin-left:0.35rem;font-size:0.85rem;">${esc(r.name)}</strong>
                        </div>
                        <div style="display:flex;gap:0.35rem;">
                          <button type="button" class="btn btn-outline btn-sm" onclick="window.toggleRwRule(${r.id}, ${!r.enabled})">${r.enabled ? 'Pause' : 'Enable'}</button>
                          <button type="button" class="btn btn-outline btn-sm" onclick="window.deleteRwRule(${r.id})">✕</button>
                        </div>
                      </div>
                      <div style="font-size:0.75rem;color:var(--text-secondary);margin-top:0.3rem;">
                        Scope: <code>${esc(JSON.stringify(r.scope_match || {}))}</code> • Action: <code>${esc(JSON.stringify(r.action_payload || {}))}</code>
                        ${r.last_applied_at ? ` • Last run: ${esc(r.last_applied_at.slice(0, 16))} (${r.last_applied_count} SKUs)` : ''}
                      </div>
                    </div>
                  `).join('')}
                </div>`}
          </div>

          <div class="surface-card">
            <h4 style="margin-top:0;">Live Standing Directives Injected Into Gemini Vision &amp; Intake Windows</h4>
            <pre class="mono" style="margin:0;white-space:pre-wrap;font-size:0.74rem;background:var(--bg-subtle);padding:0.65rem;border-radius:6px;max-height:180px;overflow-y:auto;">${esc(rwState.intakeDirectives || '(No standing intake directives active yet — hard-code any root-cause fix to enforce it on every future camera snap & batch intake!)')}</pre>
          </div>
        </div>
      </div>
    `;

    window.renderRwRuleActionFields();
  }

  function renderPlatformsSubview() {
    const body = document.getElementById('rw-subview-body');
    if (!body) return;
    const groups = [
      ['active', '🟢 Active Now (Live Channels)', '#16a34a'],
      ['planned', '🟡 Planned Soon (Ready to Activate)', '#d97706'],
      ['future', '🔵 Future / On-Deck (Universal Canonical Ready)', '#2563eb']
    ];

    body.innerHTML = `
      <div class="surface-card" style="margin-bottom:1rem;border-left:4px solid #7c3aed;">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:1rem;flex-wrap:wrap;">
          <div>
            <div class="eyebrow-label" style="color:#7c3aed;">FUTURE-PROOF UNIVERSAL CANONICAL FEED • MAKE / ZAPIER / N8N / GOOGLE SHEETS</div>
            <h3 style="margin:0.15rem 0 0.25rem;">Connect Any Current, Planned, or Future Platform in 1 Click</h3>
            <p style="margin:0;font-size:0.81rem;color:var(--text-secondary);">
              Every manual review approval pushes live to Shopify and updates both platform-specific feeds AND these Universal Canonical JSON/CSV endpoints immediately.
            </p>
          </div>
          <div style="display:flex;gap:0.45rem;flex-wrap:wrap;">
            <a href="/api/exports/universal.csv" download="aldridge-universal-canonical.csv" class="btn btn-primary btn-sm">⬇ Universal Master CSV</a>
            <a href="/api/exports/universal.json" target="_blank" rel="noopener" class="btn btn-dark btn-sm">🔗 Open Universal JSON</a>
            <button type="button" class="btn btn-outline btn-sm" onclick="window.copyRwUrl(window.location.origin + '/api/exports/universal.csv')">📋 Copy Sheets/CSV URL</button>
            <button type="button" class="btn btn-outline btn-sm" onclick="window.copyRwUrl(window.location.origin + '/api/exports/universal.json')">📋 Copy Automation JSON URL</button>
          </div>
        </div>
      </div>

      ${groups.map(([stageKey, title, color]) => {
        const list = rwState.platforms.filter((p) => p.stage === stageKey);
        return `
          <div class="surface-card" style="margin-bottom:1rem;border-left:4px solid ${color};">
            <h3 style="margin-top:0;">${title} (${list.length})</h3>
            <div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(310px,1fr));gap:0.75rem;">
              ${list.map((p) => `
                <div style="padding:0.75rem;border-radius:8px;background:var(--bg-subtle);border:1px solid var(--border-light);display:flex;flex-direction:column;gap:0.45rem;">
                  <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:0.5rem;">
                    <div>
                      <strong style="font-size:0.88rem;">${esc(p.name)}</strong>
                      <div style="font-size:0.72rem;color:var(--text-secondary);">Mode: <code>${esc(p.sync_mode)}</code> • Max Title: ${p.max_title_len} • ${p.parcel_only ? 'Parcel <70lb Only' : 'Parcel + Local'}</div>
                    </div>
                    <select class="select" style="width:auto;font-size:0.72rem;padding:0.2rem 0.4rem;" onchange="window.updateRwPlatform('${esc(p.key)}', { stage: this.value })">
                      <option value="active" ${p.stage === 'active' ? 'selected' : ''}>Active</option>
                      <option value="planned" ${p.stage === 'planned' ? 'selected' : ''}>Planned</option>
                      <option value="future" ${p.stage === 'future' ? 'selected' : ''}>Future</option>
                    </select>
                  </div>
                  <p style="margin:0;font-size:0.77rem;color:var(--text-secondary);">${esc(p.automation_notes)}</p>
                  <div style="display:flex;gap:0.35rem;flex-wrap:wrap;margin-top:auto;">
                    ${p.export_endpoint ? `<a href="${esc(p.export_endpoint)}" target="_blank" rel="noopener" class="btn btn-outline btn-sm" style="font-size:0.72rem;">Open / Download Feed ↗</a>` : ''}
                    ${p.export_endpoint ? `<button type="button" class="btn btn-outline btn-sm" style="font-size:0.72rem;" onclick="window.copyRwUrl(window.location.origin + '${esc(p.export_endpoint)}')">📋 Copy URL</button>` : ''}
                  </div>
                </div>
              `).join('')}
            </div>
          </div>`;
      }).join('')}
    `;
  }

  /* ==================== GLOBAL HANDLERS ==================== */
  window.ensureItemReviewWorkspaceLoaded = function () {
    loadReviewWorkspace();
  };

  window.refreshReviewWorkspace = function () {
    const cur = rwState.items[rwState.currentIndex];
    loadReviewWorkspace(cur ? cur.sku : null);
  };

  window.setRwSubview = function (view) {
    rwState.subview = view;
    renderWorkspace();
  };

  window.setRwFilter = function (key, val) {
    rwState.filters[key] = val;
    rwState.currentIndex = 0;
    loadReviewWorkspace();
  };

  let searchTimer = null;
  window.setRwSearchDebounced = function (val) {
    rwState.filters.search = val;
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      rwState.currentIndex = 0;
      loadReviewWorkspace();
    }, 240);
  };

  window.resetRwFilters = function () {
    rwState.filters = { review_status: 'all', tier: 'top200', shipping_class: 'all', rule: 'all', ruleset_state: 'all', sort: 'price_desc', search: '' };
    rwState.currentIndex = 0;
    loadReviewWorkspace();
  };

  window.openRwPhotoLightbox = function (url) {
    const box = document.getElementById('rw-photo-lightbox');
    const img = document.getElementById('rw-photo-lightbox-img');
    if (box && img && url) {
      img.src = url;
      box.style.display = 'flex';
    }
  };

  window.closeRwPhotoLightbox = function () {
    const box = document.getElementById('rw-photo-lightbox');
    if (box) box.style.display = 'none';
  };

  window.runRwCatalogSweep = async function () {
    const btn = document.getElementById('btn-rw-run-sweep');
    if (btn) { btn.disabled = true; btn.textContent = '⏳ Running 31-Rule Sweep...'; }
    try {
      const res = await apiJson('/api/review-workspace/sweep/run', {
        method: 'POST',
        body: JSON.stringify({ trigger_source: 'manual', actor: 'Chris Aldridge' })
      });
      const sw = res.sweep || {};
      rwState.latestSweep = sw;
      toast(
        `✓ 31-Rule Sweep ${sw.run_code || ''}: ${sw.total_scanned || 0} scanned • ${sw.clean_count || 0} clean • ${sw.blocked_count || 0} blocked • ${sw.hold_count || 0} safety holds • ${sw.drift_count || 0} R17 drift.`,
        'ok'
      );
      const cur = rwState.items[rwState.currentIndex]?.sku || null;
      await loadReviewWorkspace(cur);
    } catch (err) {
      toast(`Sweep failed: ${err.message}`, 'err');
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = '🧹 Run 31-Rule Sweep Now'; }
    }
  };

  window.runRwBatchDecision = async function (action) {
    const ruleId = action === 'deny_by_rule'
      ? (document.getElementById('rw-batch-deny-rule')?.value || 'R1')
      : '';
    const promptMsg = action === 'approve_all_clean'
      ? `Approve ALL clean items in the current tier (${rwState.filters.tier || 'all'}) that pass every hard BLOCK/HOLD universal rule with verified price & labor?\n\n(Blocked and Safety Hold items are automatically skipped.)`
      : action === 'hold_all_safety'
        ? 'Move ALL items flagged with R18 Safety Hold into HOLD status (physical inspection required)?'
        : `Deny (Needs Fix) ALL items currently failing ${ruleId}?`;
    if (!confirm(promptMsg)) return;

    try {
      const res = await apiJson('/api/review-workspace/batch-decision', {
        method: 'POST',
        body: JSON.stringify({
          action,
          rule_id: ruleId,
          tier: rwState.filters.tier || 'all',
          sync_shopify: action === 'approve_all_clean' && rwState.syncShopifyOnSave,
          actor: 'Chris Aldridge'
        })
      });
      toast(
        `✓ Batch ${action}${ruleId ? ` (${ruleId})` : ''}: updated ${res.affected_count || 0} SKU(s), skipped ${res.skipped_count || 0}.`,
        'ok'
      );
      const cur = rwState.items[rwState.currentIndex]?.sku || null;
      await loadReviewWorkspace(cur);
    } catch (err) {
      toast(`Batch action failed: ${err.message}`, 'err');
    }
  };

  window.stepRwItem = function (delta) {
    const next = rwState.currentIndex + delta;
    if (next >= 0 && next < rwState.items.length) {
      rwState.currentIndex = next;
      rwState.selectedPhotoIdx = 0;
      renderReviewerSubview();
    }
  };

  window.selectRwPhoto = function (idx) {
    rwState.selectedPhotoIdx = idx;
    renderReviewerSubview();
  };

  window.toggleRwShopifySync = function (checked) {
    rwState.syncShopifyOnSave = Boolean(checked);
  };

  window.recalcRwBayInstall = function () {
    const price = Number(document.getElementById('rw-price')?.value || 0);
    const hrs = Number(document.getElementById('rw-labor')?.value || 0);
    const instEl = document.getElementById('rw-install');
    if (instEl) {
      const total = price + hrs * 174.99;
      instEl.value = Number.isFinite(total) ? total.toFixed(2) : '0.00';
    }
  };

  window.runRwBackfillPricingLabor = async function () {
    const btn = document.getElementById('btn-rw-backfill-pl');
    if (btn) { btn.disabled = true; btn.textContent = '⏳ Backfilling Pricing & Book Labor...'; }
    try {
      const res = await apiJson('/api/review-workspace/backfill-pricing-labor', {
        method: 'POST',
        body: JSON.stringify({ dry_run: false, sync_shopify: true, push_all_to_shopify: false })
      });
      toast(`✓ Backfilled ${res.updated_count}/${res.total_active_scanned} active SKUs (${res.core_items_count} cores) with item-specific market pricing, book labor & bay disclaimers!`, 'ok');
      const cur = rwState.items[rwState.currentIndex]?.sku || null;
      await loadReviewWorkspace(cur);
    } catch (err) {
      toast(`Backfill failed: ${err.message}`, 'err');
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = '💰 Backfill All SKUs Pricing & Labor'; }
    }
  };

  window.saveRwCurrentItem = async function (reviewStatus, advanceNext = true) {
    const item = rwState.items[rwState.currentIndex];
    if (!item) return;
    const partPrice = Number(document.getElementById('rw-price')?.value || 0);
    const laborHours = Number(document.getElementById('rw-labor')?.value || 0);
    if (reviewStatus === 'approved') {
      if (!Number.isFinite(partPrice) || partPrice <= 0) {
        toast('Approval Blocked: Enter a verified item-specific Part Price (> $0) first.', 'err');
        return;
      }
      if (!Number.isFinite(laborHours) || laborHours <= 0) {
        toast('Approval Blocked: Enter verified item-specific Book Labor Hours (> 0) first.', 'err');
        return;
      }
    }
    const payload = {
      title: document.getElementById('rw-title')?.value,
      category: document.getElementById('rw-category')?.value,
      condition: document.getElementById('rw-condition')?.value,
      condition_grade: document.getElementById('rw-condition-grade')?.value,
      brand: document.getElementById('rw-brand')?.value,
      oem_part_number: document.getElementById('rw-oem')?.value,
      hollander_number: document.getElementById('rw-hollander')?.value,
      bin_location: document.getElementById('rw-bin')?.value,
      fitment_years: document.getElementById('rw-years')?.value,
      fitment_make: document.getElementById('rw-make')?.value,
      fitment_model: document.getElementById('rw-model')?.value,
      fitment_engine: document.getElementById('rw-engine')?.value,
      price_we_pull: partPrice,
      install_labor_hours: laborHours,
      labor_hours: laborHours,
      bay_install_disclaimer: document.getElementById('rw-bay-disclaimer')?.value || '',
      pricing_labor_verified: partPrice > 0 && laborHours > 0,
      quantity: Number(document.getElementById('rw-qty')?.value ?? 1),
      weight_lbs: Number(document.getElementById('rw-weight')?.value || 0),
      length_in: Number(document.getElementById('rw-len')?.value || 0),
      width_in: Number(document.getElementById('rw-wid')?.value || 0),
      height_in: Number(document.getElementById('rw-hgt')?.value || 0),
      shipping_class: document.getElementById('rw-ship-class')?.value,
      status: document.getElementById('rw-status')?.value,
      description: document.getElementById('rw-desc')?.value,
      defect_disclosure: document.getElementById('rw-defect')?.value,
      review_notes: document.getElementById('rw-notes')?.value || '',
      root_cause_category: document.getElementById('rw-root-cat')?.value || '',
      root_cause_notes: document.getElementById('rw-root-notes')?.value || '',
      review_status: reviewStatus,
      sync_shopify: rwState.syncShopifyOnSave
    };

    try {
      const res = await apiJson(`/api/review-workspace/item/${encodeURIComponent(item.sku)}`, {
        method: 'PUT',
        body: JSON.stringify(payload)
      });
      rwState.lastLiveSyncReport = { sku: item.sku, ...(res.live_sync_report || {}) };
      const feedOk = res.live_sync_report?.feeds?.all_channels_clean;
      toast(`Saved ${item.sku} (${reviewStatus.toUpperCase()}) • ${res.diffs?.length || 0} edit(s) • All feeds ${feedOk ? 'CLEAN' : 'CHECK WARNINGS'}`, feedOk ? 'ok' : 'err');
      const nextIdx = advanceNext ? Math.min(rwState.currentIndex + 1, Math.max(0, rwState.items.length - 1)) : rwState.currentIndex;
      const nextSku = rwState.items[nextIdx]?.sku;
      await loadReviewWorkspace(advanceNext && nextSku !== item.sku ? nextSku : item.sku);
    } catch (err) {
      toast(`Save failed: ${err.message}`, 'err');
    }
  };

  function findNextUnreviewedSkuAfter(currentIdx, excludedSku) {
    const list = rwState.items || [];
    const excl = String(excludedSku || '').toUpperCase();
    const isUnreviewed = (it) =>
      it &&
      String(it.sku || '').toUpperCase() !== excl &&
      String(it.review_status || 'unreviewed').toLowerCase() === 'unreviewed';
    // 1. Scan forward from currentIdx + 1 for the next unreviewed item
    for (let i = currentIdx + 1; i < list.length; i++) {
      if (isUnreviewed(list[i])) return list[i].sku;
    }
    // 2. Wrap around from 0 .. currentIdx - 1 for any earlier unreviewed item
    for (let i = 0; i < currentIdx; i++) {
      if (isUnreviewed(list[i])) return list[i].sku;
    }
    // 3. Fallback: next remaining item in queue (or previous if deleting the last item)
    for (let i = currentIdx + 1; i < list.length; i++) {
      if (list[i] && String(list[i].sku || '').toUpperCase() !== excl) return list[i].sku;
    }
    for (let i = currentIdx - 1; i >= 0; i--) {
      if (list[i] && String(list[i].sku || '').toUpperCase() !== excl) return list[i].sku;
    }
    return null;
  }

  window.deleteRwCurrentItem = async function () {
    const item = rwState.items[rwState.currentIndex];
    if (!item) return;
    const priceLabel = Number(item.price_we_pull || 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const ok = window.confirm(
      `PERMANENTLY DELETE SKU?\n\n` +
      `SKU: ${item.sku}\n` +
      `Title: ${item.title || '(Untitled)'}\n` +
      `Price: $${priceLabel}\n\n` +
      `This will permanently delete the SKU from inventory_items and item_review_audits, remove/archive it on Shopify and all public storefront/marketplace feeds, and persist across Render deploys. This cannot be undone.\n\n` +
      `Click OK to permanently delete this SKU.`
    );
    if (!ok) return;

    const btn = document.getElementById('btn-rw-delete-sku');
    if (btn) {
      btn.disabled = true;
      btn.textContent = 'Deleting...';
    }

    const nextUnreviewedSku = findNextUnreviewedSkuAfter(rwState.currentIndex, item.sku);
    const reasonNote = document.getElementById('rw-notes')?.value?.trim() || 'Permanent Delete SKU from /review';

    try {
      const res = await apiJson(`/api/review-workspace/item/${encodeURIComponent(item.sku)}`, {
        method: 'DELETE',
        body: JSON.stringify({
          confirm: true,
          sync_shopify: true,
          deleted_by: 'Chris Aldridge',
          reason: reasonNote
        })
      });
      rwState.lastLiveSyncReport = { sku: item.sku, ...(res.live_sync_report || { review_status: 'deleted' }) };
      const shopifyTag = res.shopify_delete?.shopify_action || 'deleted';
      toast(`Permanently deleted ${item.sku} (DB + Shopify: ${shopifyTag}) — advancing to next unreviewed item.`, 'ok');
      await loadReviewWorkspace(nextUnreviewedSku);
    } catch (err) {
      toast(`Delete failed: ${err.message}`, 'err');
      if (btn) {
        btn.disabled = false;
        btn.textContent = '🗑 Delete SKU';
      }
    }
  };

  window.hardcodeCurrentFixIntoPipeline = async function () {
    const item = rwState.items[rwState.currentIndex];
    if (!item) return;
    const rootCat = document.getElementById('rw-root-cat')?.value || 'intake_policy_note';
    const rootNotes = document.getElementById('rw-root-notes')?.value.trim() || document.getElementById('rw-notes')?.value.trim() || '';
    const scopeKw = document.getElementById('rw-root-kw')?.value.trim() || '';

    // Auto-detect deterministic rule from edited fields on the current card
    let ruleType = 'intake_policy_note';
    let actionPayload = { instruction: rootNotes };
    const shipVal = document.getElementById('rw-ship-class')?.value;
    const weightVal = Number(document.getElementById('rw-weight')?.value || 0);
    const catVal = document.getElementById('rw-category')?.value.trim();
    const laborVal = Number(document.getElementById('rw-labor')?.value || 0);

    if (rootCat === 'shipping_weight_dim_error' || shipVal !== item.shipping_class || weightVal !== Number(item.weight_lbs || 0)) {
      ruleType = 'shipping_override';
      actionPayload = {
        shipping_class: shipVal,
        weight_lbs: weightVal,
        length_in: Number(document.getElementById('rw-len')?.value || 0),
        width_in: Number(document.getElementById('rw-wid')?.value || 0),
        height_in: Number(document.getElementById('rw-hgt')?.value || 0)
      };
    } else if (rootCat === 'category_or_taxonomy_error' && catVal) {
      ruleType = 'category_override';
      actionPayload = { category: catVal };
    } else if (rootCat === 'pricing_or_labor_mismatch' && laborVal > 0) {
      ruleType = 'pricing_rule';
      actionPayload = { install_labor_hours: laborVal };
    }

    if (!rootNotes && ruleType === 'intake_policy_note') {
      toast('Enter a Root Cause / Prevention Note first so we know what to hard-code into Intake & Gemini.', 'err');
      return;
    }

    try {
      const res = await apiJson('/api/review-workspace/hardcode-fix', {
        method: 'POST',
        body: JSON.stringify({
          sku: item.sku,
          root_cause_category: rootCat || 'description_or_policy_gap',
          root_cause_notes: rootNotes,
          rule_type: ruleType,
          scope_match: scopeKw ? { keyword: scopeKw } : {},
          action_payload: actionPayload,
          intake_instruction: rootNotes || `Apply ${ruleType} rule (${JSON.stringify(actionPayload)}) automatically when matching "${scopeKw || item.category}".`,
          auto_propagate: true,
          sync_shopify: rwState.syncShopifyOnSave
        })
      });
      toast(`🔒 Hard-coded ${res.created_rules?.length || 1} permanent rule(s) into Intake, Gemini & Exports! Healed ${res.propagation?.impacted_count || 0} SKU(s).`, 'ok');
      await loadReviewWorkspace(item.sku);
    } catch (err) {
      toast(`Hard-code failed: ${err.message}`, 'err');
    }
  };

  window.runRwValidationGate = async function () {
    const btn = document.getElementById('btn-run-validation-gate');
    if (btn) { btn.disabled = true; btn.textContent = 'Testing all channels...'; }
    try {
      const rep = await apiJson('/api/review-workspace/validation-gate', {
        method: 'POST',
        body: JSON.stringify({ limit: 50, min_target: 20, include_preview: true })
      });
      rwState.lastValidationRun = rep;
      toast(
        rep.overall_pass
          ? `✓ Validation Gate PASSED (${rep.tested_count} SKUs • 0 errors across Shopify, Crosslist, eBay, CL, Google, Meta & 16-Platform Feeds)`
          : `✕ Validation Gate caught ${rep.total_errors} error(s) — check red channel badges.`,
        rep.overall_pass ? 'ok' : 'err'
      );
      await loadReviewWorkspace(rwState.items[rwState.currentIndex]?.sku || null);
    } catch (err) {
      toast(`Validation Gate failed: ${err.message}`, 'err');
      if (btn) { btn.disabled = false; btn.textContent = '🧪 Run Multi-Platform Gate Test Now'; }
    }
  };

  window.promoteCurrentNoteToGlobalRule = function () {
    const item = rwState.items[rwState.currentIndex];
    const note = document.getElementById('rw-root-notes')?.value || document.getElementById('rw-notes')?.value || '';
    rwState.subview = 'rules';
    renderWorkspace();
    setTimeout(() => {
      const nameEl = document.getElementById('rwr-name');
      const srcEl = document.getElementById('rwr-source-sku');
      const instEl = document.getElementById('rwr-act-instruction');
      if (nameEl) nameEl.value = note ? note.slice(0, 72) : `Rule from ${item?.sku || 'review'}`;
      if (srcEl && item) srcEl.value = item.sku;
      if (instEl && note) instEl.value = note;
    }, 30);
  };

  window.renderRwRuleActionFields = function () {
    const box = document.getElementById('rwr-dynamic-action-fields');
    const type = document.getElementById('rwr-type')?.value || 'intake_policy_note';
    if (!box) return;
    if (type === 'intake_policy_note') {
      box.innerHTML = `<div class="form-group"><label for="rwr-act-instruction">Standing Instruction for All Intake Windows &amp; Gemini AI *</label><textarea id="rwr-act-instruction" class="textarea" rows="3" required placeholder="e.g. Always inspect mounting tabs and mention exact bulb/ballast inclusion on every headlight assembly."></textarea></div>`;
    } else if (type === 'title_replace' || type === 'description_replace') {
      box.innerHTML = `<div class="grid-2"><div class="form-group"><label for="rwr-act-find">Find Text *</label><input id="rwr-act-find" class="input" required placeholder="e.g. Assy" /></div><div class="form-group"><label for="rwr-act-replace">Replace With</label><input id="rwr-act-replace" class="input" placeholder="e.g. Assembly" /></div></div>`;
    } else if (type === 'description_append') {
      box.innerHTML = `<div class="form-group"><label for="rwr-act-text">Text to Append to Descriptions *</label><textarea id="rwr-act-text" class="textarea" rows="2" required placeholder="e.g. Verified OEM fitment — message your 17-digit VIN before ordering."></textarea></div>`;
    } else if (type === 'shipping_override') {
      box.innerHTML = `<div class="grid-2"><div class="form-group"><label for="rwr-act-ship">Shipping Class</label><select id="rwr-act-ship" class="select"><option value="">Auto by Weight</option><option value="parcel_calculated">Calculated Parcel</option><option value="local_pickup_only">Local Pickup Only (98467)</option></select></div><div class="form-group"><label for="rwr-act-weight">Weight (lbs, optional)</label><input type="number" step="0.1" id="rwr-act-weight" class="input mono" /></div></div><div class="grid-3"><div class="form-group"><label for="rwr-act-len">L (in)</label><input type="number" id="rwr-act-len" class="input mono" /></div><div class="form-group"><label for="rwr-act-wid">W (in)</label><input type="number" id="rwr-act-wid" class="input mono" /></div><div class="form-group"><label for="rwr-act-hgt">H (in)</label><input type="number" id="rwr-act-hgt" class="input mono" /></div></div>`;
    } else if (type === 'pricing_rule') {
      box.innerHTML = `<div class="grid-3"><div class="form-group"><label for="rwr-act-minprice">Min Price ($)</label><input type="number" step="0.01" id="rwr-act-minprice" class="input mono" /></div><div class="form-group"><label for="rwr-act-round">Rounding</label><select id="rwr-act-round" class="select"><option value="">None</option><option value=".99">End in .99</option><option value=".00">Whole Dollar .00</option></select></div><div class="form-group"><label for="rwr-act-labor">Bay Labor Hrs</label><input type="number" step="0.25" id="rwr-act-labor" class="input mono" /></div></div>`;
    } else if (type === 'category_override') {
      box.innerHTML = `<div class="form-group"><label for="rwr-act-cat">Target Category *</label><input id="rwr-act-cat" class="input" required placeholder="e.g. Lighting & Headlights" /></div>`;
    } else if (type === 'field_default') {
      box.innerHTML = `<div class="grid-3"><div class="form-group"><label for="rwr-act-field">Field</label><select id="rwr-act-field" class="select"><option value="defect_disclosure">Defect Disclosure</option><option value="fitment_notes">Fitment Notes</option><option value="brand">Brand</option><option value="bin_location">Bin Location</option><option value="condition">Condition</option></select></div><div class="form-group"><label for="rwr-act-val">Value *</label><input id="rwr-act-val" class="input" required /></div><div class="form-group"><label style="margin-top:1.4rem;display:flex;gap:0.35rem;align-items:center;"><input type="checkbox" id="rwr-act-overwrite" /> Overwrite existing</label></div></div>`;
    } else if (type === 'platform_rule') {
      box.innerHTML = `<div class="grid-2"><div class="form-group"><label for="rwr-act-plat">Platform Key</label><select id="rwr-act-plat" class="select">${rwState.platforms.map((p) => `<option value="${esc(p.key)}">${esc(p.name)}</option>`).join('')}</select></div><div class="form-group"><label for="rwr-act-plat-en">Action</label><select id="rwr-act-plat-en" class="select"><option value="true">Include / Enable</option><option value="false">Exclude / Suppress</option></select></div></div>`;
    }
  };

  window.createRwGlobalRule = async function () {
    const type = document.getElementById('rwr-type')?.value;
    const scope = {
      keyword: document.getElementById('rwr-scope-kw')?.value.trim() || '',
      fitment_make: document.getElementById('rwr-scope-make')?.value.trim() || '',
      shipping_class: document.getElementById('rwr-scope-ship')?.value || 'all'
    };
    const action = {};
    if (type === 'intake_policy_note') action.instruction = document.getElementById('rwr-act-instruction')?.value.trim();
    else if (type === 'title_replace' || type === 'description_replace') {
      action.find = document.getElementById('rwr-act-find')?.value;
      action.replace = document.getElementById('rwr-act-replace')?.value ?? '';
    } else if (type === 'description_append') action.text = document.getElementById('rwr-act-text')?.value.trim();
    else if (type === 'shipping_override') {
      action.shipping_class = document.getElementById('rwr-act-ship')?.value || '';
      action.weight_lbs = document.getElementById('rwr-act-weight')?.value || '';
      action.length_in = document.getElementById('rwr-act-len')?.value || '';
      action.width_in = document.getElementById('rwr-act-wid')?.value || '';
      action.height_in = document.getElementById('rwr-act-hgt')?.value || '';
    } else if (type === 'pricing_rule') {
      action.min_price = document.getElementById('rwr-act-minprice')?.value || '';
      action.round_ending = document.getElementById('rwr-act-round')?.value || '';
      action.install_labor_hours = document.getElementById('rwr-act-labor')?.value || '';
    } else if (type === 'category_override') action.category = document.getElementById('rwr-act-cat')?.value.trim();
    else if (type === 'field_default') {
      action.field = document.getElementById('rwr-act-field')?.value;
      action.value = document.getElementById('rwr-act-val')?.value.trim();
      action.overwrite = Boolean(document.getElementById('rwr-act-overwrite')?.checked);
    } else if (type === 'platform_rule') {
      action.platform_key = document.getElementById('rwr-act-plat')?.value;
      action.enabled = document.getElementById('rwr-act-plat-en')?.value !== 'false';
    }

    try {
      await apiJson('/api/review-workspace/rules', {
        method: 'POST',
        body: JSON.stringify({
          name: document.getElementById('rwr-name')?.value.trim(),
          rule_type: type,
          scope_match: scope,
          action_payload: action,
          source_sku: document.getElementById('rwr-source-sku')?.value.trim() || ''
        })
      });
      toast('Global Rule saved! Now active for intake windows + ready to propagate.', 'ok');
      await loadReviewWorkspace();
    } catch (err) {
      toast(`Rule error: ${err.message}`, 'err');
    }
  };

  window.toggleRwRule = async function (id, enabled) {
    try {
      await apiJson(`/api/review-workspace/rules/${id}`, { method: 'PUT', body: JSON.stringify({ enabled }) });
      await loadReviewWorkspace();
    } catch (err) {
      toast(err.message, 'err');
    }
  };

  window.deleteRwRule = async function (id) {
    if (!confirm('Delete this global rule?')) return;
    try {
      await apiJson(`/api/review-workspace/rules/${id}`, { method: 'DELETE' });
      await loadReviewWorkspace();
    } catch (err) {
      toast(err.message, 'err');
    }
  };

  window.runRwPropagate = async function (dryRun) {
    const syncShopify = Boolean(document.getElementById('rwr-prop-shopify-chk')?.checked);
    try {
      const res = await apiJson('/api/review-workspace/propagate', {
        method: 'POST',
        body: JSON.stringify({ dry_run: dryRun, sync_shopify: syncShopify })
      });
      rwState.lastPropagationPreview = res;
      toast(dryRun ? `Dry-run: ${res.impacted_count} SKU(s) would update.` : `Propagated to ${res.impacted_count} SKU(s) + all intake & export pipelines!`, 'ok');
      await loadReviewWorkspace();
    } catch (err) {
      toast(`Propagation failed: ${err.message}`, 'err');
    }
  };

  window.updateRwPlatform = async function (key, patch) {
    try {
      await apiJson(`/api/platforms/registry/${encodeURIComponent(key)}`, { method: 'PUT', body: JSON.stringify(patch) });
      toast(`Updated ${key} platform stage`, 'ok');
      await loadReviewWorkspace();
    } catch (err) {
      toast(err.message, 'err');
    }
  };

  window.attachRwStockPhoto2 = async function () {
    const item = rwState.items[rwState.currentIndex];
    if (!item) return;
    const btn = document.getElementById('btn-rw-attach-photo2');
    if (btn) { btn.disabled = true; btn.textContent = '⏳ Fetching & Stamping Photo 2...'; }
    try {
      const res = await apiJson(`/api/review-workspace/item/${encodeURIComponent(item.sku)}/attach-stock-photo`, {
        method: 'POST',
        body: JSON.stringify({ sync_shopify: rwState.syncShopifyOnSave })
      });
      rwState.lastLiveSyncReport = { sku: item.sku, ...(res.live_sync_report || {}) };
      toast(`✓ Stamped Photo 2 (${res.photo_2_stock_reference?.source || 'reference'}) attached to ${item.sku} — Photo 1 untouched!`, 'ok');
      await loadReviewWorkspace(item.sku);
      rwState.selectedPhotoIdx = 1;
      renderWorkspace();
    } catch (err) {
      toast(`Photo 2 failed: ${err.message}`, 'err');
      if (btn) { btn.disabled = false; btn.textContent = '🖼 Fetch & Stamp Photo 2 (Stock Ref)'; }
    }
  };

  window.runRwBatchStockPhoto2 = async function () {
    const btn = document.getElementById('btn-rw-batch-photo2');
    if (btn) { btn.disabled = true; btn.textContent = '⏳ Stamping Top 25 Photo 2s...'; }
    try {
      const res = await apiJson('/api/review-workspace/batch-attach-stock-photos', {
        method: 'POST',
        body: JSON.stringify({ limit: 25, tier: rwState.filters.tier || 'top200', only_missing: true, sync_shopify: rwState.syncShopifyOnSave })
      });
      toast(`✓ Stamped Photo 2 on ${res.attached_count}/${res.processed} SKUs (Photo 1 preserved on every item)!`, 'ok');
      const cur = rwState.items[rwState.currentIndex]?.sku || null;
      await loadReviewWorkspace(cur);
    } catch (err) {
      toast(`Batch Photo 2 failed: ${err.message}`, 'err');
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = '🖼 Batch Stamp Photo 2 (Top 25)'; }
    }
  };

  window.runRwPurgeOverviews = async function () {
    const btn = document.getElementById('btn-rw-purge-overviews');
    if (btn) { btn.disabled = true; btn.textContent = '⏳ Merging & Scanning...'; }
    try {
      const res = await apiJson('/api/review-workspace/purge-multi-part-overviews', {
        method: 'POST',
        body: JSON.stringify({ dry_run: false, sync_shopify: true })
      });
      toast(
        `✓ Merged ${res.merged_duplicates?.length || 0} duplicate engine(s), quarantined ${res.quarantined_overviews?.length || 0} multi-part/overview shot(s), & propagated Photo 2 disclosure to ${res.disclosure_propagated_count || 0} SKU(s)!`,
        'ok'
      );
      await loadReviewWorkspace();
    } catch (err) {
      toast(`Cleanup failed: ${err.message}`, 'err');
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = '🧹 Merge Dup Engine & Purge Overviews'; }
    }
  };

  window.copyRwUrl = function (url) {
    navigator.clipboard?.writeText(url).then(() => toast(`Copied: ${url}`, 'ok')).catch(() => prompt('Copy URL:', url));
  };

  document.addEventListener('keydown', (e) => {
    const sec = document.getElementById('staff-item-review');
    if (!sec || !sec.classList.contains('active') || rwState.subview !== 'reviewer') return;
    if (e.altKey && e.key === 'ArrowRight') { e.preventDefault(); window.stepRwItem(1); }
    else if (e.altKey && e.key === 'ArrowLeft') { e.preventDefault(); window.stepRwItem(-1); }
    else if (e.altKey && (e.key === 'a' || e.key === 'A')) { e.preventDefault(); window.saveRwCurrentItem('approved', true); }
    else if (e.altKey && (e.key === 'f' || e.key === 'F')) { e.preventDefault(); window.saveRwCurrentItem('needs_fix', true); }
  });

  document.addEventListener('DOMContentLoaded', () => {
    setTimeout(() => {
      if (document.getElementById('staff-intake-global-rules-banner')) {
        apiJson('/api/review-workspace/rules').then((r) => {
          rwState.rules = r.rules || [];
          rwState.intakeDirectives = r.intake_directives || '';
          renderIntakeRulesBanner();
        }).catch(() => {});
      }
    }, 600);
  });
})();
