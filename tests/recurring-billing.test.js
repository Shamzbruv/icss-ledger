const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');

const dates = require('../src/services/recurringBilling/dates');
const { multiplyRoundHalfUp, getUsdJmdRate, resolveScheduleAmount } = require('../src/services/recurringBilling/fx');
const { buildMilestones, selectReminder } = require('../src/services/recurringBilling/reminders');
const { createRecurringBillingService } = require('../src/services/recurringBilling/service');
const { renderNotes } = require('../src/services/recurringBilling/templates');
const { normalizeScheduleInput } = require('../src/routes/recurringInvoices');

// ---------------------------------------------------------------- dates

test('month-end issue dates clamp without drifting', () => {
    assert.equal(dates.nextIssueDate('2027-01-31', 'monthly', 31), '2027-02-28');
    assert.equal(dates.nextIssueDate('2027-02-28', 'monthly', 31), '2027-03-31');
    assert.equal(dates.nextIssueDate('2027-03-31', 'monthly', 31), '2027-04-30');
    assert.equal(dates.nextIssueDate('2028-01-31', 'monthly', 31), '2028-02-29'); // leap year
    assert.equal(dates.nextIssueDate('2027-01-30', 'monthly', 30), '2027-02-28');
    assert.equal(dates.nextIssueDate('2027-12-14', 'monthly', 14), '2028-01-14'); // year rollover
    assert.equal(dates.nextIssueDate('2027-11-30', 'quarterly', 30), '2028-02-29');
    assert.equal(dates.nextIssueDate('2028-02-29', 'yearly', 29), '2029-02-28');
    assert.equal(dates.firstIssueDate('2026-12-15', 14), '2027-01-14');
    assert.equal(dates.firstIssueDate('2027-02-10', 31), '2027-02-28');
    assert.equal(dates.firstIssueDate('2027-01-14', 14), '2027-01-14');
});

test('due dates: same day next month (clamped) or N days after issue', () => {
    assert.equal(dates.dueDateFor('2027-01-14', { due_rule: 'same_day_next_month' }), '2027-02-14');
    assert.equal(dates.dueDateFor('2027-01-31', { due_rule: 'same_day_next_month' }), '2027-02-28');
    assert.equal(dates.dueDateFor('2027-12-14', { due_rule: 'same_day_next_month' }), '2028-01-14');
    assert.equal(dates.dueDateFor('2027-01-14', { due_rule: 'days_after_issue', due_days: 30 }), '2027-02-13');
    assert.equal(dates.dueDateFor('2027-02-14', { due_rule: 'days_after_issue', due_days: 30 }), '2027-03-16');
});

test('billing period labels', () => {
    assert.deepEqual(dates.billingPeriod('2027-01-14', 'monthly'), { start: '2027-01-01', label: 'January 2027' });
    assert.equal(dates.billingPeriod('2027-11-14', 'quarterly').label, 'November – January 2028');
    assert.equal(dates.billingPeriod('2027-03-14', 'yearly').label, 'March 2027 – February 2028');
});

test('missed runs catch up once, without a backlog', () => {
    const plan = dates.resolveRun({ nextRunIso: '2027-01-14', todayIso: '2027-04-02', frequency: 'monthly', issueDay: 14 });
    assert.equal(plan.runDate, '2027-03-14');
    assert.deepEqual(plan.skipped, ['2027-01-14', '2027-02-14']);
    assert.equal(plan.following, '2027-04-14');
    const onTime = dates.resolveRun({ nextRunIso: '2027-01-14', todayIso: '2027-01-14', frequency: 'monthly', issueDay: 14 });
    assert.deepEqual([onTime.runDate, onTime.skipped.length, onTime.following], ['2027-01-14', 0, '2027-02-14']);
    assert.equal(dates.resolveRun({ nextRunIso: '2027-01-14', todayIso: '2027-01-13', frequency: 'monthly', issueDay: 14 }).runDate, null);
    const ended = dates.resolveRun({ nextRunIso: '2027-06-14', todayIso: '2027-06-20', frequency: 'monthly', issueDay: 14, endDate: '2027-06-01' });
    assert.equal(ended.runDate, null);
    assert.equal(ended.ended, true);
});

