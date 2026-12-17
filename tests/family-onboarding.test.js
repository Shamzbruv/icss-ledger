// The family space's first-run questionnaire and its separation from the
// Command Center.
const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');

const engine = require('../src/services/familyFinance/engine');
const onboarding = require('../src/services/familyFinance/onboarding');
const familyFinanceRoutes = require('../src/routes/familyFinance');
const authRoutes = require('../src/routes/auth');

const ID = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

function snapshot(overrides = {}) {
    return {
        today: '2026-12-17',
        household: { id: 'h1', name: 'ICSS Family Finance' },
        settings: { weekly_food_minimum: 12000, weekly_food_target: 16000, tithe: { enabled: true, percent: 10, order: 'after_bills' } },
        accounts: [
            { id: ID(1), name: 'NCB', kind: 'bank', balance: 38000, balance_confirmed: true, balance_as_of: '2026-12-17', active: true },
            { id: ID(2), name: 'Cash', kind: 'cash', balance: 4500, balance_confirmed: false, balance_as_of: '2026-12-17', active: true }
        ],
        incomes: [
            { id: ID(3), name: 'Salary', amount: 120000, amount_confirmed: true, frequency: 'monthly', next_date: '2026-12-28', reliability: 'confirmed', tithe_applies: true, active: true },
            { id: ID(4), name: 'Side job', amount: 20000, amount_confirmed: false, frequency: 'monthly', next_date: '2026-12-20', reliability: 'uncertain', tithe_applies: true, active: true }
        ],
        obligations: [
            { id: ID(5), name: 'JPS electricity', category: 'bill', tier: 3, essential: false, amount: 9000, amount_confirmed: true, frequency: 'monthly', next_due_date: '2026-12-22', consequence: 'Disconnection', active: true },
            { id: ID(6), name: 'Family rent arrears', category: 'flexible_debt', tier: 5, essential: false, amount: 10000, amount_confirmed: true, balance_owed: 60000, frequency: 'monthly', next_due_date: '2026-12-24', active: true },
            { id: ID(7), name: 'Streaming', category: 'other', tier: 7, essential: false, amount: 1500, amount_confirmed: true, frequency: 'monthly', next_due_date: '2027-01-02', active: true }
        ],
        goals: [{ id: ID(8), kind: 'hospital', name: 'Hospital / childbirth', target_amount: 200000, saved_amount: null, deadline: null, window_start: '2027-02-01', window_end: '2027-03-31', priority: 'critical', status: 'active' }],
        groceryItems: [
            { id: ID(9), name: 'Rice', unit: 'bag', usual_quantity: 1, essential: true, category: 'food', substitutes: [], active: true, latest_price: { unit_price: 1450, source: 'receipt', store: 'Hi-Lo', observed_on: '2026-12-10' } },
            { id: ID(10), name: 'Cooking oil', unit: 'bottle', usual_quantity: 1, essential: true, category: 'food', substitutes: [], active: true, latest_price: null }
        ],
        babyItems: [
            { id: ID(11), name: 'Crib', item_group: 'sleeping', stage: 'essential_before', quantity: 1, estimated_unit_price: 25000, price_source: 'user', status: 'needed' },
            { id: ID(12), name: 'Onesies', item_group: 'clothing', stage: 'essential_before', quantity: 6, estimated_unit_price: null, status: 'gifted' }
        ],
        ...overrides
    };
}

const emptySnapshot = () => snapshot({ settings: {}, accounts: [], incomes: [], obligations: [], groceryItems: [], babyItems: [] });

