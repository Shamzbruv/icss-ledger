// First-run questionnaire for ICSS Family Finance.
//
// The household answers a short series of questions; this module
//   1. turns what is already recorded into pre-filled answers (prefill),
//   2. checks the answers with the same rules as the setup tables (normalize),
//   3. shows what the system understood and the first plan built from it,
//      without saving anything (readback over an in-memory snapshot), and
//   4. writes the answers into the household's records (apply).
// Nothing here invents a figure: blanks stay blank and are listed as
// "still to confirm".

const engine = require('./engine');
const m = require('./money');
const { F, RESOURCES, clean, cleanSettings, bad } = require('./validation');

const LIMITS = { accounts: 20, income: 15, obligations: 40, groceries: 80, baby_items: 60 };
const OBLIGATION_CATEGORIES = ['bill', 'loan', 'medical', 'tithe', 'commitment', 'flexible_debt', 'savings', 'other'];
const DEFAULT_HOSPITAL = { cost: 200000, window_start: '2027-02-01', window_end: '2027-03-31' };
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const activeOnly = rows => (rows || []).filter(r => r.active !== false);
const num = v => (v === null || v === undefined || v === '' ? '' : Number(v));
const nameKey = v => engine.normalizeName(v);

function hospitalGoal(goals = []) {
    return goals.find(g => g.kind === 'hospital' && (g.status || 'active') === 'active') || goals.find(g => g.kind === 'hospital') || null;
}

/** The priority tier that follows from the plain-language answers. */
function tierFor(o) {
    if (o.essential) return 1;
    if (o.category === 'tithe' || o.category === 'commitment') return 4;
    if (o.category === 'flexible_debt') return 5;
    if (o.category === 'savings') return 6;
    return o.must_pay ? 3 : 7;
}

// ─── 1. Pre-filled answers from what is already recorded ────────────────────
function prefill(snap, { members = [], member = null } = {}) {
    const s = snap.settings || {};
    const onboarding = s.onboarding || {};
    const p = onboarding.profile || {};
    const hospital = hospitalGoal(snap.goals);
    const me = members.find(x => member && x.id === member.id) || member;
    const partner = members.find(x => member && x.id !== member.id);
    const tithe = s.tithe || null;
    return {
        completed_at: onboarding.completed_at || null,
        household: {
            name: snap.household?.name && snap.household.name !== 'ICSS Family Finance' ? snap.household.name : '',
            your_name: p.your_name || me?.display_name || '',
            partner_name: p.partner_name || partner?.display_name || '',
            partner_email: p.partner_email || partner?.email || '',
            others: p.others || ''
        },
        baby: {
            due_date: p.due_date || '',
            due_confirmed: p.due_confirmed === true,
            hospital_name: p.hospital_name || '',
            cost: hospital ? Number(hospital.target_amount) : DEFAULT_HOSPITAL.cost,
            cost_confirmed: p.cost_confirmed === true,
            saved_known: !!hospital && hospital.saved_amount !== null && hospital.saved_amount !== undefined,
            saved: hospital ? num(hospital.saved_amount) : '',
            deadline: hospital?.deadline || '',
            window_start: hospital ? hospital.window_start || '' : DEFAULT_HOSPITAL.window_start,
            window_end: hospital ? hospital.window_end || '' : DEFAULT_HOSPITAL.window_end
        },
        accounts: activeOnly(snap.accounts).map(a => ({
            id: a.id, name: a.name, kind: a.kind, balance: num(a.balance), balance_confirmed: a.balance_confirmed !== false,
            for_hospital: !!a.reserved_for_goal_id
        })),
        income: activeOnly(snap.incomes).map(i => ({
            id: i.id, name: i.name, amount: num(i.amount), amount_confirmed: i.amount_confirmed !== false, frequency: i.frequency,
            next_date: i.next_date || '', reliability: i.reliability, tithe_applies: i.tithe_applies !== false
        })),
        obligations: activeOnly(snap.obligations).map(o => ({
            id: o.id, name: o.name, category: o.category, amount: num(o.amount), amount_confirmed: o.amount_confirmed !== false,
            frequency: o.frequency, next_due_date: o.next_due_date || '', balance_owed: num(o.balance_owed),
            essential: !!o.essential, must_pay: o.essential || Number(o.tier) <= 3, consequence: o.consequence || ''
        })),
        food: {
            weekly_minimum: num(s.weekly_food_minimum),
            weekly_target: num(s.weekly_food_target),
            horizon_days: Number(s.no_income_horizon_days) || 14
        },
        tithe: {
            choice: tithe ? (tithe.enabled ? 'percent' : 'none') : '',
            percent: tithe?.percent ?? '',
            order: tithe?.order === 'first' ? 'first' : 'after_bills'
        },
        groceries: activeOnly(snap.groceryItems).map(i => ({
            id: i.id, name: i.name, unit: i.unit, usual_quantity: num(i.usual_quantity), essential: i.essential !== false,
            category: i.category, price: i.latest_price ? num(i.latest_price.unit_price) : '', store: i.latest_price?.store || ''
        })),
        baby_items: (snap.babyItems || []).map(b => ({
            id: b.id, name: b.name, item_group: b.item_group, stage: b.stage, quantity: num(b.quantity),
            status: b.status, estimated_unit_price: num(b.estimated_unit_price)
        })),
        notes: p.notes || ''
    };
}