test('business date uses America/Jamaica (UTC-5, no DST)', () => {
    assert.equal(dates.businessToday(new Date('2027-01-15T04:59:00Z')), '2027-01-14');
    assert.equal(dates.businessToday(new Date('2027-01-15T05:00:00Z')), '2027-01-15');
    assert.equal(dates.businessToday(new Date('2027-07-15T04:30:00Z')), '2027-07-14');
});

// ---------------------------------------------------------------- money

test('USD -> JMD conversion rounds half-up to the cent with exact decimals', () => {
    assert.equal(multiplyRoundHalfUp('67.99', '159.09'), 10816.53);
    assert.equal(multiplyRoundHalfUp(67.99, 159.09), 10816.53);
    assert.equal(multiplyRoundHalfUp('1.005', '1'), 1.01); // float math gives 1.00
    assert.equal(multiplyRoundHalfUp('0.125', '1'), 0.13);
    assert.equal(multiplyRoundHalfUp('0.124', '1'), 0.12);
    assert.equal(multiplyRoundHalfUp('100', '157.5'), 15750);
    assert.equal(multiplyRoundHalfUp('67.99', '160.123456'), 10886.79);
    assert.throws(() => multiplyRoundHalfUp('-1', '2'));
});

test('fixed JMD amount from a manually entered rate', async () => {
    const amount = await resolveScheduleAmount({ amount_mode: 'fixed_jmd', amount_usd: '67.99', manual_fx_rate: '159.09' }, {});
    assert.equal(amount.total, 10816.53);
    assert.equal(amount.currency, 'JMD');
    assert.equal(amount.fxRateSource, 'manual (set on schedule)');
    await assert.rejects(resolveScheduleAmount({ amount_mode: 'fixed_jmd', amount_usd: '67.99' }, {}), /Fixed JMD amount is not set/);
    assert.equal((await resolveScheduleAmount({ amount_mode: 'fixed_usd', amount_usd: '67.99' }, {})).currency, 'USD');
});

test('live rate failure falls back to the last known rate and flags it', async () => {
    const saved = [];
    const repo = {
        saveExchangeRate: async row => saved.push(row),
        getLastExchangeRate: async () => ({ rate: '158.5', rate_date: '2027-01-10', source: 'open.er-api.com (mid-market)' })
    };
    const ok = await getUsdJmdRate({ repo, today: '2027-01-14', fetchImpl: async () => ({ ok: true, json: async () => ({ result: 'success', rates: { JMD: 159.09 } }) }) });
    assert.deepEqual([ok.rate, ok.isFallback, saved.length], [159.09, false, 1]);
    const down = await getUsdJmdRate({ repo, today: '2027-01-14', fetchImpl: async () => { throw new Error('ECONNRESET'); } });
    assert.equal(down.rate, 158.5);
    assert.equal(down.isFallback, true);
    assert.match(down.warning, /ECONNRESET.*158\.5.*2027-01-10/);
    await assert.rejects(getUsdJmdRate({ repo: { getLastExchangeRate: async () => null }, today: '2027-01-14', fetchImpl: async () => ({ ok: false, status: 503 }) }), /no previous rate/);
    const converted = await resolveScheduleAmount({ amount_mode: 'usd_converted', amount_usd: '67.99' }, { rateProvider: async () => down });
    assert.equal(converted.total, multiplyRoundHalfUp('67.99', '158.5'));
    assert.equal(converted.isFallback, true);
});

// ---------------------------------------------------------------- reminders

test('default reminder schedule: -7, due, +3, +7, then every 7 days, max 4 overdue', () => {
    assert.deepEqual(buildMilestones().map(m => [m.kind, m.offset, Boolean(m.ccAdmin)]), [
        ['upcoming_7d', -7, false], ['due_today', 0, false], ['overdue_3d', 3, false],
        ['overdue_7d', 7, true], ['overdue_14d', 14, true], ['overdue_21d', 21, true]
    ]);
});

