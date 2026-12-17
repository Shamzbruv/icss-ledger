const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');

const m = require('../src/services/familyFinance/money');
const engine = require('../src/services/familyFinance/engine');
const intent = require('../src/services/familyFinance/intent');
const conversation = require('../src/services/familyFinance/conversation');
const assistant = require('../src/services/familyFinance/assistant');
const familyFinanceRoutes = require('../src/routes/familyFinance');

// A realistic household. Prices are the household's own records.
function household(overrides = {}) {
    return {
        today: '2026-12-17',
        settings: { weekly_food_minimum: 12000, weekly_food_target: 16000, tithe: { enabled: true, percent: 10 } },
        accounts: [
            { id: 'a1', name: 'NCB', kind: 'bank', balance: 38000, balance_confirmed: true, balance_as_of: '2026-12-16' },
            { id: 'a2', name: 'Cash', kind: 'cash', balance: 4500, balance_confirmed: false, balance_as_of: '2026-12-16' }
        ],
        incomes: [
            { id: 'i1', name: 'Salary', amount: 120000, frequency: 'monthly', next_date: '2026-12-28', reliability: 'confirmed' },
            { id: 'i2', name: 'Side job', amount: 20000, frequency: 'monthly', next_date: '2026-12-20', reliability: 'uncertain' }
        ],
        obligations: [
            { id: 'o1', name: 'JPS electricity', category: 'bill', tier: 3, amount: 9000, frequency: 'monthly', next_due_date: '2026-12-22', consequence: 'Disconnection' },
            { id: 'o2', name: 'Car loan', category: 'loan', tier: 3, amount: 18000, frequency: 'monthly', next_due_date: '2027-01-05' },
            { id: 'o3', name: 'Family rent arrears', category: 'flexible_debt', tier: 5, amount: 10000, minimum_payment: 5000, frequency: 'monthly', next_due_date: '2026-12-24' },
            { id: 'o4', name: 'Streaming', category: 'other', tier: 7, amount: 1500, frequency: 'monthly', next_due_date: '2027-01-02' }
        ],
        goals: [{ id: 'g1', kind: 'hospital', name: 'Hospital / childbirth', target_amount: 200000, saved_amount: null, deadline: null, window_start: '2027-02-01', window_end: '2027-03-31', priority: 'critical', status: 'active' }],
        groceryItems: [
            { id: 'r', name: 'Rice', unit: 'bag', usual_quantity: 1, essential: true, category: 'food', substitutes: [], latest_price: { unit_price: 1450, source: 'receipt', observed_on: '2026-12-10' } },
            { id: 'c', name: 'Chicken', unit: 'lb', usual_quantity: 6, minimum_quantity: 3, essential: true, category: 'food', substitutes: ['Chicken back'], latest_price: { unit_price: 650, source: 'user' } },
            { id: 'cb', name: 'Chicken back', unit: 'lb', usual_quantity: 6, essential: true, category: 'food', substitutes: [], latest_price: { unit_price: 380, source: 'user' } },
            { id: 'o', name: 'Cooking oil', unit: 'bottle', usual_quantity: 1, essential: true, category: 'food', substitutes: [], latest_price: null },
            { id: 'd', name: 'Diapers', unit: 'pack', usual_quantity: 2, essential: true, category: 'baby', substitutes: [], latest_price: { unit_price: 2800, source: 'receipt' } },
            { id: 'j', name: 'Juice', unit: 'box', usual_quantity: 2, essential: false, category: 'food', substitutes: [], latest_price: { unit_price: 600, source: 'user' } }
        ],
        babyItems: [
            { id: 'b1', name: 'Crib', item_group: 'sleeping', stage: 'essential_before', quantity: 1, estimated_unit_price: 25000, price_source: 'user', status: 'needed' },
            { id: 'b2', name: 'Car seat', item_group: 'transportation', stage: 'essential_before', quantity: 1, estimated_unit_price: null, status: 'needed' },
            { id: 'b3', name: 'Onesies', item_group: 'clothing', stage: 'essential_before', quantity: 6, estimated_unit_price: 900, status: 'gifted' },
            { id: 'b4', name: 'Stroller', item_group: 'transportation', stage: 'postponable', quantity: 1, estimated_unit_price: 30000, status: 'needed' }
        ],
        ...overrides
    };
}