// ─── 2. Checking the answers ────────────────────────────────────────────────
function rows(list, key, label) {
    if (list === undefined || list === null) return [];
    if (!Array.isArray(list)) throw bad(`${label} must be a list.`);
    const kept = list.filter(r => r && typeof r === 'object' && String(r.name || '').trim());
    if (kept.length > LIMITS[key]) throw bad(`${label}: at most ${LIMITS[key]} entries.`);
    return kept;
}

function within(label, index, fn) {
    try { return fn(); } catch (error) {
        if (error.status === 400) throw bad(`${label}, entry ${index + 1}: ${error.message}`);
        throw error;
    }
}

function noDuplicates(list, label) {
    const seen = new Set();
    for (const r of list) {
        const key = nameKey(r.name);
        if (seen.has(key)) throw bad(`${label}: "${r.name}" is listed twice.`);
        seen.add(key);
    }
}

function normalize(raw = {}) {
    const h = raw.household || {};
    const partnerEmail = F.text(254)(h.partner_email);
    if (partnerEmail && !EMAIL.test(partnerEmail)) throw bad('Partner\'s email address is not valid.');
    const household = {
        name: F.text(80)(h.name, 'Household name'),
        your_name: F.text(60)(h.your_name, 'Your name'),
        partner_name: F.text(60)(h.partner_name, 'Partner\'s name'),
        partner_email: partnerEmail ? partnerEmail.toLowerCase() : null,
        others: F.text(300)(h.others, 'Others in the household')
    };

    const b = raw.baby || {};
    const savedKnown = F.bool()(b.saved_known);
    const baby = {
        due_date: F.date()(b.due_date, 'Due date'),
        due_confirmed: F.bool()(b.due_confirmed),
        hospital_name: F.text(80)(b.hospital_name, 'Hospital name'),
        cost: F.money({ positive: true, nullable: false })(b.cost, 'Hospital cost'),
        cost_confirmed: F.bool()(b.cost_confirmed),
        saved_known: savedKnown,
        saved: savedKnown ? F.money({ nullable: false })(b.saved, 'Amount saved for the hospital') : null,
        deadline: F.date()(b.deadline, 'Hospital payment date'),
        window_start: F.date()(b.window_start, 'Payment expected from'),
        window_end: F.date()(b.window_end, 'Payment expected by')
    };
    if (baby.window_start && baby.window_end && baby.window_end < baby.window_start) throw bad('The hospital payment period ends before it starts.');
    if (baby.saved !== null && baby.saved > baby.cost) throw bad('The amount saved is more than the hospital cost. Check both amounts.');

    const accounts = rows(raw.accounts, 'accounts', 'Money on hand').map((a, i) => within('Money on hand', i, () => ({
        id: F.uuid()(a.id, 'Account'),
        ...clean(RESOURCES.accounts, { name: a.name, kind: a.kind || 'bank', balance: a.balance, balance_confirmed: a.balance_confirmed !== false }, true),
        for_hospital: F.bool()(a.for_hospital)
    })));
    noDuplicates(accounts, 'Money on hand');

    const income = rows(raw.income, 'income', 'Income').map((x, i) => within('Income', i, () => ({
        id: F.uuid()(x.id, 'Income'),
        ...clean(RESOURCES.income, {
            name: x.name, amount: x.amount, amount_confirmed: x.amount_confirmed !== false, frequency: x.frequency || 'monthly',
            next_date: x.next_date, reliability: x.reliability || 'expected', tithe_applies: x.tithe_applies !== false
        }, true)
    })));
    noDuplicates(income, 'Income');

    const obligations = rows(raw.obligations, 'obligations', 'Bills and loans').map((o, i) => within('Bills and loans', i, () => {
        const category = OBLIGATION_CATEGORIES.includes(o.category) ? o.category : 'bill';
        const row = clean(RESOURCES.obligations, {
            name: o.name, category, amount: o.amount, amount_confirmed: o.amount_confirmed !== false, frequency: o.frequency || 'monthly',
            next_due_date: o.next_due_date, balance_owed: o.balance_owed === '' ? null : o.balance_owed,
            essential: F.bool()(o.essential), consequence: o.consequence
        }, true);
        return { id: F.uuid()(o.id, 'Bill'), ...row, must_pay: F.bool()(o.must_pay), tier: tierFor({ ...row, must_pay: F.bool()(o.must_pay) }) };
    }));
    noDuplicates(obligations, 'Bills and loans');

    const groceries = rows(raw.groceries, 'groceries', 'Groceries').map((g, i) => within('Groceries', i, () => ({
        id: F.uuid()(g.id, 'Grocery item'),
        ...clean(RESOURCES['grocery-items'], {
            name: g.name, unit: g.unit || 'each', usual_quantity: g.usual_quantity === '' || g.usual_quantity === undefined ? 1 : g.usual_quantity,
            essential: g.essential !== false, category: g.category || 'food'
        }, true),
        price: F.money({ positive: true })(g.price, 'Price'),
        store: F.text(60)(g.store, 'Store')
    })));
    noDuplicates(groceries, 'Groceries');

    const babyItems = rows(raw.baby_items, 'baby_items', 'Baby checklist').map((x, i) => within('Baby checklist', i, () => ({
        id: F.uuid()(x.id, 'Baby item'),
        ...clean(RESOURCES['baby-items'], {
            name: x.name, item_group: x.item_group || 'other', stage: x.stage || 'essential_before',
            quantity: x.quantity === '' || x.quantity === undefined ? 1 : x.quantity, status: x.status || 'needed',
            estimated_unit_price: x.estimated_unit_price === '' ? null : x.estimated_unit_price
        }, true)
    })));

    const f = raw.food || {};
    const t = raw.tithe || {};
    const settingsInput = {
        weekly_food_minimum: f.weekly_minimum === '' || f.weekly_minimum === undefined ? null : f.weekly_minimum,
        weekly_food_target: f.weekly_target === '' || f.weekly_target === undefined ? null : f.weekly_target,
        no_income_horizon_days: f.horizon_days === '' || f.horizon_days === undefined ? 14 : f.horizon_days
    };
    if (t.choice === 'percent') settingsInput.tithe = { enabled: true, percent: t.percent, order: t.order };
    else if (t.choice === 'none') settingsInput.tithe = { enabled: false, percent: null, order: t.order };
    const settings = cleanSettings(settingsInput);

    return {
        household, baby, accounts, income, obligations, groceries, baby_items: babyItems, settings,
        notes: F.text(1000)(raw.notes, 'Notes')
    };
}