test('reminder selection: one at a time, never repeated, latest only after missed days', () => {
    const invoice = { payment_status: 'UNPAID', due_date: '2027-02-14', issue_date: '2027-01-14T17:00:00Z' };
    const pick = (today, sent = []) => selectReminder({ invoice, todayIso: today, sentKinds: sent })?.kind || null;
    assert.equal(pick('2027-02-06'), null);
    assert.equal(pick('2027-02-07'), 'upcoming_7d');
    assert.equal(pick('2027-02-08', ['upcoming_7d']), null);
    assert.equal(pick('2027-02-14', ['upcoming_7d']), 'due_today');
    assert.equal(pick('2027-02-15', ['upcoming_7d']), null); // no "due today" after the day
    assert.equal(pick('2027-02-17', ['upcoming_7d', 'due_today']), 'overdue_3d');
    assert.equal(pick('2027-02-21', ['upcoming_7d', 'due_today', 'overdue_3d']), 'overdue_7d');
    assert.equal(pick('2027-02-26', ['overdue_3d']), 'overdue_7d'); // missed days: latest applicable only
    assert.equal(pick('2027-03-20', ['overdue_3d']), 'overdue_21d');
    assert.equal(pick('2027-03-07', ['overdue_21d']), null); // never go backwards
    assert.equal(pick('2027-06-01', ['overdue_3d', 'overdue_7d', 'overdue_14d', 'overdue_21d']), null); // capped
    const firm = selectReminder({ invoice, todayIso: '2027-02-21', sentKinds: [] });
    assert.equal(firm.daysOverdue, 7);
    assert.equal(firm.ccAdmin, true);
});

test('reminders only for Unpaid/Partial, not paused, not on the issue day', () => {
    const base = { due_date: '2027-02-14', issue_date: '2027-01-14' };
    const at = (invoice, today = '2027-02-17') => selectReminder({ invoice: { ...base, ...invoice }, todayIso: today });
    assert.equal(at({ payment_status: 'PAID' }), null);
    assert.equal(at({ payment_status: 'DEPOSIT' }), null);
    assert.equal(at({ payment_status: 'PARTIAL' }).kind, 'overdue_3d');
    assert.equal(at({ payment_status: 'UNPAID', reminders_paused: true }), null);
    assert.equal(at({ payment_status: 'UNPAID', issue_date: '2027-02-10' }, '2027-02-10'), null);
    assert.equal(selectReminder({ invoice: { ...base, payment_status: 'UNPAID' }, todayIso: '2027-02-17', enabled: false }), null);
});

// ---------------------------------------------------------------- engine (in-memory)

