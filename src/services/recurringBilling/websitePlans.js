// Auto-detect subscription plans from the public subscriptions page
// (https://icreatesolutionsandservices.com/subscriptions.html) and keep
// service_plans in step, so a plan added to the website shows up in the
// Recurring Invoices plan picker and the invoice Service Type list.
//
// Safety: new plans are INSERTED; an existing plan's price is never changed
// automatically. A different website price is recorded and flagged instead.

const fs = require('fs');
const path = require('path');
const { WEBSITE_PLAN_CATALOG } = require('../subscriptionCatalog');

const DEFAULT_URL = 'https://icreatesolutionsandservices.com/subscriptions.html';
const LOCAL_FILE = path.join(__dirname, '..', '..', '..', 'main website file', 'subscriptions.html');
const RESERVED_CODES = new Set(['WEB', 'APP', 'GD', 'HOST_PRO', 'HOST_DOM', 'MAINT', 'MONITOR', 'AUTO_BIZ', 'AUTO_IND', 'REFRESH', 'CON', 'CUST']);

function decodeEntities(text) {
    return String(text)
        .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&nbsp;/g, ' ');
}

function stripTags(html) {
    return decodeEntities(String(html).replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
}

function codeFromName(name) {
    const words = name.toUpperCase().replace(/[^A-Z0-9 ]+/g, ' ').trim().split(/\s+/).filter(Boolean);
    let code = words.join('_');
    if (code.length > 16) code = words.map(w => w.slice(0, 4)).join('_').slice(0, 16);
    return code || 'CUST';
}

/** Parse every live plan card. Commented-out cards are ignored. */
function parseSubscriptionPlans(html) {
    const live = String(html || '').replace(/<!--[\s\S]*?-->/g, '');
    const chunks = live.split(/<div\s+class="[^"]*\bplan-card\b[^"]*"/i).slice(1);
    const plans = [];
    const seen = new Set();
    for (const chunk of chunks) {
        const name = stripTags((chunk.match(/<h3[^>]*>([\s\S]*?)<\/h3>/i) || [])[1] || '');
        const priceMatch = chunk.match(/\$\s*([\d,]+(?:\.\d{1,2})?)\s*<\/span>\s*<span[^>]*>\s*\/\s*(month|mo|year|yr|quarter)/i);
        const planId = (chunk.match(/data-plan-id="([^"]+)"/i) || [])[1] || null;
        if (!name || !priceMatch) continue;
        const key = planId || name.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        const unit = priceMatch[2].toLowerCase();
        const billingCycle = unit.startsWith('y') ? 'yearly' : unit.startsWith('q') ? 'quarterly' : 'monthly';
        const features = [...chunk.split(/<\/ul>/i)[0].matchAll(/<li[^>]*>([\s\S]*?)<\/li>/gi)].map(m => stripTags(m[1])).filter(Boolean).slice(0, 12);
        const catalog = planId ? WEBSITE_PLAN_CATALOG[planId] : null;
        plans.push({
            name,
            priceUsd: Number(priceMatch[1].replace(/,/g, '')),
            billingCycle,
            websitePlanId: planId,
            serviceCode: catalog?.code || codeFromName(name),
            features
        });
    }
    return plans;
}

async function loadWebsitePlans({ fetchImpl = globalThis.fetch, env = process.env, readFile = fs.promises.readFile } = {}) {
    const url = env.WEBSITE_SUBSCRIPTIONS_URL || DEFAULT_URL;
    let liveError = null;
    try {
        const response = await fetchImpl(url, { signal: AbortSignal.timeout(10000), headers: { 'User-Agent': 'ICSS-Command-Center-PlanSync' } });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const plans = parseSubscriptionPlans(await response.text());
        if (!plans.length) throw new Error('no plan cards found on the page');
        return { plans, source: url, warning: null };
    } catch (error) {
        liveError = error;
    }
    const plans = parseSubscriptionPlans(await readFile(LOCAL_FILE, 'utf8'));
    return { plans, source: 'main website file/subscriptions.html (deployed copy)', warning: `Live subscriptions page unavailable (${liveError.message}); used the deployed copy.` };
}

function matchStoredPlan(websitePlan, stored) {
    if (websitePlan.websitePlanId) {
        const byId = stored.find(p => p.website_plan_id === websitePlan.websitePlanId);
        if (byId) return byId;
    }
    const catalog = websitePlan.websitePlanId ? WEBSITE_PLAN_CATALOG[websitePlan.websitePlanId] : null;
    const names = [websitePlan.name, ...(catalog?.legacyNames || [])].map(n => n.toLowerCase());
    return stored.find(p => !p.website_plan_id && names.includes(String(p.name).trim().toLowerCase())) || null;
}

/**
 * Compare website plans with service_plans; insert new ones (unless dryRun).
 * repo: { listServicePlans(), insertServicePlan(row), updateServicePlan(id, patch) }
 */
async function syncWebsitePlans({ repo, dryRun = false, loaded, now = () => new Date(), ...loadOptions }) {
    const { plans, source, warning } = loaded || await loadWebsitePlans(loadOptions);
    const stored = await repo.listServicePlans();
    const result = { source, warning, added: [], priceChanges: [], matched: [], delisted: [] };
    const seenIds = new Set();

    for (const plan of plans) {
        const existing = matchStoredPlan(plan, stored);
        if (!existing) {
            const row = {
                name: plan.name,
                price: plan.priceUsd,
                billing_cycle: plan.billingCycle,
                default_frequency: plan.billingCycle,
                features_json: plan.features,
                service_code: plan.serviceCode,
                website_plan_id: plan.websitePlanId,
                website_price_usd: plan.priceUsd,
                source: 'website',
                website_listed: true,
                website_synced_at: now().toISOString()
            };
            if (!dryRun) {
                const inserted = await repo.insertServicePlan(row);
                seenIds.add(inserted.id);
            }
            result.added.push({ name: plan.name, priceUsd: plan.priceUsd, billingCycle: plan.billingCycle, serviceCode: plan.serviceCode });
            continue;
        }
        seenIds.add(existing.id);
        result.matched.push(plan.name);
        if (Math.abs(Number(existing.price) - plan.priceUsd) >= 0.005) {
            result.priceChanges.push({ name: existing.name, storedUsd: Number(existing.price), websiteUsd: plan.priceUsd });
        }
        if (!dryRun) {
            await repo.updateServicePlan(existing.id, {
                service_code: existing.service_code || plan.serviceCode,
                website_plan_id: existing.website_plan_id || plan.websitePlanId,
                website_price_usd: plan.priceUsd,
                website_listed: true,
                website_synced_at: now().toISOString()
            });
        }
    }
    for (const plan of stored) {
        if (plan.website_listed && !seenIds.has(plan.id)) {
            result.delisted.push(plan.name);
            if (!dryRun) await repo.updateServicePlan(plan.id, { website_listed: false, website_synced_at: now().toISOString() });
        }
    }
    return result;
}

function describeSync(result) {
    const lines = [];
    if (result.warning) lines.push(result.warning);
    for (const plan of result.added) lines.push(`New website plan added: ${plan.name} (US$${plan.priceUsd.toFixed(2)}/${plan.billingCycle}, code ${plan.serviceCode}).`);
    for (const change of result.priceChanges) {
        lines.push(`Website price for ${change.name} is US$${change.websiteUsd.toFixed(2)} but the stored plan price is US$${change.storedUsd.toFixed(2)}. Existing schedules were NOT changed; edit them if the new price should apply.`);
    }
    for (const name of result.delisted) lines.push(`Plan no longer listed on the website: ${name} (existing schedules keep running).`);
    return lines;
}

module.exports = { DEFAULT_URL, parseSubscriptionPlans, loadWebsitePlans, syncWebsitePlans, describeSync, codeFromName, RESERVED_CODES };