// ─── 3. Read-back: what we understood, and the first plan ──────────────────
const PREVIEW_HOSPITAL_ID = 'preview-hospital';

function hospitalRow(a, existing) {
    return {
        kind: 'hospital',
        name: a.baby.hospital_name ? `Hospital — ${a.baby.hospital_name}` : 'Hospital / childbirth',
        target_amount: a.baby.cost,
        saved_amount: a.baby.saved,
        deadline: a.baby.deadline,
        window_start: a.baby.window_start,
        window_end: a.baby.window_end,
        priority: 'critical',
        status: 'active',
        notes: existing?.notes || null
    };
}

/** The household's snapshot as it would look with these answers saved. */
function overlay(snap, a) {
    const hospital = hospitalGoal(snap.goals);
    const hospitalId = hospital?.id || PREVIEW_HOSPITAL_ID;
    const today = snap.today;
    const strip = ({ id, for_hospital, must_pay, price, store, ...rest }) => rest;
    const byId = new Map((snap.groceryItems || []).map(i => [i.id, i]));
    return {
        ...snap,
        settings: { ...(snap.settings || {}), ...a.settings },
        goals: [
            ...(snap.goals || []).filter(g => g.id !== hospital?.id),
            { id: hospitalId, ...hospitalRow(a, hospital) }
        ],
        accounts: a.accounts.map((x, i) => ({
            id: x.id || `preview-account-${i}`, ...strip(x), balance_as_of: today, active: true,
            reserved_for_goal_id: x.for_hospital ? hospitalId : null
        })),
        incomes: a.income.map((x, i) => ({ id: x.id || `preview-income-${i}`, ...strip(x), active: true })),
        obligations: a.obligations.map((x, i) => ({ id: x.id || `preview-bill-${i}`, ...strip(x), active: true })),
        groceryItems: a.groceries.map((x, i) => {
            const before = x.id ? byId.get(x.id) : null;
            const latest = x.price ? { unit_price: x.price, store: x.store, source: 'user', observed_on: today } : before?.latest_price || null;
            return { id: x.id || `preview-item-${i}`, ...strip(x), substitutes: before?.substitutes || [], active: true, latest_price: latest, price_history: latest ? [latest] : [] };
        }),
        babyItems: a.baby_items.map((x, i) => ({ id: x.id || `preview-baby-${i}`, ...strip(x) }))
    };
}

