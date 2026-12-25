'use strict';

/**
 * Work the manual-lane queue (OfferUp + Craigslist) from the command line.
 *
 *   node scripts/manual-lane-queue.js list           — show open tasks
 *   node scripts/manual-lane-queue.js done <id>      — mark a task applied
 *   node scripts/manual-lane-queue.js done --sku ALD-... [--platform offerup]
 *   node scripts/manual-lane-queue.js dismiss <id>   — dismiss (with history)
 *   node scripts/manual-lane-queue.js report         — regenerate the .md/.json report
 *
 * The same queue is rendered continuously to data/manual-lane-queue.md by
 * the service. Marking a task done here is the ONLY way a task leaves the
 * open queue (besides a delete superseding a revise) — that is deliberate:
 * manual-lane work must never silently drop (Chris, Dec 24, 2026).
 */

const manualLane = require('../src/manual-lane');

const [cmd, ...rest] = process.argv.slice(2);

function printTask(t) {
  let details = {};
  try { details = JSON.parse(t.details_json || '{}'); } catch (_) {}
  const changes = details.changes || {};
  const bits = [];
  if (changes.price !== undefined) bits.push(`price -> $${Number(changes.price).toFixed(2)}`);
  if (changes.title !== undefined) bits.push(`title -> "${changes.title}"`);
  if (changes.description !== undefined) bits.push('description');
  if (details.reason) bits.push(details.reason);
  console.log(`#${t.id} [${t.platform}] ${t.action.toUpperCase()} ${t.sku}${bits.length ? ` — ${bits.join('; ')}` : ''}`);
  if (details.listing_url) console.log(`     ${details.listing_url}`);
  if (details.note) console.log(`     note: ${details.note}`);
  console.log(`     queued: ${t.created_at}`);
}

if (cmd === 'list' || !cmd) {
  const open = manualLane.listOpenManualTasks();
  console.log(`Open manual-lane tasks: ${open.length}`);
  for (const t of open) printTask(t);
} else if (cmd === 'done') {
  const skuIdx = rest.indexOf('--sku');
  if (skuIdx >= 0) {
    const sku = String(rest[skuIdx + 1] || '').toUpperCase();
    const platIdx = rest.indexOf('--platform');
    const platform = platIdx >= 0 ? rest[platIdx + 1] : null;
    const targets = manualLane.listOpenManualTasks().filter((t) => t.sku === sku && (!platform || t.platform === platform));
    if (!targets.length) {
      console.log(`No open tasks for ${sku}${platform ? ` on ${platform}` : ''}.`);
      process.exit(1);
    }
    for (const t of targets) {
      manualLane.markManualTaskApplied(t.id);
      console.log(`Marked applied: #${t.id} [${t.platform}] ${t.action} ${t.sku}`);
    }
  } else {
    const id = Number(rest[0]);
    const doneTask = manualLane.markManualTaskApplied(id);
    if (!doneTask) {
      console.log(`No task #${rest[0]}.`);
      process.exit(1);
    }
    console.log(`Marked applied: #${doneTask.id} [${doneTask.platform}] ${doneTask.action} ${doneTask.sku}`);
  }
} else if (cmd === 'dismiss') {
  const dismissed = manualLane.dismissManualTask(Number(rest[0]), 'dismissed via CLI');
  if (!dismissed) {
    console.log(`No task #${rest[0]}.`);
    process.exit(1);
  }
  console.log(`Dismissed: #${dismissed.id} [${dismissed.platform}] ${dismissed.action} ${dismissed.sku}`);
} else if (cmd === 'report') {
  const r = manualLane.renderManualQueueReport();
  console.log(`Report regenerated: ${r.path} (open tasks: ${r.open_count})`);
} else {
  console.log('Usage: list | done <id> | done --sku <SKU> [--platform offerup|craigslist] | dismiss <id> | report');
  process.exit(1);
}
