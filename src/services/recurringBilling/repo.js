// Supabase data access for recurring billing. The service depends only on this
// interface, so tests can swap in an in-memory implementation.

const { getNextInvoiceNumber } = require('../invoiceNumberService');
const { queueOutboxEvent } = require('../outboxEventService');

const MAX_EMAIL_ATTEMPTS = 5;
const STALE_CLAIM_MS = 15 * 60 * 1000;
const SCHEDULE_SELECT = '*, clients(id, name, email, billing_email, address), service_plans(id, name, price, billing_cycle)';

function isUniqueViolation(error, needle) {
    return error && error.code === '23505' && (!needle || String(error.message || '').includes(needle) || String(error.details || '').includes(needle));
}

function createSupabaseRepo(supabase) {
    const throwIf = (error, what) => { if (error) throw new Error(`${what}: ${error.message}`); };

    return {
        async listSchedules() {
            const { data, error } = await supabase.from('recurring_invoice_schedules').select(SCHEDULE_SELECT).order('created_at');
            throwIf(error, 'Could not load recurring schedules');
            return data || [];
        },

        async getSchedule(id) {
            const { data, error } = await supabase.from('recurring_invoice_schedules').select(SCHEDULE_SELECT).eq('id', id).maybeSingle();
            throwIf(error, 'Could not load schedule');
            return data;
        },

        async listDueSchedules(todayIso) {
            const { data, error } = await supabase.from('recurring_invoice_schedules').select(SCHEDULE_SELECT)
                .eq('status', 'active').lte('next_run_date', todayIso).order('next_run_date');
            throwIf(error, 'Could not load due schedules');
            return data || [];
        },

        async insertSchedule(row) {
            const { data, error } = await supabase.from('recurring_invoice_schedules').insert(row).select(SCHEDULE_SELECT).single();
            throwIf(error, 'Could not create schedule');
            return data;
        },

        /** Update a schedule. With expectNextRun, only if next_run_date is unchanged (prevents double-advance). */
        async updateSchedule(id, patch, { expectNextRun } = {}) {
            let query = supabase.from('recurring_invoice_schedules').update(patch).eq('id', id);
            if (expectNextRun) query = query.eq('next_run_date', expectNextRun);
            const { data, error } = await query.select(SCHEDULE_SELECT).maybeSingle();
            throwIf(error, 'Could not update schedule');
            return data;
        },

        async listServicePlans() {
            const { data, error } = await supabase.from('service_plans').select('*').order('name');
            throwIf(error, 'Could not load service plans');
            return data || [];
        },

        async insertServicePlan(row) {
            const { data, error } = await supabase.from('service_plans').insert(row).select().single();
            throwIf(error, 'Could not add service plan');
            return data;
        },

        async updateServicePlan(id, patch) {
            const { error } = await supabase.from('service_plans').update(patch).eq('id', id);
            throwIf(error, 'Could not update service plan');
        },

        async getDefaultCompanyId() {
            const { data } = await supabase.from('companies').select('id').order('name').limit(1).maybeSingle();
            return data?.id || null;
        },

        async findInvoiceForPeriod(scheduleId, periodStart) {
            const { data, error } = await supabase.from('invoices').select('*')
                .eq('recurring_schedule_id', scheduleId).eq('billing_period_start', periodStart).maybeSingle();
            throwIf(error, 'Could not check for an existing invoice');
            return data;
        },

        /**
         * Insert the invoice + items. Retries a colliding invoice number; reports a
         * duplicate billing period (unique index) as { duplicate: true }.
         */
        async createInvoice(buildRow, items) {
            for (let attempt = 1; attempt <= 4; attempt++) {
                const invoiceNumber = await getNextInvoiceNumber(supabase);
                const row = buildRow(invoiceNumber);
                const { data: invoice, error } = await supabase.from('invoices').insert(row).select().single();
                if (isUniqueViolation(error, 'invoices_recurring_period_unique')) return { duplicate: true };
                if (isUniqueViolation(error, 'invoice_number')) continue;
                throwIf(error, 'Could not create invoice');
                const { error: itemsError } = await supabase.from('invoice_items')
                    .insert(items.map(item => ({ ...item, invoice_id: invoice.id })));
                if (itemsError) {
                    await supabase.from('invoices').delete().eq('id', invoice.id);
                    throw new Error(`Could not create invoice items: ${itemsError.message}`);
                }
                return { invoice };
            }
            throw new Error('Could not allocate a unique invoice number after several attempts');
        },

        async updateInvoice(id, patch) {
            const { data, error } = await supabase.from('invoices').update(patch).eq('id', id).select().single();
            throwIf(error, 'Could not update invoice');
            return data;
        },

        /** Swap one billing-period label for another in an invoice's line items. */
        async relabelInvoiceItems(invoiceId, fromLabel, toLabel) {
            const { data: items, error } = await supabase.from('invoice_items').select('id, description').eq('invoice_id', invoiceId);
            throwIf(error, 'Could not load invoice items');
            for (const item of items || []) {
                if (!fromLabel || !String(item.description || '').includes(fromLabel)) continue;
                const { error: updateError } = await supabase.from('invoice_items')
                    .update({ description: item.description.split(fromLabel).join(toLabel) }).eq('id', item.id);
                throwIf(updateError, 'Could not update invoice item');
            }
        },

        async getInvoice(id) {
            const { data, error } = await supabase.from('invoices')
                .select('*, clients(*), invoice_items(*)').eq('id', id).maybeSingle();
            throwIf(error, 'Could not load invoice');
            return data;
        },

        async listOpenRecurringInvoices() {
            const { data, error } = await supabase.from('invoices')
                .select('*, clients(*)')
                .not('recurring_schedule_id', 'is', null)
                .in('payment_status', ['UNPAID', 'PARTIAL'])
                .order('due_date');
            throwIf(error, 'Could not load open recurring invoices');
            return data || [];
        },

        async listRecurringInvoices({ scheduleId, limit = 50 } = {}) {
            let query = supabase.from('invoices')
                .select('id, invoice_number, billing_period, billing_period_start, total_amount, currency, balance_due, amount_paid, payment_status, status, due_date, issue_date, reminders_paused, recurring_schedule_id, clients(name)')
                .not('recurring_schedule_id', 'is', null)
                .order('issue_date', { ascending: false }).limit(limit);
            if (scheduleId) query = query.eq('recurring_schedule_id', scheduleId);
            const { data, error } = await query;
            throwIf(error, 'Could not load recurring invoices');
            return data || [];
        },

        async markOverdue(todayIso) {
            const { data, error } = await supabase.from('invoices')
                .update({ status: 'overdue' })
                .not('recurring_schedule_id', 'is', null)
                .in('payment_status', ['UNPAID', 'PARTIAL'])
                .lt('due_date', todayIso)
                .neq('status', 'overdue')
                .select('id, invoice_number, due_date');
            throwIf(error, 'Could not mark overdue invoices');
            return data || [];
        },

        async previewOverdue(todayIso) {
            const { data, error } = await supabase.from('invoices').select('id, invoice_number, due_date')
                .not('recurring_schedule_id', 'is', null).in('payment_status', ['UNPAID', 'PARTIAL'])
                .lt('due_date', todayIso).neq('status', 'overdue');
            throwIf(error, 'Could not preview overdue invoices');
            return data || [];
        },

        async getEmailLog(invoiceId) {
            const { data, error } = await supabase.from('recurring_invoice_email_log').select('*')
                .eq('invoice_id', invoiceId).order('created_at');
            throwIf(error, 'Could not load email log');
            return data || [];
        },

        async listEmailLogs(invoiceIds) {
            if (!invoiceIds.length) return [];
            const { data, error } = await supabase.from('recurring_invoice_email_log').select('*')
                .in('invoice_id', invoiceIds).order('created_at');
            throwIf(error, 'Could not load email logs');
            return data || [];
        },

        async listUndeliveredInvoices() {
            const { data: invoices, error } = await supabase.from('invoices').select('id')
                .not('recurring_schedule_id', 'is', null).in('payment_status', ['UNPAID', 'PARTIAL'])
                .order('issue_date', { ascending: false }).limit(50);
            throwIf(error, 'Could not load recurring invoices');
            const ids = (invoices || []).map(i => i.id);
            const logs = await this.listEmailLogs(ids);
            const sent = new Set(logs.filter(l => l.kind === 'invoice' && l.status === 'sent').map(l => l.invoice_id));
            const exhausted = new Set(logs.filter(l => l.kind === 'invoice' && l.attempts >= MAX_EMAIL_ATTEMPTS).map(l => l.invoice_id));
            return ids.filter(id => !sent.has(id) && !exhausted.has(id));
        },

        /**
         * Claim the right to send one email kind for an invoice. Only one claim can
         * win (UNIQUE invoice_id+kind); failed sends can be re-claimed until
         * MAX_EMAIL_ATTEMPTS, and abandoned claims after 15 minutes.
         */
        async claimEmail({ invoice_id, schedule_id, kind, recipients, cc = [], subject }) {
            const now = new Date().toISOString();
            const { data: inserted, error } = await supabase.from('recurring_invoice_email_log')
                .insert({ invoice_id, schedule_id, kind, recipients, cc, subject, status: 'sending', attempts: 1, claimed_at: now })
                .select().single();
            if (!error) return { claimed: true, log: inserted };
            if (!isUniqueViolation(error)) throw new Error(`Could not record email send: ${error.message}`);

            const { data: existing } = await supabase.from('recurring_invoice_email_log').select('*')
                .eq('invoice_id', invoice_id).eq('kind', kind).maybeSingle();
            if (!existing || existing.status === 'sent') return { claimed: false, log: existing };
            const stale = existing.status === 'sending' && Date.now() - new Date(existing.claimed_at).getTime() > STALE_CLAIM_MS;
            if ((existing.status !== 'failed' && !stale) || existing.attempts >= MAX_EMAIL_ATTEMPTS) return { claimed: false, log: existing };
            const { data: reclaimed } = await supabase.from('recurring_invoice_email_log')
                .update({ status: 'sending', attempts: existing.attempts + 1, claimed_at: now, recipients, cc, subject })
                .eq('id', existing.id).eq('attempts', existing.attempts).eq('status', existing.status)
                .select().maybeSingle();
            return reclaimed ? { claimed: true, log: reclaimed } : { claimed: false, log: existing };
        },

        async finishEmail(id, { ok, error }) {
            const { error: updateError } = await supabase.from('recurring_invoice_email_log').update({
                status: ok ? 'sent' : 'failed',
                sent_at: ok ? new Date().toISOString() : null,
                last_error: ok ? null : String(error || 'Unknown error').slice(0, 500)
            }).eq('id', id);
            throwIf(updateError, 'Could not update email log');
        },

        async insertPayment(row) {
            const { data, error } = await supabase.from('payments').insert(row).select().single();
            throwIf(error, 'Could not record payment');
            return data;
        },

        async listPayments(invoiceId) {
            const { data, error } = await supabase.from('payments').select('*').eq('invoice_id', invoiceId).order('payment_date');
            throwIf(error, 'Could not load payments');
            return data || [];
        },

        async saveExchangeRate(row) {
            const { error } = await supabase.from('exchange_rate_log').insert(row);
            throwIf(error, 'Could not save exchange rate');
        },

        async getLastExchangeRate(base, quote) {
            const { data } = await supabase.from('exchange_rate_log').select('*')
                .eq('base', base).eq('quote', quote).order('fetched_at', { ascending: false }).limit(1).maybeSingle();
            return data || null;
        },

        async queueInvoiceEvent({ invoice, eventType, payload }) {
            if (!invoice.company_id) return null;
            return queueOutboxEvent({
                companyId: invoice.company_id,
                aggregateType: 'invoice',
                aggregateId: invoice.id,
                eventType,
                payload
            });
        }
    };
}

module.exports = { createSupabaseRepo, MAX_EMAIL_ATTEMPTS, isUniqueViolation };
