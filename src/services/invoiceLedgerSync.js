/**
 * Invoice ↔ ledger sync.
 *
 * The invoice table says what was billed and what was collected. This service
 * compares that with what the ledger actually holds for each invoice and posts
 * only the difference, as ordinary adjusting journals (nothing is deleted or
 * edited). It is safe to run any number of times: once an invoice is in sync
 * there is nothing left to post, and each adjustment carries a deterministic
 * idempotency key so two concurrent runs cannot post the same fix twice.
 *
 * Model (accrual basis, revenue recognised when the invoice is issued):
 *   billed    = net credits to revenue (4xxx) and output GCT (2200)  → expected: invoice total (JMD)
 *   collected = net debits to cash/bank (10xx)                       → expected: amount paid (JMD)
 *   deposits  = net credits to customer deposits (2010)              → expected: 0 (applied to the invoice)
 *   AR (1100) = billed − collected + deposits                        → expected: balance due (JMD)
 */

const JAMAICA_TZ = 'America/Jamaica';
const CODES = { CASH: '1000', BANK: '1010', AR: '1100', DEPOSITS: '2010', REVENUE: '4000' };
const TOLERANCE = 0.005;

const round2 = value => Math.round((Number(value) || 0) * 100) / 100;
const cents = value => Math.round((Number(value) || 0) * 100);