test('questionnaire: answers are pre-filled from what is recorded and read back to the same plan', () => {
    const snap = snapshot();
    const answers = onboarding.prefill(snap, { members: [{ id: 'm1', email: 'me@example.com', display_name: 'Sam' }], member: { id: 'm1', display_name: 'Sam' } });
    assert.equal(answers.household.your_name, 'Sam');
    assert.equal(answers.household.name, '', 'the default household name is not shown as an answer');
    assert.equal(answers.baby.cost, 200000);
    assert.equal(answers.baby.saved_known, false, 'an unknown saved amount stays unknown');
    assert.equal(answers.tithe.choice, 'percent');
    assert.deepEqual(answers.obligations.map(o => o.must_pay), [true, false, false]);

    const clean = onboarding.normalize(answers);
    assert.deepEqual(clean.obligations.map(o => o.tier), [3, 5, 7], 'tiers survive the round trip');
    const before = engine.overview(snap).budget;
    const r = onboarding.preview(snap, clean);
    assert.equal(r.overview.budget.limitCents, before.limitCents, 'the same answers give the same grocery limit');
    assert.ok(r.firstLook.some(l => l.text.includes('Safe to spend on groceries')));
    assert.ok(r.toConfirm.includes('How much is already saved for the hospital.'));
    assert.ok(r.toConfirm.includes('The exact date the hospital must be paid.'));
    const groceries = r.sections.find(s => s.title === 'Groceries');
    assert.match(groceries.lines[1].text, /No price yet for: Cooking oil\. Nothing is guessed/);
});

test('questionnaire: blanks are listed as still to confirm, never filled in', () => {
    const snap = emptySnapshot();
    const answers = onboarding.prefill(snap, {});
    answers.baby.due_date = '';
    const r = onboarding.preview(snap, onboarding.normalize(answers));
    for (const item of ['The baby\'s due date.', 'How much is already saved for the hospital.', 'How much money you have right now (cash and bank).', 'Any income you can count on (amount and date).', 'The least you need to spend on food each week.']) {
        assert.ok(r.toConfirm.includes(item), item);
    }
    assert.ok(r.firstLook.some(l => /needs your weekly food minimum/.test(l.text)));
    assert.equal(r.overview.budget.limitCents, null, 'no food minimum, no invented limit');
});

test('questionnaire: money set aside for the hospital is not spendable and counts as an estimate of savings', () => {
    const snap = emptySnapshot();
    const answers = onboarding.prefill(snap, {});
    answers.accounts = [
        { name: 'Bank', kind: 'bank', balance: '30000', balance_confirmed: true, for_hospital: false },
        { name: 'Hospital savings', kind: 'savings', balance: '45000', balance_confirmed: true, for_hospital: true }
    ];
    const r = onboarding.preview(snap, onboarding.normalize(answers));
    assert.equal(r.overview.budget.funds.spendableCents, 3000000);
    assert.equal(r.overview.hospital.savedCents, 4500000);
    assert.equal(r.overview.hospital.savedBasis, 'estimate');
    assert.ok(!r.toConfirm.includes('How much is already saved for the hospital.'));
});

test('questionnaire: answers are checked with readable messages', () => {
    const base = () => onboarding.prefill(emptySnapshot(), {});
    let a = base();
    a.income = [{ name: 'Salary', amount: '' }];
    assert.throws(() => onboarding.normalize(a), /Income, entry 1: Amount is required/);
    a = base();
    a.groceries = [{ name: 'Rice' }, { name: 'rice' }];
    assert.throws(() => onboarding.normalize(a), /"rice" is listed twice/);
    a = base();
    a.baby.saved_known = true;
    a.baby.saved = 250000;
    assert.throws(() => onboarding.normalize(a), /more than the hospital cost/);
    a = base();
    a.household.partner_email = 'not-an-email';
    assert.throws(() => onboarding.normalize(a), /email address is not valid/);
    a = base();
    a.tithe = { choice: 'percent', percent: '', order: 'first' };
    assert.throws(() => onboarding.normalize(a), /Tithe percent/);
    a = base();
    a.accounts = [{ name: 'Blank row ignored', balance: '' }, { name: '' }];
    assert.throws(() => onboarding.normalize(a), /Money on hand, entry 1: Balance is required/);
});