const J = m.formatJmd;
const C = m.toCents;
const D = iso => m.longDate(iso);
const FREQ_TEXT = { once: 'once', weekly: 'a week', fortnightly: 'every two weeks', semi_monthly: 'twice a month', monthly: 'a month' };

function readback(snap, a) {
    const ov = engine.overview(snap);
    const b = ov.budget;
    const sections = [];
    const toConfirm = [];
    const add = (title, lines) => sections.push({ title, lines: lines.filter(Boolean) });

    // Household
    const names = [a.household.your_name, a.household.partner_name].filter(Boolean);
    add('Your household', [
        names.length ? { text: `${names.join(' and ')}${a.household.name ? ` — ${a.household.name}` : ''}.` } : null,
        a.household.others ? { text: `Also in the household: ${a.household.others}.` } : null,
        a.household.partner_email ? { text: `${a.household.partner_name || 'Your partner'} will share this space (${a.household.partner_email}).` } : null
    ]);

    // Baby & hospital
    const h = ov.hospital;
    const hospitalLines = [
        a.baby.due_date ? { text: `Baby due around ${D(a.baby.due_date)}.`, basis: a.baby.due_confirmed ? 'confirmed' : 'estimate' } : { text: 'Due date not entered.', basis: 'to_be_confirmed' },
        { text: `Hospital${a.baby.hospital_name ? ` (${a.baby.hospital_name})` : ''} cost: ${J(C(a.baby.cost))}.`, basis: a.baby.cost_confirmed ? 'confirmed' : 'estimate' },
        a.baby.saved !== null
            ? { text: `Already saved for it: ${J(C(a.baby.saved))}.`, basis: 'confirmed' }
            : h && h.savedBasis === 'estimate'
                ? { text: `Saved for it: about ${J(h.savedCents)} (the money you marked as hospital savings).`, basis: 'estimate' }
                : { text: 'Amount already saved: not entered.', basis: 'to_be_confirmed' },
        a.baby.deadline
            ? { text: `Payment due ${D(a.baby.deadline)}.`, basis: 'confirmed' }
            : a.baby.window_start || a.baby.window_end
                ? { text: `Payment expected ${a.baby.window_start ? `from ${D(a.baby.window_start)}` : ''}${a.baby.window_end ? ` to ${D(a.baby.window_end)}` : ''}.`, basis: 'to_be_confirmed' }
                : { text: 'Payment date not entered.', basis: 'to_be_confirmed' }
    ];
    if (h && h.perWeekCents !== null && h.remainingCents > 0) {
        hospitalLines.push({ text: `Still needed: ${h.remainingIsUpperBound ? 'up to ' : ''}${J(h.remainingCents)} — about ${J(h.perWeekCents)} a week or ${J(h.perMonthCents)} a month until ${D(h.planningDate)}.`, basis: h.savedBasis === 'confirmed' && h.deadlineBasis === 'confirmed' ? 'confirmed' : 'estimate' });
    }
    add('Baby & hospital', hospitalLines);
    if (!a.baby.due_date) toConfirm.push('The baby\'s due date.');
    if (a.baby.saved === null && !(h && h.savedBasis === 'estimate')) toConfirm.push('How much is already saved for the hospital.');
    if (!a.baby.deadline) toConfirm.push('The exact date the hospital must be paid.');
    if (!a.baby.cost_confirmed) toConfirm.push(`The hospital cost (${J(C(a.baby.cost))} is your figure; confirm it with the hospital).`);

    // Money on hand
    const reserved = a.accounts.filter(x => x.for_hospital);
    add('Money on hand', a.accounts.length ? [
        ...a.accounts.map(x => ({ text: `${x.name}: ${J(C(x.balance))}${x.for_hospital ? ' — set aside for the hospital, not for spending' : ''}.`, basis: x.balance_confirmed ? 'confirmed' : 'estimate' })),
        { text: `Spendable now: ${J(b.funds.spendableCents)}${reserved.length ? ` (not counting ${J(reserved.reduce((s, x) => s + C(x.balance), 0))} kept for the hospital)` : ''}.`, basis: b.funds.unconfirmedCents ? 'estimate' : 'confirmed' }
    ] : [{ text: 'No balances entered.', basis: 'to_be_confirmed' }]);
    if (!a.accounts.length) toConfirm.push('How much money you have right now (cash and bank).');
    if (a.accounts.some(x => !x.balance_confirmed)) toConfirm.push('Check the balances marked as a guess.');

    // Income
    const confirmedIncome = a.income.filter(x => x.reliability === 'confirmed');
    add('Income', a.income.length ? [
        ...a.income.map(x => ({
            text: `${x.name}: ${J(C(x.amount))} ${FREQ_TEXT[x.frequency] || ''}${x.next_date ? `, next on ${D(x.next_date)}` : ''}${x.reliability !== 'confirmed' ? ` — ${x.reliability}, so it is not planned on` : ''}.`,
            basis: x.reliability === 'confirmed' && x.amount_confirmed ? 'confirmed' : 'estimate'
        })),
        b.period.nextIncome
            ? { text: `Plans run until the next reliable income: ${b.period.nextIncome.name} on ${D(b.period.nextIncome.date)}.`, basis: 'confirmed' }
            : { text: `No confirmed income with a date, so plans cover the next ${b.period.days} days.`, basis: 'estimate' }
    ] : [{ text: 'No income entered.', basis: 'to_be_confirmed' }]);
    if (!confirmedIncome.length) toConfirm.push('Any income you can count on (amount and date).');
    else if (confirmedIncome.some(x => !x.next_date)) toConfirm.push('The next pay date for each confirmed income.');

    // Bills
    const bills = a.obligations;
    const picture = ov.picture;
    add('Bills, loans & commitments', bills.length ? [
        ...bills.map(x => ({
            text: `${x.name}: ${J(C(x.amount))} ${FREQ_TEXT[x.frequency] || ''}${x.next_due_date ? `, next due ${D(x.next_due_date)}` : ''}${x.balance_owed ? ` (owed in total: ${J(C(x.balance_owed))})` : ''} — ${engine.TIER_LABEL[x.tier] || ''}.`,
            basis: x.amount_confirmed ? 'confirmed' : 'estimate'
        })),
        { text: `Required bills and essentials come to about ${J(picture.byTier[1] + picture.byTier[3])} a month; flexible repayments ${J(picture.flexibleCents)}.`, basis: 'estimate' }
    ] : [{ text: 'No bills entered.' }]);
    const undated = bills.filter(x => !x.next_due_date && x.frequency !== 'once');
    if (undated.length) toConfirm.push(`Next due dates for: ${undated.map(x => x.name).join(', ')}.`);

    // Food, tithe
    const s = engine.normalizeSettings({ ...(snap.settings || {}), ...a.settings });
    add('Food & giving', [
        s.weekly_food_minimum
            ? { text: `Least you can spend on food: ${J(C(s.weekly_food_minimum))} a week${s.weekly_food_target ? `; comfortable: ${J(C(s.weekly_food_target))}` : ''}.`, basis: 'confirmed' }
            : { text: 'Weekly food minimum not entered.', basis: 'to_be_confirmed' },
        s.tithe.configured
            ? { text: s.tithe.enabled ? `Tithe: ${s.tithe.percent}% of confirmed income, ${s.tithe.order === 'first' ? 'paid right after food and medical needs' : 'paid after essentials, hospital/baby and required bills'}.` : 'No tithe from income.' }
            : { text: 'Tithe rule not set.', basis: 'to_be_confirmed' }
    ]);
    if (!s.weekly_food_minimum) toConfirm.push('The least you need to spend on food each week.');

    // Groceries
    const unpriced = (snap.groceryItems || []).filter(i => i.active !== false && !i.latest_price);
    add('Groceries', a.groceries.length ? [
        { text: `${a.groceries.length} usual item(s): ${a.groceries.filter(x => x.essential).length} essential, ${a.groceries.filter(x => !x.essential).length} optional.` },
        unpriced.length ? { text: `No price yet for: ${unpriced.map(x => x.name).join(', ')}. Nothing is guessed — add a price from your next receipt.`, basis: 'to_be_confirmed' } : { text: 'Every item has a price you entered.', basis: 'confirmed' }
    ] : [{ text: 'No usual grocery items entered.' }]);

    // Baby checklist
    const covered = a.baby_items.filter(x => x.status !== 'needed');
    const stillNeeded = a.baby_items.filter(x => x.status === 'needed');
    add('Baby checklist', [
        { text: `${stillNeeded.length} item(s) still needed, ${covered.length} already covered (owned, gifted, borrowed or bought).` },
        ov.baby.essentialBeforeCents ? { text: `Needed before delivery, from your estimates: ${J(ov.baby.essentialBeforeCents)}.`, basis: 'estimate' } : null,
        ov.baby.essentialBeforeUnpriced.length ? { text: `No estimate yet for: ${ov.baby.essentialBeforeUnpriced.join(', ')}.`, basis: 'to_be_confirmed' } : null
    ]);

    // First look at the plan
    const first = [];
    if (b.survival) first.push({ text: `Survival budget: ${b.survivalReasons.join(' ')}`, tone: 'warn' });
    if (b.limitCents !== null) first.push({ text: `Safe to spend on groceries until ${D(b.period.to)}: ${J(b.limitCents)} (${J(b.perWeekCents)} a week).`, basis: b.basis });
    else first.push({ text: 'A safe grocery limit needs your weekly food minimum.', basis: 'to_be_confirmed' });
    if (b.essentialShortfallCents) first.push({ text: `Essential food is short by ${J(b.essentialShortfallCents)}.`, tone: 'warn' });
    const feas = ov.hospitalFeasibility;
    if (feas) first.push({ text: feas.reason, tone: feas.status === 'on_track' ? 'ok' : feas.status === 'unknown' ? null : 'warn' });

    return { sections, toConfirm, firstLook: first, overview: ov };
}