function memoryRepo() {
    const db = { schedules: new Map(), invoices: new Map(), items: [], logs: [], payments: [], events: [], rates: [] };
    let seq = 100;
    const withClient = inv => inv && ({ ...inv, clients: db.clients.get(inv.client_id), invoice_items: db.items.filter(i => i.invoice_id === inv.id) });
    const withJoins = s => s && ({ ...s, clients: db.clients.get(s.client_id) || null, service_plans: null });
    db.clients = new Map();
    const repo = {
        db,
        async listSchedules() { return [...db.schedules.values()].map(withJoins); },
        async getSchedule(id) { return withJoins(db.schedules.get(id)); },
        async listDueSchedules(today) { return [...db.schedules.values()].filter(s => s.status === 'active' && s.next_run_date <= today).map(withJoins); },
        async updateSchedule(id, patch, { expectNextRun } = {}) {
            const s = db.schedules.get(id);
            if (expectNextRun && s.next_run_date !== expectNextRun) return null;
            Object.assign(s, patch);
            return withJoins(s);
        },
        async findInvoiceForPeriod(sid, start) { return [...db.invoices.values()].find(i => i.recurring_schedule_id === sid && i.billing_period_start === start) || null; },
        async createInvoice(buildRow, items) {
            const row = buildRow(`INV-ICSS-${++seq}`);
            if ([...db.invoices.values()].some(i => i.recurring_schedule_id === row.recurring_schedule_id && i.billing_period_start === row.billing_period_start)) return { duplicate: true };
            const invoice = { id: randomUUID(), ...row };
            db.invoices.set(invoice.id, invoice);
            items.forEach(item => db.items.push({ ...item, invoice_id: invoice.id }));
            return { invoice: { ...invoice } };
        },
        async relabelInvoiceItems(id, from, to) { db.items.filter(i => i.invoice_id === id).forEach(i => { i.description = i.description.split(from).join(to); }); },
        async updateInvoice(id, patch) { Object.assign(db.invoices.get(id), patch); return { ...db.invoices.get(id) }; },
        async getInvoice(id) { return withClient(db.invoices.get(id)); },
        async listOpenRecurringInvoices() { return [...db.invoices.values()].filter(i => i.recurring_schedule_id && ['UNPAID', 'PARTIAL'].includes(i.payment_status)).map(withClient); },
        async listEmailLogs(ids) { return db.logs.filter(l => ids.includes(l.invoice_id)); },
        async getEmailLog(id) { return db.logs.filter(l => l.invoice_id === id); },
        async listUndeliveredInvoices() {
            return [...db.invoices.values()].filter(i => !db.logs.some(l => l.invoice_id === i.id && l.kind === 'invoice' && (l.status === 'sent' || l.attempts >= 5))).map(i => i.id);
        },
        async claimEmail(row) {
            const existing = db.logs.find(l => l.invoice_id === row.invoice_id && l.kind === row.kind);
            if (!existing) { const log = { id: randomUUID(), ...row, status: 'sending', attempts: 1 }; db.logs.push(log); return { claimed: true, log }; }
            if (existing.status === 'failed' && existing.attempts < 5) { existing.status = 'sending'; existing.attempts++; return { claimed: true, log: existing }; }
            return { claimed: false, log: existing };
        },
        async finishEmail(id, { ok, error }) { Object.assign(db.logs.find(l => l.id === id), { status: ok ? 'sent' : 'failed', last_error: error || null }); },
        async markOverdue(today) {
            const hit = [...db.invoices.values()].filter(i => i.recurring_schedule_id && ['UNPAID', 'PARTIAL'].includes(i.payment_status) && i.due_date < today && i.status !== 'overdue');
            hit.forEach(i => { i.status = 'overdue'; });
            return hit;
        },
        async previewOverdue(today) { return [...db.invoices.values()].filter(i => ['UNPAID', 'PARTIAL'].includes(i.payment_status) && i.due_date < today && i.status !== 'overdue'); },
        async insertPayment(row) { const p = { id: randomUUID(), ...row }; db.payments.push(p); return p; },
        async listPayments(id) { return db.payments.filter(p => p.invoice_id === id); },
        async saveExchangeRate(row) { db.rates.push(row); },
        async getLastExchangeRate() { return db.rates[db.rates.length - 1] || null; },
        async queueInvoiceEvent(event) { db.events.push(event); }
    };
    return repo;
}

function setup({ today = '2027-01-14', schedule = {}, failSends = 0 } = {}) {
    const repo = memoryRepo();
    const clientId = randomUUID();
    repo.db.clients.set(clientId, { id: clientId, name: 'Test Client Ltd', email: 'client@client-test.dev', billing_email: null });
    const sid = randomUUID();
    repo.db.schedules.set(sid, {
        id: sid, company_id: randomUUID(), client_id: clientId, label: 'Content Refresh', billing_email: null, cc_emails: null,
        service_code: 'REFRESH', line_description: 'Content Refresh plan', currency: 'JMD', amount_mode: 'fixed_jmd',
        amount_usd: 67.99, manual_fx_rate: 159.09, fixed_amount_jmd: 10816.53, frequency: 'monthly', issue_day: 14,
        due_rule: 'same_day_next_month', due_days: 30, start_date: '2027-01-14', end_date: null, next_run_date: '2027-01-14',
        status: 'active', payment_method: 'wire', payment_instructions: 'Bank: Test Bank\nAccount: 000-TEST',
        notes_template: null, reminders_enabled: true, reminder_config: {}, send_receipt_on_payment: true, ...schedule
    });
    const clock = { today };
    const sent = [];
    let failuresLeft = failSends;
    const deliver = async (kind, to, subject, cc) => {
        if (failuresLeft > 0) { failuresLeft--; throw new Error('Resend is down'); }
        sent.push({ kind, to, subject, cc });
    };
    const billing = createRecurringBillingService({
        repo,
        env: { RECURRING_BILLING_ADMIN_EMAIL: 'owner@icss-test.dev', RECURRING_PROOF_OF_PAYMENT_EMAIL: 'owner@icss-test.dev' },
        now: () => new Date(`${clock.today}T15:00:00Z`),
        sleep: async () => {},
        logger: { log() {}, error() {}, warn() {} },
        generateInvoicePDF: async () => Buffer.from('%PDF'),
        sendInvoiceEmail: async (to, subject, text, html, pdf, number, bcc, cc) => deliver(pdf ? 'pdf' : 'mail', to, subject, cc),
        sendEmail: async (to, subject, html, cc) => { await deliver('mail', to, subject, cc); return true; },
        generateReferenceCode: (name, number) => `ICSS-TES-${number}`
    });
    return { repo, billing, clock, sent, sid };
}