// An in-memory repository with the calls apply() makes.
function memoryRepo(snap) {
    const tables = {
        ff_accounts: snap.accounts, ff_income_sources: snap.incomes, ff_obligations: snap.obligations,
        ff_grocery_items: snap.groceryItems, ff_baby_items: snap.babyItems, ff_goals: snap.goals
    };
    const prices = [];
    const members = [{ id: 'm1', email: 'me@example.com', display_name: null, role: 'owner', user_id: 'u1' }];
    let next = 100;
    let settings = { ...snap.settings };
    const writes = [];
    const repo = {
        tables, prices, members, writes,
        get settings() { return settings; },
        async list(table) { return tables[table]; },
        async insert(table, h, row) { const r = { id: ID(next += 1), ...row }; tables[table].push(r); return r; },
        async update(table, h, id, patch) { const r = tables[table].find(x => x.id === id); Object.assign(r, patch); return r; },
        async remove(table, h, id) { tables[table] = tables[table].filter(x => x.id !== id); return { deleted: id }; },
        async recordPrice(h, itemId, price) { prices.push({ itemId, ...price }); return price; },
        async updateSettings(h, patch) { settings = { ...settings, ...patch }; return { settings }; },
        async listMembers() { return members; },
        async inviteMember(h, email, name) { const r = { id: `m${members.length + 1}`, email, display_name: name, role: 'member', user_id: null }; members.push(r); return r; },
        must: async p => (await p).data,
        supabase: { from: table => ({ update: patch => ({ eq: (col, val) => { writes.push({ table, patch, col, val }); return Promise.resolve({ data: null, error: null }); } }) }) }
    };
    return repo;
}

function viewOf(repo, today = '2026-12-17') {
    return {
        today, household: { name: 'x' }, settings: repo.settings,
        accounts: repo.tables.ff_accounts, incomes: repo.tables.ff_income_sources, obligations: repo.tables.ff_obligations,
        goals: repo.tables.ff_goals, babyItems: repo.tables.ff_baby_items,
        groceryItems: repo.tables.ff_grocery_items.map(i => ({ ...i, latest_price: [...repo.prices].reverse().find(p => p.itemId === i.id) ? { unit_price: [...repo.prices].reverse().find(p => p.itemId === i.id).unit_price } : i.latest_price || null }))
    };
}

test('questionnaire: saving fills in the records; answering twice never duplicates', async () => {
    const snap = snapshot();
    const repo = memoryRepo(snap);
    const user = { id: 'u1', email: 'me@example.com' };
    const member = { id: 'm1' };
    const answers = onboarding.prefill(snap, { members: repo.members, member });
    answers.household = { name: 'The Browns', your_name: 'Sam', partner_name: 'Alex', partner_email: 'alex@example.com', others: '' };
    answers.baby = { ...answers.baby, due_date: '2027-02-20', due_confirmed: true, saved_known: true, saved: '15000', deadline: '2027-02-15', hospital_name: 'Victoria Jubilee' };
    answers.accounts.push({ name: 'Hospital savings', kind: 'savings', balance: '15000', balance_confirmed: true, for_hospital: true });
    answers.obligations = answers.obligations.filter(o => o.name !== 'Streaming'); // dropped
    answers.groceries.find(g => g.name === 'Cooking oil').price = '1100';          // new price
    answers.groceries.push({ name: 'Eggs', usual_quantity: 1, unit: 'dozen', essential: true, category: 'food', price: '', store: '' });
    answers.baby_items = answers.baby_items.filter(b => b.name !== 'Onesies');     // removed from checklist

    const first = await onboarding.apply(repo, 'h1', onboarding.normalize(answers), { user, member, snap });
    assert.equal(first.counts.prices, 1, 'only the price that was typed is recorded (Rice is unchanged)');
    assert.equal(repo.prices[0].unit_price, 1100);
    assert.equal(repo.prices[0].source, 'user');
    const streaming = repo.tables.ff_obligations.find(o => o.name === 'Streaming');
    assert.equal(streaming.active, false, 'dropped bills are switched off, kept for history');
    assert.equal(repo.tables.ff_baby_items.some(b => b.name === 'Onesies'), false);
    const hospital = repo.tables.ff_goals[0];
    assert.equal(hospital.saved_amount, 15000);
    assert.equal(hospital.deadline, '2027-02-15');
    assert.equal(hospital.name, 'Hospital — Victoria Jubilee');
    assert.equal(repo.tables.ff_accounts.find(a => a.name === 'Hospital savings').reserved_for_goal_id, hospital.id);
    assert.ok(repo.settings.onboarding.completed_at);
    assert.equal(repo.settings.onboarding.profile.due_date, '2027-02-20');
    assert.equal(repo.settings.tithe.percent, 10);
    assert.deepEqual(first.partner, { email: 'alex@example.com', status: 'invited' });
    assert.ok(repo.writes.some(w => w.table === 'ff_households' && w.patch.name === 'The Browns'));

    // The same answers again, with the new rows still lacking ids (as a stale
    // browser tab would send them): matched by name, nothing duplicated.
    const counts = { a: repo.tables.ff_accounts.length, g: repo.tables.ff_grocery_items.length, i: repo.tables.ff_income_sources.length };
    const second = await onboarding.apply(repo, 'h1', onboarding.normalize(answers), { user, member, snap: viewOf(repo) });
    assert.equal(repo.tables.ff_accounts.length, counts.a);
    assert.equal(repo.tables.ff_grocery_items.length, counts.g);
    assert.equal(repo.tables.ff_income_sources.length, counts.i);
    assert.equal(second.counts.prices, 0, 'an unchanged price is not recorded again');
    assert.equal(repo.members.length, 2, 'the partner is invited once');
});