// ─── money ──────────────────────────────────────────────────────────────────
test('money: cents, half-up division, J$ formatting', () => {
    assert.equal(m.toCents(1234.565), 123457);
    assert.equal(m.toCents('0.1') + m.toCents('0.2'), 30);
    assert.equal(m.divideCentsUp(20000000, 6.571428), 3043479);
    assert.equal(m.formatJmd(1500000), 'J$15,000');
    assert.equal(m.formatJmd(1081653), 'J$10,816.53');
    assert.equal(m.formatJmd(-5000), '-J$50');
});

test('money: recurring dates clamp month ends and roll forward', () => {
    assert.deepEqual(m.occurrences({ next_date: '2027-01-31', frequency: 'monthly' }, '2027-01-01', '2027-04-01'), ['2027-01-31', '2027-02-28', '2027-03-31']);
    assert.deepEqual(m.occurrences({ next_date: '2026-12-01', frequency: 'fortnightly' }, '2026-12-10', '2027-01-01'), ['2026-12-15', '2026-12-29']);
    assert.deepEqual(m.occurrences({ next_date: '2027-01-01', frequency: 'semi_monthly' }, '2027-01-01', '2027-02-01'), ['2027-01-01', '2027-01-16']);
    assert.deepEqual(m.occurrences({ next_date: '2026-12-01', frequency: 'once' }, '2026-12-10', '2027-01-01'), []);
});

// ─── intent ─────────────────────────────────────────────────────────────────
test('intent: amounts in Jamaican phrasing, not quantities or dates', () => {
    assert.deepEqual(intent.parseAmounts('We received J$15,000 today'), [1500000]);
    assert.deepEqual(intent.parseAmounts('we got 15k'), [1500000]);
    assert.deepEqual(intent.parseAmounts('2 bags of rice on the 14th of 2027'), []);
    assert.deepEqual(intent.parseAmounts('JMD 8,250.50 at Hi-Lo'), [825050]);
});

test('intent: each example question maps to the right plan', () => {
    const cases = {
        'How much can we spend on groceries this week?': ['grocery_budget'],
        'We need rice, chicken, cooking oil and baby supplies. What can we afford?': ['grocery_list'],
        'How much should we put toward the hospital this month?': ['hospital'],
        'Can we make a rent payment without affecting our baby\'s preparations?': ['affordability'],
        'We received J$15,000 today. What should we do with it?': ['allocate_income'],
        'What do we need to cut back on to reach our hospital goal?': ['cut_back', 'hospital'],
        'We need groceries this week, but we also need J$200,000 for the hospital. How much can we afford to spend?': ['grocery_budget', 'hospital']
    };
    for (const [text, expected] of Object.entries(cases)) assert.deepEqual(intent.detectIntents(text), expected, text);
    assert.deepEqual(intent.parseItems('We need 2 bags of rice, chicken and baby supplies').map(i => [i.name, i.quantity]), [['rice', 2], ['chicken', null], ['baby supplies', null]]);
});

test('intent: statements that change records become proposals', () => {
    assert.equal(intent.detectRecord('We spent J$8,250 on groceries').kind, 'record_transaction');
    assert.equal(intent.detectRecord('We spent J$8,250 on groceries').payload.category, 'groceries');
    assert.deepEqual(intent.detectRecord('Rice costs J$1,450 at Hi-Lo').payload, { item_name: 'rice', unit_price: 1450, store: 'hi-lo', source: 'user' });
    assert.equal(intent.detectRecord('The least we need for food is 12k a week').payload.value, 12000);
    assert.equal(intent.detectRecord('We have already saved 35,000 for the hospital').kind, 'update_goal');
    assert.equal(intent.urgentSignal('JPS is going to disconnect us') !== null, true);
});

