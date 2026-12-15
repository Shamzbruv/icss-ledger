const test = require('node:test');
const assert = require('node:assert/strict');
const { toLedgerDate, summarizeLines, planInvoiceSync, actionKey, createInvoiceLedgerSync } = require('../src/services/invoiceLedgerSync');

const TODAY = '2026-12-15';
const invoice = (over = {}) => ({
    id: 'inv-1', invoice_number: 'INV-ICSS-100', currency: 'JMD', total_amount: 50000, amount_paid: 0,
    payment_status: 'UNPAID', issue_date: '2026-11-03T18:59:42.98+00:00', created_at: '2026-11-03T18:59:42.98+00:00',
    updated_at: '2026-11-10T15:00:00Z', ...over
});
const revenue = (amount, date = '2026-11-03') => [
    { code: '1100', debit: amount, credit: 0, date }, { code: '4000', debit: 0, credit: amount, date }
];
const payment = (amount, account = '1010', date = '2026-11-10') => [
    { code: account, debit: amount, credit: 0, date }, { code: '1100', debit: 0, credit: amount, date }
];
const plan = args => planInvoiceSync({ settingsRate: 158, today: TODAY, lines: [], ...args });
const net = (actions, code) => actions.flatMap(a => a.lines).filter(l => l.accountCode === code)
    .reduce((sum, l) => sum + l.debitAmount - l.creditAmount, 0);

test('ledger dates: timestamps become the Jamaica calendar date', () => {
    assert.equal(toLedgerDate('2026-11-03'), '2026-11-03');
    assert.equal(toLedgerDate('2026-11-03T18:59:42.98+00:00'), '2026-11-03');
    assert.equal(toLedgerDate('2026-11-04T02:00:00Z'), '2026-11-03'); // 9pm the night before in Kingston
    assert.equal(toLedgerDate('not a date', 'x'), 'x');
    assert.equal(toLedgerDate(null, null), null);
});

test('posting engine accepts the timestamp issue dates invoices now carry', () => {
    const { validateJournalLines } = require('../src/services/accountingViewModel');
    const lines = [{ accountCode: '1100', debitAmount: 60, creditAmount: 0 }, { accountCode: '4000', debitAmount: 0, creditAmount: 60 }];
    assert.throws(() => validateJournalLines(lines, '2026-11-03T18:59:42.98+00:00'));
    assert.doesNotThrow(() => validateJournalLines(lines, toLedgerDate('2026-11-03T18:59:42.98+00:00')));
});

test('a new unpaid invoice books revenue on its issue date and nothing else', () => {
    const p = plan({ invoice: invoice() });
    assert.equal(p.actions.length, 1);
    assert.equal(p.actions[0].kind, 'revenue');
    assert.equal(p.actions[0].date, '2026-11-03');
    assert.equal(net(p.actions, '1100'), 50000);
    assert.equal(net(p.actions, '4000'), -50000);
});

test('an invoice edited to PAID clears A/R with a payment on the paid date (the old edit route never did)', () => {
    const p = plan({ invoice: invoice({ payment_status: 'PAID', amount_paid: 50000, paid_at: '2026-11-20T16:00:00Z' }), lines: revenue(50000) });
    assert.deepEqual(p.actions.map(a => a.kind), ['payment']);
    assert.equal(p.actions[0].date, '2026-11-20');
    assert.equal(net(p.actions, '1010'), 50000);
    assert.equal(net(p.actions, '1100'), -50000);
    assert.equal(p.expected.ar, 0);
});

test('a fully synced invoice needs nothing, so running the sync again posts nothing', () => {
    const p = plan({ invoice: invoice({ payment_status: 'PAID', amount_paid: 50000 }), lines: [...revenue(50000), ...payment(50000)] });
    assert.equal(p.inSync, true);
    assert.equal(p.actions.length, 0);
});

test('partial payments post only the new amount, to cash when paid in cash', () => {
    const p = plan({
        invoice: invoice({ payment_status: 'PARTIAL', amount_paid: 30000 }),
        lines: [...revenue(50000), ...payment(10000)],
        payments: [{ amount: 20000, method: 'cash', payment_date: '2026-12-01T12:00:00-05:00' }]
    });
    assert.equal(p.actions.length, 1);
    assert.equal(p.actions[0].amount, 20000);
    assert.equal(p.actions[0].date, '2026-12-01');
    assert.equal(net(p.actions, '1000'), 20000);
});