test('questionnaire: a renamed row keeps its id even when a new row takes its old name', async () => {
    const snap = snapshot();
    const repo = memoryRepo(snap);
    const answers = onboarding.prefill(snap, {});
    answers.groceries[0].name = 'Brown rice';                                   // Rice (id 9) renamed
    answers.groceries.push({ name: 'Rice', usual_quantity: 1, unit: 'bag', essential: true, category: 'food', price: '', store: '' });
    await onboarding.apply(repo, 'h1', onboarding.normalize(answers), { user: { id: 'u1' }, member: null, snap });
    const items = repo.tables.ff_grocery_items;
    assert.equal(items.find(i => i.id === ID(9)).name, 'Brown rice');
    assert.equal(items.filter(i => i.name === 'Rice').length, 1);
    assert.notEqual(items.find(i => i.name === 'Rice').id, ID(9));
});

test('routes: questionnaire endpoints pre-fill, preview without saving, and refuse bad answers', async () => {
    const snap = snapshot();
    let settingsWrites = 0;
    const repo = {
        async ensureHousehold() { return { household: { id: 'h1', settings: snap.settings }, member: { id: 'm1', role: 'owner' }, created: false }; },
        async loadSnapshot() { return snap; },
        async listMembers() { return [{ id: 'm1', email: 'me@example.com', display_name: 'Sam' }]; },
        async updateSettings() { settingsWrites += 1; return {}; }
    };
    const app = express();
    app.use(express.json());
    app.use((req, res, next) => { req.user = { id: 'u1', email: 'me@example.com', app_metadata: {} }; next(); });
    app.use('/api/family-finance', familyFinanceRoutes(null, { repo }));
    const server = app.listen(0);
    const base = `http://127.0.0.1:${server.address().port}/api/family-finance`;
    try {
        const household = await (await fetch(`${base}/household`)).json();
        assert.equal(household.onboarded, false, 'no completed questionnaire yet');
        assert.equal(household.user.family_only, false);
        const got = await (await fetch(`${base}/onboarding`)).json();
        assert.equal(got.answers.household.your_name, 'Sam');
        const preview = await fetch(`${base}/onboarding/preview`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ answers: got.answers }) });
        const body = await preview.json();
        assert.equal(preview.status, 200);
        assert.ok(body.sections.length >= 7);
        assert.equal(body.overview, undefined, 'only the read-back is sent');
        assert.equal(settingsWrites, 0, 'a preview saves nothing');
        got.answers.income[0].amount = '';
        const badRes = await fetch(`${base}/onboarding/preview`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ answers: got.answers }) });
        assert.equal(badRes.status, 400);
        assert.match((await badRes.json()).error, /Income, entry 1/);
    } finally { server.close(); }
});

test('sign-in: family-only accounts are sent to the family space, everyone else to the Command Center', async () => {
    const make = appMetadata => authRoutes({
        getConfig: () => ({}),
        verifyToken: async () => null,
        createAuthClient: () => ({ auth: { signInWithPassword: async () => ({ data: { user: { app_metadata: appMetadata }, session: { access_token: 'a', refresh_token: 'r' } }, error: null }) } })
    });
    for (const [meta, expected] of [[{ family_only: true }, '/family/'], [{}, '/dashboard']]) {
        const app = express();
        app.use(express.json());
        app.use('/auth', make(meta));
        const server = app.listen(0);
        try {
            const res = await fetch(`http://127.0.0.1:${server.address().port}/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'a@example.com', password: 'x' }) });
            assert.equal((await res.json()).redirect, expected);
        } finally { server.close(); }
    }
});