// ─── engine ─────────────────────────────────────────────────────────────────
test('success criterion: groceries vs the J$200,000 hospital goal gives a realistic, labelled limit', () => {
    const b = engine.groceryBudget(household());
    // Food minimum (2 weeks to the 28th) is protected first.
    assert.equal(b.limitCents, 2400000);
    assert.equal(b.perWeekCents, 1200000);
    assert.equal(b.basis, 'estimate'); // part of the cash balance is unconfirmed
    assert.equal(b.period.nextIncome.name, 'Salary');
    assert.equal(b.period.to, '2026-12-28');
    // The uncertain side job is never planned on.
    assert.ok(!b.lines.some(l => /Side job/.test(l.label)));
    // Electricity (due before payday, disconnection) is covered before hospital savings that are due in February.
    const jps = b.lines.find(l => /JPS/.test(l.label));
    const hosp = b.lines.find(l => l.key === 'hospital_period');
    assert.equal(jps.shortfallCents, 0);
    assert.equal(hosp.fundedCents, 950000);
    assert.ok(hosp.shortfallCents > 0);
    assert.match(b.adjustments[0], /JPS electricity/);
    // Hospital figures are labelled as not verified.
    assert.equal(b.hospital.savedBasis, 'to_be_confirmed');
    assert.equal(b.hospital.deadlineBasis, 'to_be_confirmed');
    assert.equal(b.hospital.planningDate, '2027-02-01');
    assert.ok(b.questions.some(q => q.field === 'hospital_saved'));
    assert.ok(b.questions.some(q => q.field === 'hospital_deadline'));
    // Every line in the breakdown says where its figure comes from.
    assert.ok(b.lines.every(l => ['confirmed', 'estimate', 'to_be_confirmed'].includes(l.basis)));
});

test('success criterion: the spoken answer covers balances, bills, essentials, hospital, income, shortfall and next steps', () => {
    const r = conversation.respond(household(), 'We need groceries this week, but we also need J$200,000 for the hospital. How much can we afford to spend?');
    assert.match(r.text, /Safe grocery spending until Mon, Dec 28, 2026: J\$24,000/);
    assert.match(r.text, /\(estimate\)/);
    assert.match(r.text, /Money on hand: J\$42,500/);
    assert.match(r.text, /Next reliable income: Salary/);
    assert.match(r.text, /JPS electricity/);
    assert.match(r.text, /Hospital goal: J\$200,000 target, saved amount to be confirmed/);
    assert.match(r.text, /Shortfall this period/);
    assert.match(r.text, /Next steps/);
    assert.doesNotMatch(r.text, /Safe grocery spending[^\n]*\(confirmed\)/);
});

test('essential food is never pushed down for the hospital goal', () => {
    // Very little money: the food minimum takes everything; hospital gets nothing.
    const snap = household({ accounts: [{ id: 'a1', name: 'NCB', balance: 20000, balance_confirmed: true, balance_as_of: '2026-12-16' }] });
    const b = engine.groceryBudget(snap);
    assert.equal(b.limitCents, 2000000);
    assert.equal(b.essentialShortfallCents, 400000);
    assert.equal(b.mode, 'survival');
    assert.equal(b.lines.find(l => l.key === 'hospital_period').fundedCents, 0);
    assert.ok(b.survivalReasons.length > 0);
});

test('bills marked essential sit with food, ahead of everything else', () => {
    const snap = household({ accounts: [{ id: 'a1', name: 'NCB', balance: 60000, balance_confirmed: true, balance_as_of: '2026-12-16' }] });
    snap.obligations.push({ id: 'o5', name: 'Rent', category: 'bill', tier: 3, essential: true, amount: 30000, frequency: 'monthly', next_due_date: '2026-12-20', consequence: 'Eviction' });
    const b = engine.groceryBudget(snap);
    const rent = b.lines.find(l => /Rent$/.test(l.label));
    assert.equal(rent.tier, 1);
    assert.equal(rent.shortfallCents, 0);
    // 60,000 − food 24,000 − rent 30,000 leaves 6,000 for the 9,000 electricity bill.
    assert.equal(b.lines.find(l => /JPS/.test(l.label)).fundedCents, 600000);
    assert.equal(b.lines.find(l => l.key === 'hospital_period').fundedCents, 0);
});

test('no recorded price, no guess: unpriced items are listed, never estimated', () => {
    const plan = engine.planGroceryList(household(), [{ name: 'rice' }, { name: 'cooking oil' }, { name: 'ackee' }], 2400000);
    assert.deepEqual(plan.unpriced, ['cooking oil', 'ackee']);
    assert.equal(plan.totalCents, 145000);
    assert.equal(plan.fits, true);
});

test('over the limit: drop optional, then accepted cheaper swaps, then smaller quantities', () => {
    const plan = engine.planGroceryList(household(), [{ name: 'rice' }, { name: 'chicken' }, { name: 'juice' }, { name: 'diapers' }], 900000);
    assert.equal(plan.totalCents, 1215000);
    // 12,150 − juice 1,200 − chicken→chicken back 1,620 = 9,330; one pack of diapers fewer = 6,530.
    assert.deepEqual(plan.suggestions.map(s => s.kind), ['drop_optional', 'substitute', 'reduce']);
    assert.equal(plan.suggestions[1].substitute, 'Chicken back');
    assert.equal(plan.suggestions[2].name, 'Diapers');
    assert.equal(plan.plannedCents, 653000);
    assert.equal(plan.essentialShortfallCents, 0);
    assert.equal(plan.roomCents, 247000);
});