test('lowering amount paid reverses only the difference, from the account holding the cash', () => {
    const p = plan({ invoice: invoice({ payment_status: 'PARTIAL', amount_paid: 10000 }), lines: [...revenue(50000), ...payment(30000, '1000')] });
    assert.deepEqual(p.actions.map(a => a.kind), ['payment_reversal']);
    assert.equal(p.actions[0].amount, 20000);
    assert.equal(net(p.actions, '1000'), -20000);
    assert.equal(net(p.actions, '1100'), 20000);
});

test('a total change adjusts revenue by the difference instead of reversing and reposting', () => {
    const up = plan({ invoice: invoice({ total_amount: 55000 }), lines: revenue(50000) });
    assert.deepEqual(up.actions.map(a => [a.kind, a.amount]), [['revenue', 5000]]);
    const down = plan({ invoice: invoice({ total_amount: 45000 }), lines: revenue(50000) });
    assert.deepEqual(down.actions.map(a => [a.kind, a.amount]), [['revenue_reduction', 5000]]);
    assert.equal(net(down.actions, '4000'), 5000);
});

test('PAID with amount_paid 0 is treated as paid in full and flagged', () => {
    const p = plan({ invoice: invoice({ payment_status: 'PAID', amount_paid: 0 }) });
    assert.deepEqual(p.actions.map(a => a.kind), ['revenue', 'payment']);
    assert.equal(p.expected.ar, 0);
    assert.match(p.notes[0], /treated as paid in full/);
});

test('a deposit parked in Customer Deposits is applied to the invoice once revenue is booked', () => {
    const lines = [{ code: '1010', debit: 60000, credit: 0, date: '2026-11-20' }, { code: '2010', debit: 0, credit: 60000, date: '2026-11-20' }];
    const p = plan({ invoice: invoice({ total_amount: 120000, amount_paid: 60000, payment_status: 'DEPOSIT' }), lines });
    assert.deepEqual(p.actions.map(a => a.kind), ['revenue', 'deposit_applied']);
    assert.equal(net(p.actions, '2010'), 60000);
    const after = summarizeLines([...lines, ...p.actions.flatMap(a => a.lines.map(l => ({ code: l.accountCode, debit: l.debitAmount, credit: l.creditAmount })))]);
    assert.equal(after.ar, 60000);
    assert.equal(after.deposits, 0);
});

test('a historical payment journal that credited revenue directly counts as both billed and collected', () => {
    const lines = [{ code: '1010', debit: 7000, credit: 0 }, { code: '4000', debit: 0, credit: 7000 }];
    const p = plan({ invoice: invoice({ total_amount: 7000, amount_paid: 7000, payment_status: 'PAID' }), lines });
    assert.equal(p.inSync, true);
});

test('USD invoices keep the rate their revenue was booked at', () => {
    const p = plan({ invoice: invoice({ currency: 'USD', total_amount: 81, amount_paid: 81, payment_status: 'PAID' }), lines: revenue(12798), settingsRate: 160 });
    assert.equal(p.rate, 158);
    assert.equal(p.rateSource, 'ledger');
    assert.deepEqual(p.actions.map(a => [a.kind, a.amount]), [['payment', 12798]]);
});

test('USD invoices with a locked rate use it; otherwise the settings rate', () => {
    assert.equal(plan({ invoice: invoice({ currency: 'USD', total_amount: 67.99, fx_rate: 159.09 }) }).actions[0].amount, 10816.53);
    assert.equal(plan({ invoice: invoice({ currency: 'USD', total_amount: 60 }) }).actions[0].amount, 9480);
});

test('a deleted invoice has its remaining revenue taken back', () => {
    const p = plan({ invoice: null, snapshot: { id: 'gone', invoice_number: 'INV-ICSS-9' }, lines: revenue(5000) });
    assert.deepEqual(p.actions.map(a => a.kind), ['revenue_reduction']);
    assert.equal(p.actions[0].date, TODAY);
});