test('running the job twice on the same day creates exactly one invoice', async () => {
    const { repo, billing, sent, sid } = setup();
    const first = await billing.runDaily();
    const second = await billing.runDaily();
    assert.equal(first.created.length, 1);
    assert.equal(second.created.length, 0);
    assert.equal(repo.db.invoices.size, 1);
    const invoice = [...repo.db.invoices.values()][0];
    assert.equal(invoice.total_amount, 10816.53);
    assert.equal(invoice.currency, 'JMD');
    assert.equal(invoice.payment_status, 'UNPAID');
    assert.equal(invoice.payment_expected_percentage, 100);
    assert.equal(invoice.billing_period, 'January 2027');
    assert.equal(invoice.due_date, '2027-02-14');
    assert.equal(invoice.fx_rate, 159.09);
    assert.match(invoice.notes, /INV-ICSS-101 as the payment reference/);
    assert.match(invoice.notes, /sender's responsibility/);
    assert.equal(repo.db.schedules.get(sid).next_run_date, '2027-02-14');
    assert.equal(sent.filter(s => s.kind === 'pdf').length, 1);
    assert.match(sent.find(s => s.kind === 'pdf').subject, /^Invoice INV-ICSS-101 – Content Refresh – due February 14, 2027$/);
    assert.equal(repo.db.events.filter(e => e.eventType === 'INVOICE_CREATED').length, 1);
});

test('a racing duplicate for the same period is rejected and the schedule still advances', async () => {
    const { repo, billing, sid } = setup();
    await billing.runDaily();
    // Simulate a second worker that read the schedule before it advanced.
    repo.db.schedules.get(sid).next_run_date = '2027-01-14';
    const origFind = repo.findInvoiceForPeriod;
    repo.findInvoiceForPeriod = async () => null; // pre-check misses; DB unique index must catch it
    const report = await billing.runDaily();
    repo.findInvoiceForPeriod = origFind;
    assert.equal(report.created.length, 0);
    assert.equal(repo.db.invoices.size, 1);
    assert.equal(repo.db.schedules.get(sid).next_run_date, '2027-02-14');
});

test('missed months produce one invoice for the latest period and a warning', async () => {
    const { repo, billing, sid } = setup({ today: '2027-04-02' });
    const report = await billing.runDaily();
    assert.equal(report.created.length, 1);
    assert.equal(report.created[0].billingPeriod, 'March 2027');
    assert.ok(report.warnings.some(w => /2027-01-14, 2027-02-14 were NOT invoiced/.test(w)));
    assert.equal(repo.db.schedules.get(sid).next_run_date, '2027-04-14');
});

test('dry run writes nothing and sends nothing', async () => {
    const { repo, billing, sent, sid } = setup();
    const report = await billing.runDaily({ dryRun: true });
    assert.equal(report.previews.length, 1);
    assert.equal(report.previews[0].amount.replace(/\s/g, ' '), 'JMD 10,816.53');
    assert.equal(repo.db.invoices.size, 0);
    assert.equal(repo.db.logs.length, 0);
    assert.equal(sent.length, 0);
    assert.equal(repo.db.schedules.get(sid).next_run_date, '2027-01-14');
});

test('incomplete schedules (placeholder email, no wire instructions) are blocked, not sent', async () => {
    const { repo, billing, sent } = setup({ schedule: { billing_email: 'PLACEHOLDER-set-billing-email@example.invalid', payment_instructions: null } });
    const report = await billing.runDaily();
    assert.equal(report.created.length, 0);
    assert.equal(repo.db.invoices.size, 0);
    assert.ok(report.warnings.some(w => /Placeholder email/.test(w) && /Wire instructions are missing/.test(w)));
    assert.equal(sent.filter(s => s.to?.includes?.('PLACEHOLDER-set-billing-email@example.invalid')).length, 0);
});

test('email failure is logged, retried on the next run, and never duplicates the invoice', async () => {
    const { repo, billing, sent, clock } = setup({ failSends: 6 }); // fails the send and the same-run retry
    const first = await billing.runDaily();
    assert.equal(first.created.length, 1);
    assert.equal(first.created[0].email, 'failed');
    assert.equal(repo.db.logs.find(l => l.kind === 'invoice').status, 'failed');
    clock.today = '2027-01-15';
    const second = await billing.runDaily();
    assert.equal(second.retried.length, 1);
    assert.equal(repo.db.logs.find(l => l.kind === 'invoice').status, 'sent');
    assert.equal(repo.db.invoices.size, 1);
    assert.equal(sent.filter(s => s.kind === 'pdf').length, 1);
});

test('reminders flow, overdue marking, and they stop as soon as the invoice is paid', async () => {
    const { repo, billing, sent, clock } = setup();
    await billing.runDaily();
    const invoice = [...repo.db.invoices.values()][0];
    const reminderKinds = () => repo.db.logs.filter(l => l.invoice_id === invoice.id && l.kind !== 'invoice' && !l.kind.startsWith('receipt')).map(l => l.kind);

    clock.today = '2027-02-07';
    await billing.runDaily();
    await billing.runDaily(); // same day again: no repeat
    assert.deepEqual(reminderKinds(), ['upcoming_7d']);

    clock.today = '2027-02-17';
    const overdueRun = await billing.runDaily();
    assert.deepEqual(reminderKinds(), ['upcoming_7d', 'overdue_3d']);
    assert.equal(overdueRun.overdue.length, 1);
    assert.equal(repo.db.invoices.get(invoice.id).status, 'overdue');

    // Partial wire payment (net short by fees): reminders continue, shortfall shown.
    const partial = await billing.recordPayment(invoice.id, { amount_received: '10766.53', date_received: '2027-02-17', reference: 'WIRE-1' });
    assert.equal(partial.paidInFull, false);
    assert.equal(partial.shortfall, 50);
    assert.equal(repo.db.invoices.get(invoice.id).payment_status, 'PARTIAL');

    clock.today = '2027-02-21';
    await billing.runDaily();
    assert.deepEqual(reminderKinds(), ['upcoming_7d', 'overdue_3d', 'overdue_7d']);
    const firm = sent.find(s => /Second notice/.test(s.subject));
    assert.ok(firm.cc.includes('owner@icss-test.dev'), 'admin copied on the firmer notice');

    const paid = await billing.recordPayment(invoice.id, { amount_received: '50.00', date_received: '2027-02-21' });
    assert.equal(paid.paidInFull, true);
    assert.equal(repo.db.invoices.get(invoice.id).payment_status, 'PAID');
    assert.equal(repo.db.invoices.get(invoice.id).balance_due, 0);
    assert.ok(sent.some(s => /Payment received – thank you/.test(s.subject)));
    assert.equal(repo.db.events.filter(e => e.eventType === 'PAYMENT_APPLIED').length, 2);

    for (const day of ['2027-02-28', '2027-03-07', '2027-03-14']) {
        clock.today = day;
        await billing.runDaily();
    }
    assert.deepEqual(reminderKinds(), ['upcoming_7d', 'overdue_3d', 'overdue_7d']);
    assert.equal(repo.db.invoices.size, 3); // Feb + Mar invoices generated on schedule, own reminder tracks
    await assert.rejects(billing.recordPayment(invoice.id, { amount_received: '1', date_received: '2027-03-14' }), /already marked Paid/);
});

test('payment validation rejects overpayment and future dates', async () => {
    const { repo, billing } = setup();
    await billing.runDaily();
    const id = [...repo.db.invoices.keys()][0];
    await assert.rejects(billing.recordPayment(id, { amount_received: '99999', date_received: '2027-01-14' }), /exceeds the balance/);
    await assert.rejects(billing.recordPayment(id, { amount_received: '10', date_received: '2027-02-01' }), /not in the future/);
    await assert.rejects(billing.recordPayment(id, { amount_received: '-5', date_received: '2027-01-14' }), /amount received/);
});

test('cash schedules: no wire-fee wording and cash instructions are optional', async () => {
    const { repo, billing } = setup({ schedule: { payment_method: 'cash', payment_instructions: null } });
    const report = await billing.runDaily();
    assert.equal(report.created.length, 1);
    const invoice = [...repo.db.invoices.values()][0];
    assert.equal(invoice.payment_method, 'cash');
    assert.match(invoice.notes, /Payment method: cash/);
    assert.doesNotMatch(invoice.notes, /wire/i);
});

test('notes template placeholders', () => {
    const notes = renderNotes({
        invoice: { invoice_number: 'INV-ICSS-900', total_amount: 10816.53, currency: 'JMD', amount_usd: 67.99, fx_rate: 159.09, due_date: '2027-02-14', billing_period: 'January 2027' },
        schedule: { payment_method: 'wire', notes_template: '{invoice_number}|{amount_jmd}|{amount_usd}|{rate}|{due_date}|{month}|{unknown}' },
        client: { name: 'X' }, instructions: '', proofEmail: ''
    });
    assert.equal(notes.replace(/\s/g, ' '), 'INV-ICSS-900|JMD 10,816.53|USD 67.99|159.09|February 14, 2027|January 2027|{unknown}');
});

test('schedule input: entered rate computes the fixed JMD amount; bad input rejected', () => {
    const row = normalizeScheduleInput({
        label: 'Hosting – Acme', line_description: 'Hosting', service_code: 'host_pro', amount_mode: 'fixed_jmd',
        amount_usd: '67.99', manual_fx_rate: '159.09', start_date: '2027-01-01', issue_day: 31, payment_method: 'cash'
    }, null, '2026-12-15');
    assert.equal(row.fixed_amount_jmd, 10816.53);
    assert.equal(row.service_code, 'HOST_PRO');
    assert.equal(row.next_run_date, '2027-01-31');
    assert.equal(row.payment_method, 'cash');
    assert.throws(() => normalizeScheduleInput({ label: 'x', line_description: 'y', payment_method: 'cheque' }), /wire or cash/);
    assert.throws(() => normalizeScheduleInput({ label: 'x', line_description: 'y', issue_day: 32 }), /1–31/);
    assert.throws(() => normalizeScheduleInput({ label: 'x', line_description: 'y', billing_email: 'not-an-email' }), /invalid address/);
    assert.throws(() => normalizeScheduleInput({ label: 'x', line_description: 'y', amount_usd: '1.234' }), /up to 2 decimals/);
});

// ---------------------------------------------------------------- website plan auto-detection

const fsTest = require('node:fs');
const pathTest = require('node:path');
const { parseSubscriptionPlans, syncWebsitePlans, describeSync } = require('../src/services/recurringBilling/websitePlans');

test('subscriptions page parser finds every live plan and skips commented-out cards', () => {
    const html = fsTest.readFileSync(pathTest.join(__dirname, '..', 'main website file', 'subscriptions.html'), 'utf8');
    const plans = parseSubscriptionPlans(html);
    const byName = Object.fromEntries(plans.map(p => [p.name, p]));
    assert.ok(plans.length >= 9);
    assert.equal(byName['Content Refresh'].priceUsd, 67.99);
    assert.equal(byName['Content Refresh'].serviceCode, 'REFRESH');
    assert.equal(byName['Hosting Only'].billingCycle, 'monthly');
    assert.equal(byName['Expand Email Plan'].billingCycle, 'yearly');
    assert.equal(byName['Expand Email Plan'].features.length, 4);
    assert.equal(byName['Annual Pre-paid Plan'], undefined, 'commented-out plan ignored');
});

test('a plan newly added to the website is detected; prices are flagged, never overwritten', async () => {
    const card = (name, price, unit, id) => `<div class="plan-card x"><h3 class="t">${name}</h3><span class="p">$${price}</span>
        <span class="text-gray-500">/${unit}</span><ul><li>Feature A</li></ul><button data-plan-id="${id}" data-plan-name="${name}">Pay</button></div>`;
    const html = card('Content Refresh', '69.99', 'month', 'P-00F6350522773701SNECR4RI') + card('SEO Boost', '1,200', 'year', 'P-NEWPLAN1') +
        '<!--' + card('Old Plan', '5', 'month', 'P-OLD') + '-->';
    const stored = [
        { id: 'a', name: 'Content Refresh', price: '67.99', website_plan_id: null, service_code: null },
        { id: 'b', name: 'Legacy Thing', price: '10', website_plan_id: 'P-GONE', website_listed: true }
    ];
    const inserted = [], updated = [];
    const repo = {
        listServicePlans: async () => stored,
        insertServicePlan: async row => { inserted.push(row); return { id: 'new', ...row }; },
        updateServicePlan: async (id, patch) => updated.push({ id, patch })
    };
    const loaded = { plans: parseSubscriptionPlans(html), source: 'test', warning: null };
    const dry = await syncWebsitePlans({ repo, loaded, dryRun: true });
    assert.deepEqual([dry.added.length, inserted.length, updated.length], [1, 0, 0]);

    const result = await syncWebsitePlans({ repo, loaded });
    assert.equal(inserted.length, 1);
    assert.deepEqual([inserted[0].name, inserted[0].price, inserted[0].billing_cycle, inserted[0].service_code, inserted[0].source], ['SEO Boost', 1200, 'yearly', 'SEO_BOOST', 'website']);
    assert.deepEqual(result.priceChanges, [{ name: 'Content Refresh', storedUsd: 67.99, websiteUsd: 69.99 }]);
    const refreshUpdate = updated.find(u => u.id === 'a').patch;
    assert.equal(refreshUpdate.price, undefined, 'stored price untouched');
    assert.equal(refreshUpdate.website_price_usd, 69.99);
    assert.equal(refreshUpdate.service_code, 'REFRESH');
    assert.deepEqual(result.delisted, ['Legacy Thing']);
    assert.ok(describeSync(result).some(line => /NOT changed/.test(line)));
});

test('correcting an invoice sent for the wrong period: fixes dates, label, items, schedule and emails a correction', async () => {
    // Run now on Dec 15 billed January by mistake (schedule started on Jan 15).
    const { repo, billing, sent, sid, clock } = setup({ today: '2026-12-15', schedule: { issue_day: 15, start_date: '2027-01-15', next_run_date: '2027-01-15' } });
    const run = await billing.generateForSchedule(sid, { force: true });
    assert.equal(run.billingPeriod, 'January 2027');
    const invoice = [...repo.db.invoices.values()][0];
    assert.equal(invoice.due_date, '2027-02-15');
    assert.equal(repo.db.schedules.get(sid).next_run_date, '2027-02-15');
    sent.length = 0;

    const fixed = await billing.correctInvoice(invoice.id, {
        issue_date: '2026-12-15', due_date: '2027-01-15', billing_period: 'December 2026 – January 2027', next_run_date: '2027-01-15'
    });
    const row = repo.db.invoices.get(invoice.id);
    assert.equal(row.due_date, '2027-01-15');
    assert.equal(row.billing_period, 'December 2026 – January 2027');
    assert.equal(row.billing_period_start, '2026-12-01');
    assert.match(row.notes, /January 15, 2027/);
    assert.equal(repo.db.items.find(i => i.invoice_id === invoice.id).description, 'Content Refresh plan – December 2026 – January 2027');
    assert.equal(repo.db.schedules.get(sid).next_run_date, '2027-01-15');
    assert.equal(fixed.email.status, 'sent');
    assert.equal(sent.length, 1);
    assert.match(sent[0].subject, /^Corrected invoice .* due January 15, 2027$/);

    // January 15 now bills the next period instead of being skipped as a duplicate.
    clock.today = '2027-01-15';
    const next = await billing.runDaily();
    assert.equal(next.created.length, 1);
    assert.equal(repo.db.invoices.size, 2);

    await assert.rejects(billing.correctInvoice(invoice.id, { issue_date: '2027-01-15', due_date: '2027-02-15' }), /already covers that period/);
    await assert.rejects(billing.correctInvoice(invoice.id, { issue_date: '2026-12-15', due_date: '2026-12-01' }), /due date/);
});