test('shortfall for essential food is identified when even the minimum list does not fit', () => {
    const plan = engine.planGroceryList(household(), [{ name: 'rice' }, { name: 'chicken' }, { name: 'diapers' }], 300000);
    assert.ok(plan.essentialShortfallCents > 0);
    assert.ok(plan.suggestions.some(s => s.kind === 'reduce'));
});

test('food minimum falls back to the essential list at recorded prices, labelled as an estimate', () => {
    const snap = household({ settings: {} });
    const food = engine.foodMinimum(snap);
    assert.equal(food.basis, 'estimate');
    assert.deepEqual(food.unpriced, ['Cooking oil']);
    // rice 1450 + chicken 6x650 + chicken back 6x380 + diapers 2x2800
    assert.equal(food.weeklyCents, 145000 + 390000 + 228000 + 560000);
    const none = engine.foodMinimum(household({ settings: {}, groceryItems: [] }));
    assert.equal(none.weeklyCents, null);
    assert.equal(engine.groceryBudget(household({ settings: {}, groceryItems: [] })).limitCents, null);
});

test('hospital goal: remaining, weekly and monthly amounts adjust when the deadline or savings change', () => {
    const base = engine.goalPlan(household(), household().goals[0]);
    assert.equal(base.remainingCents, 20000000);
    assert.equal(base.remainingIsUpperBound, true);
    const confirmed = engine.goalPlan(household(), { ...household().goals[0], saved_amount: 50000, deadline: '2027-03-01' });
    assert.equal(confirmed.remainingCents, 15000000);
    assert.equal(confirmed.deadlineBasis, 'confirmed');
    assert.ok(confirmed.perWeekCents < base.perWeekCents);
    // Late in the window with nothing saved, the weekly amount rises.
    const later = engine.goalPlan(household({ today: '2027-01-20' }), household().goals[0]);
    assert.ok(later.perWeekCents > base.perWeekCents);
});

test('hospital goal: unreachable from confirmed income gives the shortfall and alternatives, no invented income', () => {
    const ov = engine.overview(household());
    const f = ov.hospitalFeasibility;
    assert.equal(f.status, 'behind');
    assert.ok(f.shortfallCents > 0);
    const kinds = f.alternatives.map(a => a.kind);
    assert.ok(kinds.includes('later_date'));
    assert.ok(kinds.includes('confirm_saved'));
    assert.ok(!f.alternatives.some(a => /side job|extra income|borrow/i.test(a.text)));
});

test('baby plan: owned/gifted items are not budgeted; unpriced items are flagged', () => {
    const baby = engine.babyPlan(household(), engine.goalPlan(household(), household().goals[0]));
    assert.equal(baby.essentialBeforeCents, 2500000);
    assert.deepEqual(baby.essentialBeforeUnpriced, ['Car seat']);
    assert.equal(baby.stages.essential_before.coveredCount, 1);
    assert.equal(baby.postponableCents, 3000000);
});

test('income split never hands out more than received and is only a suggestion', () => {
    for (const amount of [100, 1500000, 25000000]) {
        const a = engine.allocateIncome(household(), amount);
        assert.equal(a.buckets.reduce((s, b) => s + b.cents, 0), amount);
    }
    const big = engine.allocateIncome(household(), 25000000);
    assert.ok(big.buckets.find(b => b.key === 'tithes_commitments').cents >= 2500000);
    assert.ok(big.buckets.find(b => b.key === 'remaining').cents > 0);
    // Tithe first when the household says so.
    const first = engine.allocateIncome(household({ settings: { weekly_food_minimum: 12000, tithe: { enabled: true, percent: 10, order: 'first' } } }), 1500000);
    assert.equal(first.buckets.find(b => b.key === 'tithes_commitments').cents, 150000);
});

test('affordability: rent payment protecting the baby gives a safe maximum', () => {
    const r = engine.affordability(household(), { amountCents: 500000, tier: 5, label: 'Family rent', protect: ['baby'] });
    assert.equal(r.safe, false);
    assert.equal(r.maxSafeCents, 0);
    const rich = household({ accounts: [{ id: 'a1', name: 'NCB', balance: 200000, balance_confirmed: true, balance_as_of: '2026-12-16' }] });
    const ok = engine.affordability(rich, { amountCents: 500000, tier: 5, label: 'Family rent', protect: ['baby'] });
    assert.equal(ok.safe, true);
    assert.ok(ok.maxSafeCents >= 500000);
});