test('adjustments never land in a closed period', () => {
    const p = plan({ invoice: invoice(), closedPeriods: new Set(['2026-11']) });
    assert.equal(p.actions[0].date, TODAY);
    assert.match(p.notes.join(' '), /closed/);
});

test('future-dated payments are posted today, not in the future', () => {
    const p = plan({ invoice: invoice({ payment_status: 'PAID', amount_paid: 50000, paid_at: '2027-03-01' }), lines: revenue(50000) });
    assert.equal(p.actions[0].date, TODAY);
});

test('idempotency keys depend on the starting balances', () => {
    const a = plan({ invoice: invoice() });
    const b = plan({ invoice: invoice() });
    assert.equal(actionKey(a, a.actions[0]), actionKey(b, b.actions[0]));
    const c = plan({ invoice: invoice({ total_amount: 60000 }), lines: revenue(50000) });
    assert.notEqual(actionKey(a, a.actions[0]), actionKey(c, c.actions[0]));
});

// ---------------------------------------------------------------------------
// Service with an in-memory Supabase stand-in
// ---------------------------------------------------------------------------
function fakeSupabase(tables) {
    class Query {
        constructor(name) { this.name = name; this.filters = []; this.patch = null; }
        select() { return this; }
        order() { return this; }
        eq(col, val) { this.filters.push(row => get(row, col) === val); return this; }
        in(col, vals) { this.filters.push(row => vals.includes(get(row, col))); return this; }
        update(patch) { this.patch = patch; return this; }
        range(from, to) { return Promise.resolve({ data: this.rows().slice(from, to + 1), error: null }); }
        rows() { return (tables[this.name] || []).filter(row => this.filters.every(f => f(row))); }
        then(resolve) {
            const rows = this.rows();
            if (this.patch) rows.forEach(row => Object.assign(row, this.patch));
            resolve({ data: rows, error: null });
        }
    }
    const get = (row, path) => path.split('.').reduce((v, k) => (v == null ? v : v[k]), row);
    return { from: name => new Query(name) };
}

test('service: sync posts the fixes once, resolves failed events, and a second run posts nothing', async () => {
    const tables = {
        invoices: [invoice({ company_id: 'c1', payment_status: 'PAID', amount_paid: 50000, paid_at: '2026-11-20T16:00:00Z' })],
        payments: [], journals: [], journal_lines: [], closed_periods: [],
        outbox_events: [{ id: 'e1', company_id: 'c1', publish_status: 'failed', aggregate_type: 'invoice', aggregate_id: 'inv-1' }]
    };
    const keys = new Set();
    const postJournalEntry = async entry => {
        if (keys.has(entry.accountingEventId)) throw new Error('duplicate key value violates unique constraint');
        keys.add(entry.accountingEventId);
        const id = `j${tables.journals.length + 1}`;
        tables.journals.push({ id, company_id: 'c1', source_id: entry.sourceId, source_type: 'INVOICE', status: 'posted', journal_date: entry.entryDate, narration: entry.description });
        entry.lines.forEach((l, i) => tables.journal_lines.push({ id: `${id}-${i}`, journal_id: id, debit: l.debitAmount, credit: l.creditAmount, chart_of_accounts: { code: l.accountCode } }));
        return { id };
    };
    const svc = createInvoiceLedgerSync({ supabase: fakeSupabase(tables), postJournalEntry, getAccountingSettings: async () => ({ fx_rate_usd_to_jmd: 158 }), now: () => new Date('2026-12-15T15:00:00Z') });

    const dry = await svc.sync('c1', { dryRun: true });
    assert.equal(dry.needed, 1);
    assert.equal(tables.journals.length, 0);

    const first = await svc.sync('c1');
    assert.deepEqual(first.posted.map(p => [p.kind, p.date]), [['revenue', '2026-11-03'], ['payment', '2026-11-20']]);
    assert.equal(first.resolvedEvents, 1);
    assert.equal(tables.outbox_events[0].publish_status, 'resolved');

    const second = await svc.sync('c1');
    assert.equal(second.needed, 0);
    assert.equal(tables.journals.length, 2);
});