/** A ledger date (YYYY-MM-DD). Plain dates pass through; timestamps are read in Jamaica time. */
function toLedgerDate(value, fallback = null) {
    if (value === null || value === undefined || value === '') return fallback;
    const text = String(value).trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(text)) return text;
    const parsed = new Date(text);
    if (!Number.isFinite(parsed.getTime())) return fallback;
    return new Intl.DateTimeFormat('en-CA', { timeZone: JAMAICA_TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(parsed);
}

function isCashCode(code) { return /^10\d\d$/.test(String(code)); }
function isRevenueCode(code) { return /^4\d{3}$/.test(String(code)) || String(code) === '2200'; }

/** Sum journal lines ({ code, debit, credit, date? }) into the four invoice balances. */
function summarizeLines(lines) {
    const state = { billed: 0, collected: 0, deposits: 0, ar: 0, cashByAccount: {}, lastDepositDate: null };
    for (const line of lines || []) {
        const code = String(line.code);
        const dr = Number(line.debit || 0), cr = Number(line.credit || 0);
        if (isRevenueCode(code)) state.billed += cr - dr;
        if (isCashCode(code)) {
            state.collected += dr - cr;
            state.cashByAccount[code] = (state.cashByAccount[code] || 0) + dr - cr;
        }
        if (code === CODES.DEPOSITS) {
            state.deposits += cr - dr;
            if (cr > 0 && line.date && (!state.lastDepositDate || line.date > state.lastDepositDate)) state.lastDepositDate = line.date;
        }
        if (code === CODES.AR) state.ar += dr - cr;
    }
    state.billed = round2(state.billed);
    state.collected = round2(state.collected);
    state.deposits = round2(state.deposits);
    state.ar = round2(state.ar);
    Object.keys(state.cashByAccount).forEach(code => { state.cashByAccount[code] = round2(state.cashByAccount[code]); });
    return state;
}

/** USD→JMD rate for one invoice: its own locked rate, else the rate its revenue was booked at, else the settings rate. */
function resolveRate(invoice, ledger, settingsRate) {
    const currency = String(invoice?.currency || 'JMD').toUpperCase() === 'USD' ? 'USD' : 'JMD';
    if (currency === 'JMD') return { currency, rate: 1, source: 'jmd' };
    const own = Number(invoice.fx_rate);
    if (Number.isFinite(own) && own > 0) return { currency, rate: own, source: 'invoice' };
    const total = Number(invoice.total_amount || 0);
    if (ledger && ledger.billed > 0 && total > 0) {
        const implied = Math.round((ledger.billed / total) * 10000) / 10000;
        if (implied > 0) return { currency, rate: implied, source: 'ledger' };
    }
    return { currency, rate: Number(settingsRate) > 0 ? Number(settingsRate) : 158, source: 'settings' };
}

/** What the ledger should hold for an invoice, in JMD. A missing (deleted) invoice should hold nothing. */
function expectedFor(invoice, rate) {
    if (!invoice) return { billed: 0, collected: 0, deposits: 0, ar: 0, notes: [] };
    const notes = [];
    const total = round2(invoice.total_amount);
    const status = String(invoice.payment_status || '').toUpperCase();
    let paid = Math.min(Math.max(Number(invoice.amount_paid || 0), 0), total);
    if (status === 'PAID' && cents(paid) !== cents(total)) {
        notes.push(`Marked PAID but "amount paid" shows ${round2(invoice.amount_paid)}; treated as paid in full (${total}).`);
        paid = total;
    }
    const billed = round2(total * rate);
    const collected = round2(paid * rate);
    return { billed, collected, deposits: 0, ar: round2(billed - collected), paidSource: round2(paid), notes };
}

function cashAccountFor(method) {
    return String(method || '').toLowerCase().includes('cash') ? CODES.CASH : CODES.BANK;
}

function latestDate(...dates) {
    return dates.filter(Boolean).sort().pop() || null;
}

/**
 * Plan the adjusting journals for one invoice.
 * @param {object} args
 * @param {object|null} args.invoice   invoice row (null when it was deleted)
 * @param {object} [args.snapshot]     last known invoice data when it was deleted (for labels)
 * @param {Array}  args.lines          its journal lines: { code, debit, credit, date }
 * @param {Array}  [args.payments]     its payments rows: { amount, method, payment_date }
 * @param {number} args.settingsRate   accounting_settings USD→JMD rate
 * @param {string} args.today          YYYY-MM-DD (Jamaica)
 * @param {object} [args.hints]        { paymentDate, paymentMethod } from the event that triggered the sync
 * @param {Set}    [args.closedPeriods] 'YYYY-MM' periods that are locked
 */
function planInvoiceSync({ invoice, snapshot, lines, payments = [], settingsRate, today, hints = {}, closedPeriods = new Set() }) {
    const ref = invoice || snapshot || {};
    const label = ref.invoice_number || 'invoice';
    const current = summarizeLines(lines);
    const { currency, rate, source: rateSource } = resolveRate(invoice, current, settingsRate);
    const expected = expectedFor(invoice, rate);
    const actions = [];
    const notes = [...expected.notes];

    const openDate = date => {
        const day = date && date <= today ? date : today;
        if (closedPeriods.has(day.slice(0, 7))) {
            notes.push(`Period ${day.slice(0, 7)} is closed; the ${label} adjustment is dated ${today} instead.`);
            return today;
        }
        return day;
    };
    const issueDate = toLedgerDate(ref.issue_date || ref.created_at, today);
    const latestPayment = [...payments].sort((a, b) => String(b.payment_date || '').localeCompare(String(a.payment_date || '')))[0];
    const paymentDate = toLedgerDate(hints.paymentDate)
        || toLedgerDate(latestPayment?.payment_date)
        || toLedgerDate(ref.paid_at)
        || toLedgerDate(ref.payment_date)
        || toLedgerDate(ref.updated_at, today);
    const method = hints.paymentMethod || latestPayment?.method || ref.payment_method;
    const memoRate = currency === 'USD' ? ` (USD @ ${rate})` : '';

    // 1. Revenue: book the invoice (or the change in its total).
    const billedDelta = round2(expected.billed - current.billed);
    if (Math.abs(billedDelta) > TOLERANCE) {
        const up = billedDelta > 0;
        actions.push({
            kind: up ? 'revenue' : 'revenue_reduction',
            amount: Math.abs(billedDelta),
            date: openDate(invoice ? issueDate : today),
            description: invoice
                ? `Ledger sync — ${label}: ${up ? 'book invoiced revenue' : 'reduce revenue to invoice total'}${memoRate}`
                : `Ledger sync — ${label}: invoice deleted, remove its revenue`,
            lines: [
                { accountCode: up ? CODES.AR : CODES.REVENUE, debitAmount: Math.abs(billedDelta), creditAmount: 0, memo: `${label} — A/R${memoRate}` },
                { accountCode: up ? CODES.REVENUE : CODES.AR, debitAmount: 0, creditAmount: Math.abs(billedDelta), memo: `${label} — revenue${memoRate}` }
            ]
        });
    }

    // 2. Deposits parked in 2010: apply them to the invoice (Dr Customer Deposits / Cr A/R).
    if (Math.abs(current.deposits) > TOLERANCE) {
        const amount = Math.abs(current.deposits);
        const toInvoice = current.deposits > 0;
        actions.push({
            kind: 'deposit_applied',
            amount,
            date: openDate(latestDate(issueDate, current.lastDepositDate) || today),
            description: `Ledger sync — ${label}: apply customer deposit to the invoice`,
            lines: [
                { accountCode: toInvoice ? CODES.DEPOSITS : CODES.AR, debitAmount: amount, creditAmount: 0, memo: `${label} — deposit applied` },
                { accountCode: toInvoice ? CODES.AR : CODES.DEPOSITS, debitAmount: 0, creditAmount: amount, memo: `${label} — deposit applied` }
            ]
        });
    }

    // 3. Cash: record the payment (or take back cash that the invoice no longer shows).
    const collectedDelta = round2(expected.collected - current.collected);
    if (Math.abs(collectedDelta) > TOLERANCE) {
        const amount = Math.abs(collectedDelta);
        if (collectedDelta > 0) {
            const account = cashAccountFor(method);
            actions.push({
                kind: 'payment',
                amount,
                date: openDate(paymentDate),
                description: `Ledger sync — ${label}: record payment received${memoRate}`,
                lines: [
                    { accountCode: account, debitAmount: amount, creditAmount: 0, memo: `${label} — payment received${memoRate}` },
                    { accountCode: CODES.AR, debitAmount: 0, creditAmount: amount, memo: `${label} — A/R cleared` }
                ]
            });
        } else {
            const holding = Object.entries(current.cashByAccount).sort((a, b) => b[1] - a[1])[0];
            const account = holding && holding[1] > 0 ? holding[0] : CODES.BANK;
            actions.push({
                kind: 'payment_reversal',
                amount,
                date: openDate(invoice ? (toLedgerDate(ref.updated_at, today)) : today),
                description: invoice
                    ? `Ledger sync — ${label}: reverse payment no longer shown on the invoice`
                    : `Ledger sync — ${label}: invoice deleted, reverse its payment`,
                lines: [
                    { accountCode: CODES.AR, debitAmount: amount, creditAmount: 0, memo: `${label} — payment reversed` },
                    { accountCode: account, debitAmount: 0, creditAmount: amount, memo: `${label} — payment reversed` }
                ]
            });
        }
    }

    return {
        invoiceId: ref.id || null,
        invoiceNumber: label,
        clientName: ref.clients?.name || ref.client_name || null,
        currency,
        rate,
        rateSource,
        paymentStatus: invoice ? (invoice.payment_status || 'UNPAID') : 'DELETED',
        total: invoice ? round2(invoice.total_amount) : 0,
        amountPaid: invoice ? expected.paidSource : 0,
        expected: { billed: expected.billed, collected: expected.collected, ar: expected.ar },
        current: { billed: current.billed, collected: current.collected, deposits: current.deposits, ar: current.ar },
        inSync: actions.length === 0,
        actions,
        notes
    };
}

/** Deterministic key: same invoice, same starting balances, same fix → same key. */
function actionKey(plan, action) {
    const c = plan.current;
    return `ledger-sync:${plan.invoiceId}:${action.kind}:${cents(action.amount)}:${cents(c.billed)}:${cents(c.collected)}:${cents(c.deposits)}`;
}

// ============================================================================
// Data access (Supabase)
// ============================================================================

async function readAll(query, pageSize = 500) {
    const rows = [];
    for (let offset = 0; ; offset += pageSize) {
        const { data, error } = await query().range(offset, offset + pageSize - 1);
        if (error) throw new Error(error.message);
        rows.push(...(data || []));
        if (!data || data.length < pageSize) return rows;
    }
}

function chunk(list, size) {
    const out = [];
    for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
    return out;
}

function createInvoiceLedgerSync({ supabase, postJournalEntry, getAccountingSettings, now = () => new Date() }) {
    async function loadContext(companyId, invoiceIds = null) {
        const invoiceQuery = () => {
            let q = supabase.from('invoices').select('*, clients(name)').eq('company_id', companyId).order('created_at');
            if (invoiceIds) q = q.in('id', invoiceIds);
            return q;
        };
        const invoices = await readAll(invoiceQuery);
        const allIds = invoiceIds || invoices.map(invoice => invoice.id);

        const payments = [];
        for (const ids of chunk(allIds, 100)) {
            if (!ids.length) continue;
            payments.push(...await readAll(() => supabase.from('payments').select('id, invoice_id, amount, method, payment_date').in('invoice_id', ids).order('id')));
        }
        const paymentToInvoice = new Map(payments.map(payment => [payment.id, payment.invoice_id]));

        const journalQuery = sourceIds => () => {
            let q = supabase.from('journals')
                .select('id, source_id, source_type, journal_date, narration, status, idempotency_key')
                .eq('company_id', companyId)
                .in('status', ['posted', 'reversed'])
                .in('source_type', ['INVOICE', 'PAYMENT'])
                .order('id');
            if (sourceIds) q = q.in('source_id', sourceIds);
            return q;
        };
        let journals = [];
        if (invoiceIds) {
            const sourceIds = [...invoiceIds, ...payments.map(payment => payment.id)];
            for (const ids of chunk(sourceIds, 100)) journals.push(...await readAll(journalQuery(ids)));
        } else {
            journals = await readAll(journalQuery(null));
        }

        const lines = [];
        for (const ids of chunk(journals.map(journal => journal.id), 100)) {
            if (!ids.length) continue;
            lines.push(...await readAll(() => supabase.from('journal_lines')
                .select('journal_id, debit, credit, chart_of_accounts!account_id(code)')
                .in('journal_id', ids).order('id')));
        }
        const journalById = new Map(journals.map(journal => [journal.id, journal]));
        const linesByJournal = new Map();
        lines.forEach(line => {
            const journal = journalById.get(line.journal_id);
            const list = linesByJournal.get(line.journal_id) || [];
            list.push({ code: line.chart_of_accounts?.code, debit: line.debit, credit: line.credit, date: journal?.journal_date });
            linesByJournal.set(line.journal_id, list);
        });

        const invoiceIdSet = new Set(invoices.map(invoice => invoice.id));
        const linesByInvoice = new Map();
        const orphanJournals = [];
        for (const journal of journals) {
            const invoiceId = invoiceIdSet.has(journal.source_id) ? journal.source_id : paymentToInvoice.get(journal.source_id);
            const journalLines = linesByJournal.get(journal.id) || [];
            if (invoiceId) {
                const list = linesByInvoice.get(invoiceId) || [];
                list.push(...journalLines);
                linesByInvoice.set(invoiceId, list);
            } else {
                orphanJournals.push({ ...journal, lines: journalLines });
            }
        }

        const { data: closed } = await supabase.from('closed_periods').select('period').eq('company_id', companyId);
        const settings = await getAccountingSettings(companyId);
        return {
            invoices, payments, orphanJournals, linesByInvoice,
            closedPeriods: new Set((closed || []).map(row => row.period)),
            settingsRate: Number(settings?.fx_rate_usd_to_jmd || 158)
        };
    }

    function plansFrom(context, hints = {}) {
        const today = toLedgerDate(now().toISOString());
        return context.invoices.map(invoice => planInvoiceSync({
            invoice,
            lines: context.linesByInvoice.get(invoice.id) || [],
            payments: context.payments.filter(payment => payment.invoice_id === invoice.id),
            settingsRate: context.settingsRate,
            today,
            hints: hints[invoice.id] || {},
            closedPeriods: context.closedPeriods
        }));
    }

    /** Group orphan journals (no matching invoice) by their source, keeping only those that still move AR or revenue. */
    function orphanGroups(context) {
        const groups = new Map();
        for (const journal of context.orphanJournals) {
            const key = journal.source_id === '00000000-0000-0000-0000-000000000000' ? `manual:${journal.id}` : journal.source_id;
            const group = groups.get(key) || { sourceId: journal.source_id, narrations: [], lines: [] };
            group.narrations.push(journal.narration);
            group.lines.push(...journal.lines);
            groups.set(key, group);
        }
        return [...groups.values()].map(group => ({
            sourceId: group.sourceId,
            narration: group.narrations[0],
            journalCount: group.narrations.length,
            ...summarizeLines(group.lines)
        })).filter(group => Math.abs(group.ar) > TOLERANCE || Math.abs(group.billed) > TOLERANCE)
            .map(({ cashByAccount, lastDepositDate, ...rest }) => rest);
    }

    async function failedEvents(companyId) {
        const { data, error } = await supabase.from('outbox_events')
            .select('id, event_type, aggregate_type, aggregate_id, attempt_count, occurred_at, last_attempt_at, payload_jsonb')
            .eq('company_id', companyId).eq('publish_status', 'failed').order('occurred_at');
        if (error) throw new Error(error.message);
        return (data || []).map(event => ({
            id: event.id, eventType: event.event_type, aggregateType: event.aggregate_type, aggregateId: event.aggregate_id,
            attempts: event.attempt_count, occurredAt: event.occurred_at, lastAttemptAt: event.last_attempt_at,
            reference: event.payload_jsonb?.invoice_number || event.payload_jsonb?.description || null
        }));
    }

    async function ledgerArBalance(companyId) {
        const rows = await readAll(() => supabase.from('journal_lines')
            .select('debit, credit, chart_of_accounts!account_id!inner(code), journals!inner(company_id, status)')
            .eq('journals.company_id', companyId)
            .in('journals.status', ['posted', 'reversed'])
            .eq('chart_of_accounts.code', CODES.AR)
            .order('id'));
        return round2(rows.reduce((sum, row) => sum + Number(row.debit || 0) - Number(row.credit || 0), 0));
    }

    /** Full read-only reconciliation of every invoice against the ledger. */
    async function audit(companyId) {
        const context = await loadContext(companyId);
        const plans = plansFrom(context);
        const outOfSync = plans.filter(plan => !plan.inSync);
        const orphans = orphanGroups(context);
        const [failed, ledgerAr] = await Promise.all([failedEvents(companyId), ledgerArBalance(companyId)]);
        const invoiceAr = round2(plans.reduce((sum, plan) => sum + plan.expected.ar, 0));
        const otherAr = round2(ledgerAr - plans.reduce((sum, plan) => sum + plan.current.ar, 0));
        return {
            companyId,
            checkedAt: now().toISOString(),
            settingsRate: context.settingsRate,
            invoiceCount: plans.length,
            inSyncCount: plans.length - outOfSync.length,
            outOfSyncCount: outOfSync.length,
            adjustmentCount: outOfSync.reduce((sum, plan) => sum + plan.actions.length, 0),
            totals: {
                arPerInvoices: invoiceAr,
                arPerLedger: ledgerAr,
                arNotTiedToInvoices: otherAr,
                arPerLedgerAfterSync: round2(invoiceAr + otherAr)
            },
            outOfSync,
            notes: plans.filter(plan => plan.inSync && plan.notes.length).map(plan => ({ invoiceNumber: plan.invoiceNumber, notes: plan.notes })),
            orphans,
            failedEvents: failed
        };
    }

    async function applyPlan(companyId, plan) {
        const posted = [];
        const skipped = [];
        for (const action of plan.actions) {
            const key = actionKey(plan, action);
            try {
                const journal = await postJournalEntry({
                    companyId,
                    entryDate: action.date,
                    description: action.description,
                    sourceType: 'INVOICE',
                    sourceId: plan.invoiceId,
                    sourceEventVersion: 1,
                    accountingEventId: key,
                    reference: plan.invoiceNumber,
                    lines: action.lines.map(line => ({ ...line, currency: 'JMD', fxRate: 1 }))
                });
                posted.push({ kind: action.kind, amount: action.amount, date: action.date, journalId: journal.id });
            } catch (error) {
                if (/duplicate key|already exists|23505/i.test(error.message)) {
                    skipped.push({ kind: action.kind, reason: 'already posted by another run' });
                    continue;
                }
                throw error;
            }
        }
        return { posted, skipped };
    }

    async function resolveFailedEvents(companyId, invoiceIds) {
        if (!invoiceIds.length) return 0;
        const { data, error } = await supabase.from('outbox_events')
            .update({ publish_status: 'resolved' })
            .eq('company_id', companyId)
            .eq('publish_status', 'failed')
            .eq('aggregate_type', 'invoice')
            .in('aggregate_id', invoiceIds)
            .select('id');
        if (error) throw new Error(error.message);
        return (data || []).length;
    }

    /**
     * Bring invoices and the ledger into agreement.
     * @param {string} companyId
     * @param {object} [options]
     * @param {string[]} [options.invoiceIds]   limit to these invoices (default: all)
     * @param {boolean}  [options.dryRun]       plan only, post nothing
     * @param {object}   [options.hints]        per-invoice { paymentDate, paymentMethod }
     * @param {object}   [options.deletedSnapshots] per-invoice last-known data for deleted invoices
     */
    async function sync(companyId, { invoiceIds = null, dryRun = false, hints = {}, deletedSnapshots = {} } = {}) {
        const context = await loadContext(companyId, invoiceIds);
        const plans = plansFrom(context, hints);

        // Invoices asked for by id that no longer exist (deleted): their ledger should net to zero.
        if (invoiceIds) {
            const found = new Set(context.invoices.map(invoice => invoice.id));
            const today = toLedgerDate(now().toISOString());
            for (const id of invoiceIds.filter(id => !found.has(id))) {
                const lines = context.orphanJournals.filter(journal => journal.source_id === id).flatMap(journal => journal.lines);
                plans.push(planInvoiceSync({
                    invoice: null, snapshot: { ...(deletedSnapshots[id] || {}), id }, lines,
                    settingsRate: context.settingsRate, today, closedPeriods: context.closedPeriods
                }));
            }
        }

        const pending = plans.filter(plan => !plan.inSync);
        const result = { dryRun, checked: plans.length, needed: pending.length, invoices: pending, posted: [], skipped: [], errors: [], resolvedEvents: 0 };
        if (dryRun) return result;

        const fixed = [];
        for (const plan of pending) {
            try {
                const outcome = await applyPlan(companyId, plan);
                outcome.posted.forEach(item => result.posted.push({ invoiceNumber: plan.invoiceNumber, ...item }));
                outcome.skipped.forEach(item => result.skipped.push({ invoiceNumber: plan.invoiceNumber, ...item }));
                fixed.push(plan.invoiceId);
            } catch (error) {
                result.errors.push({ invoiceNumber: plan.invoiceNumber, error: error.message });
            }
        }
        // Invoices already in sync, or just synced, no longer need their failed events retried.
        const settled = plans.filter(plan => plan.inSync).map(plan => plan.invoiceId).concat(fixed).filter(Boolean);
        result.resolvedEvents = await resolveFailedEvents(companyId, settled);
        return result;
    }

    return { audit, sync, loadContext };
}

let defaultInstance = null;
function defaultLedgerSync() {
    if (!defaultInstance) {
        const supabase = require('../db');
        const { postJournalEntry, getAccountingSettings } = require('./accountingCoreService');
        defaultInstance = createInvoiceLedgerSync({ supabase, postJournalEntry, getAccountingSettings });
    }
    return defaultInstance;
}

module.exports = {
    CODES,
    toLedgerDate,
    summarizeLines,
    resolveRate,
    expectedFor,
    planInvoiceSync,
    actionKey,
    createInvoiceLedgerSync,
    defaultLedgerSync
};