function preview(snap, answers) {
    return readback(overlay(snap, answers), answers);
}

// ─── 4. Saving the answers ──────────────────────────────────────────────────
async function apply(repo, householdId, a, { user, member, snap }) {
    const now = new Date().toISOString();
    const today = snap.today || m.jamaicaToday();

    // The hospital goal first, so money set aside can point at it.
    let hospital = hospitalGoal(snap.goals);
    hospital = hospital
        ? await repo.update('ff_goals', householdId, hospital.id, { ...hospitalRow(a, hospital), updated_at: now })
        : await repo.insert('ff_goals', householdId, { ...hospitalRow(a, null), currency: 'JMD' });

    // Rows without an id are matched to an existing row of the same name, so
    // answering twice never creates duplicates. Rows left out are switched off
    // (kept for history), except baby checklist items, which are removed.
    async function sync(table, wanted, existing, { touch = true, retire = 'deactivate' } = {}) {
        const byId = new Map(existing.map(r => [r.id, r]));
        const kept = new Set();
        // Rows the answers point at by id are never taken by a name match.
        const reserved = new Set(wanted.map(w => w.id).filter(id => id && byId.has(id)));
        const saved = [];
        for (const { id, ...row } of wanted) {
            let target = id && byId.get(id);
            if (!target) target = existing.find(r => !kept.has(r.id) && !reserved.has(r.id) && nameKey(r.name) === nameKey(row.name));
            const patch = touch ? { ...row, updated_at: now } : row;
            const result = target ? await repo.update(table, householdId, target.id, patch) : await repo.insert(table, householdId, row);
            kept.add(result.id);
            saved.push(result);
        }
        let retired = 0;
        for (const r of existing) {
            if (kept.has(r.id) || r.active === false) continue;
            if (retire === 'delete') await repo.remove(table, householdId, r.id);
            else await repo.update(table, householdId, r.id, touch ? { active: false, updated_at: now } : { active: false });
            retired += 1;
        }
        return { saved, retired };
    }

    const strip = ({ for_hospital, must_pay, price, store, ...rest }) => rest;
    const accounts = await sync('ff_accounts', a.accounts.map(x => ({
        ...strip(x), balance_as_of: today, active: true, reserved_for_goal_id: x.for_hospital ? hospital.id : null
    })), snap.accounts || []);
    const income = await sync('ff_income_sources', a.income.map(x => ({ ...strip(x), active: true })), snap.incomes || []);
    const obligations = await sync('ff_obligations', a.obligations.map(x => ({ ...strip(x), active: true })), snap.obligations || []);
    const groceries = await sync('ff_grocery_items', a.groceries.map(x => ({ ...strip(x), active: true })), snap.groceryItems || [], { touch: false });
    const baby = await sync('ff_baby_items', a.baby_items.map(x => ({
        ...strip(x), price_source: x.estimated_unit_price ? 'user' : null
    })), snap.babyItems || [], { retire: 'delete' });

    // A price is recorded only when one was typed and it differs from the last one.
    let prices = 0;
    const before = new Map((snap.groceryItems || []).map(i => [i.id, i]));
    for (let i = 0; i < a.groceries.length; i += 1) {
        const answer = a.groceries[i];
        const item = groceries.saved[i];
        if (!answer.price) continue;
        const last = before.get(item.id)?.latest_price;
        if (last && Number(last.unit_price) === answer.price && (last.store || null) === (answer.store || null)) continue;
        await repo.recordPrice(householdId, item.id, { unit_price: answer.price, store: answer.store, source: 'user' }, user.id);
        prices += 1;
    }

    const profile = {
        your_name: a.household.your_name, partner_name: a.household.partner_name, partner_email: a.household.partner_email,
        others: a.household.others, due_date: a.baby.due_date, due_confirmed: a.baby.due_confirmed,
        hospital_name: a.baby.hospital_name, cost_confirmed: a.baby.cost_confirmed, notes: a.notes
    };
    await repo.updateSettings(householdId, {
        ...a.settings,
        onboarding: { completed_at: now, completed_by: user.id, version: 1, profile }
    });
    if (a.household.name) await repo.must(repo.supabase.from('ff_households').update({ name: a.household.name, updated_at: now }).eq('id', householdId));
    if (member && a.household.your_name) await repo.must(repo.supabase.from('ff_members').update({ display_name: a.household.your_name }).eq('id', member.id));

    let partner = null;
    if (a.household.partner_email) {
        const members = await repo.listMembers(householdId);
        const existing = members.find(x => x.email.toLowerCase() === a.household.partner_email);
        if (existing) {
            if (a.household.partner_name && existing.id !== member?.id) await repo.must(repo.supabase.from('ff_members').update({ display_name: a.household.partner_name }).eq('id', existing.id));
            partner = { email: existing.email, status: existing.user_id ? 'member' : 'invited' };
        } else if (a.household.partner_email !== String(user.email || '').toLowerCase()) {
            await repo.inviteMember(householdId, a.household.partner_email, a.household.partner_name);
            partner = { email: a.household.partner_email, status: 'invited' };
        }
    }

    return {
        hospital_goal_id: hospital.id,
        counts: {
            accounts: accounts.saved.length, income: income.saved.length, obligations: obligations.saved.length,
            groceries: groceries.saved.length, baby_items: baby.saved.length, prices,
            switched_off: accounts.retired + income.retired + obligations.retired + groceries.retired, baby_removed: baby.retired
        },
        partner
    };
}

module.exports = { prefill, normalize, overlay, readback, preview, apply, tierFor, LIMITS };