test('cut-back options never include essentials', () => {
    const r = engine.cutBackOptions(household(), household().goals[0]);
    const names = r.options.map(o => o.name);
    assert.ok(names.includes('Streaming'));
    assert.ok(names.includes('Family rent arrears'));
    assert.ok(!names.some(n => /JPS|Car loan|Rice|Food minimum/.test(n)));
});

test('no balances or income recorded: the assistant asks instead of guessing', () => {
    const empty = household({ accounts: [], incomes: [] });
    const r = conversation.respond(empty, 'How much can we spend on groceries this week?');
    assert.match(r.text, /How much do you have available right now/);
    assert.deepEqual(r.state, { awaiting: { intent: 'grocery_budget', field: 'balances' } });
});

test('follow-up answer to a missing food minimum is proposed, not saved', () => {
    const snap = household({ settings: {}, groceryItems: [] });
    const first = conversation.respond(snap, 'How much can we spend on groceries this week?');
    assert.equal(first.state.awaiting.field, 'weekly_food_minimum');
    const second = conversation.respond(snap, '12,000', first.state);
    assert.equal(second.proposal.kind, 'update_setting');
    assert.equal(second.proposal.payload.value, 12000);
    assert.match(second.text, /confirm/i);
});

test('urgent words switch to the short-term survival budget', () => {
    const r = conversation.respond(household(), 'JPS is going to disconnect us, what do we do?');
    assert.match(r.text, /survival budget/i);
});

// ─── assistant (Claude path with a fake client) ─────────────────────────────
function fakeClient(script) {
    const calls = [];
    const create = async request => {
        calls.push(JSON.parse(JSON.stringify(request)));
        const step = script.shift();
        if (step instanceof Error) throw step;
        return step;
    };
    return { calls, beta: { messages: { create } }, messages: { create } };
}

test('assistant: Claude gets figures only through tools; proposals are returned, not executed', async () => {
    const client = fakeClient([
        { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 't1', name: 'grocery_budget', input: {} }, { type: 'tool_use', id: 't2', name: 'propose_record', input: { kind: 'record_transaction', payload: { direction: 'out', amount: 8250, category: 'groceries' }, summary: 'Record J$8,250 groceries' } }] },
        { stop_reason: 'end_turn', content: [{ type: 'text', text: 'You can spend J$24,000 until the 28th (estimate). Please confirm the J$8,250 grocery record.' }] }
    ]);
    const r = await assistant.respond(household(), { text: 'We spent 8250 on groceries, how much is left for food?', via: 'voice' }, { client });
    assert.equal(r.engine, 'claude');
    assert.equal(r.proposals.length, 1);
    assert.equal(r.proposals[0].kind, 'record_transaction');
    assert.equal(r.cards[0].type, 'grocery_budget');
    // The tool result handed to Claude has formatted J$ strings, not raw cents.
    const toolResults = client.calls[1].messages.at(-1).content;
    const budget = JSON.parse(toolResults[0].content);
    assert.equal(budget.safeGroceryLimit, 'J$24,000');
    assert.equal(JSON.parse(toolResults[1].content).status, 'proposed');
    // Request shape: Opus 5.5 default, effort set, refusal fallbacks on, voice noted.
    assert.equal(client.calls[0].model, assistant.DEFAULT_MODEL);
    assert.equal(client.calls[0].output_config.effort, 'medium');
    assert.equal(client.calls[0].fallbacks, 'default');
    assert.match(client.calls[0].messages.at(-1).content, /voice input/);
});

test('assistant: falls back to the built-in planner if the AI call fails', async () => {
    const client = fakeClient([new Error('network down')]);
    const warn = console.warn;
    console.warn = () => {};
    try {
        const r = await assistant.respond(household(), { text: 'How much can we spend on groceries this week?' }, { client });
        assert.equal(r.engine, 'rules');
        assert.match(r.text, /J\$24,000/);
    } finally {
        console.warn = warn;
    }
});

test('assistant: present() turns every cents field into J$ text', () => {
    assert.deepEqual(assistant.present({ limitCents: 2400000, nested: [{ amountCents: 5000, label: 'x' }], basis: 'estimate' }), { limit: 'J$24,000', nested: [{ amount: 'J$50', label: 'x' }], basis: 'estimate' });
});

// ─── routes (fake repo) ─────────────────────────────────────────────────────
function fakeRepo(snap) {
    const pending = [];
    const executed = [];
    const messages = [];
    return {
        executed, pending, messages,
        supabase: null,
        async ensureHousehold(user) { if (!user) { const e = new Error('Sign in required.'); e.status = 401; throw e; } return { household: { id: 'h1', settings: snap.settings }, member: { role: 'owner' }, created: false }; },
        async loadSnapshot() { return snap; },
        async getOrCreateConversation() { return { id: 'c1', state: {} }; },
        async conversationMessages() { return []; },
        async addMessage(id, row) { const msg = { id: `m${messages.length}`, ...row }; messages.push(msg); return msg; },
        async saveConversationState() {},
        async addPendingAction(h, c, proposal) { const row = { id: `00000000-0000-4000-8000-00000000000${pending.length + 1}`, status: 'pending', ...proposal }; pending.push(row); return row; },
        async getPendingAction(h, id) { const row = pending.find(p => p.id === id); if (!row) { const e = new Error('Not found.'); e.status = 404; throw e; } return row; },
        async decidePendingAction(id, status) { const row = pending.find(p => p.id === id && p.status === 'pending'); if (!row) return []; row.status = status; return [row]; },
        async saveAllocation() { return { id: 'alloc1' }; },
        async pendingActions() { return pending.filter(p => p.status === 'pending'); },
        async updateSettings(h, patch) { return { settings: { ...snap.settings, ...patch } }; },
        must: async x => x
    };
}

async function withServer(router, fn) {
    const app = express();
    app.use(express.json());
    app.use((req, res, next) => { req.user = { id: 'u1', email: 'parent@example.com' }; next(); });
    app.use('/api/family-finance', router);
    const server = app.listen(0);
    const base = `http://127.0.0.1:${server.address().port}/api/family-finance`;
    try { await fn(base); } finally { server.close(); }
}

test('routes: an assistant message stores a proposal; confirming twice only saves once', async () => {
    const snap = household();
    const repo = fakeRepo(snap);
    const respond = async () => ({ text: 'Please confirm.', cards: [], proposals: [{ kind: 'record_price', payload: { item_name: 'oil', unit_price: 1200 }, summary: 'Record oil at J$1,200' }], state: {}, engine: 'rules' });
    await withServer(familyFinanceRoutes(null, { repo, respond }), async base => {
        const res = await fetch(`${base}/assistant/message`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: 'Oil costs J$1,200', via: 'voice' }) });
        const body = await res.json();
        assert.equal(res.status, 200);
        assert.equal(body.pending.length, 1);
        assert.equal(repo.pending[0].status, 'pending');
        assert.equal(repo.messages.length, 2);
        assert.equal(repo.messages[0].via, 'voice');
        // Cancel, then a late confirm is refused.
        const cancel = await fetch(`${base}/pending/${body.pending[0].id}/cancel`, { method: 'POST' });
        assert.equal(cancel.status, 200);
        const confirm = await fetch(`${base}/pending/${body.pending[0].id}/confirm`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
        assert.equal(confirm.status, 409);
    });
});

test('routes: settings are validated', async () => {
    assert.deepEqual(familyFinanceRoutes.cleanSettings({ weekly_food_minimum: '12,000', tithe: { enabled: true, percent: 10, order: 'first' } }), { weekly_food_minimum: 12000, tithe: { enabled: true, percent: 10, order: 'first' } });
    assert.throws(() => familyFinanceRoutes.cleanSettings({ tithe: { enabled: true, percent: 0 } }), /Tithe percent/);
    assert.throws(() => familyFinanceRoutes.cleanSettings({ weekly_food_minimum: 12000, weekly_food_target: 8000 }), /cannot be below/);
});

test('routes: affordability endpoint returns the safe maximum', async () => {
    const repo = fakeRepo(household());
    await withServer(familyFinanceRoutes(null, { repo }), async base => {
        const res = await fetch(`${base}/affordability`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ amount: 5000, tier: 5, label: 'Family rent', protect: ['baby'] }) });
        const body = await res.json();
        assert.equal(res.status, 200);
        assert.equal(body.safe, false);
        assert.equal(body.maxSafeCents, 0);
        assert.equal(body.nextIncome.name, 'Salary');
    });
});
