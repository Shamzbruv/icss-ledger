// Recurring invoices admin API (mounted at /api/recurring-invoices, behind checkAuth)
// plus the scheduler endpoint (/api/jobs/recurring-billing, protected by CRON_SECRET).

const express = require('express');
const dates = require('../services/recurringBilling/dates');
const { multiplyRoundHalfUp, isPositiveDecimal } = require('../services/recurringBilling/fx');
const { normalizeConfig } = require('../services/recurringBilling/reminders');
const { splitEmails, isEmail } = require('../services/recurringBilling/service');
const { describeSync } = require('../services/recurringBilling/websitePlans');

const SERVICE_CODES = new Set(['WEB', 'APP', 'GD', 'HOST_PRO', 'HOST_DOM', 'MAINT', 'MONITOR', 'AUTO_BIZ', 'AUTO_IND', 'REFRESH', 'CON', 'CUST']);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function badRequest(message) {
    const error = new Error(message);
    error.status = 400;
    return error;
}

/**
 * Validate + normalise schedule input. `existing` is the current row on edit.
 * Returns the DB patch. Throws 400 with a readable message on bad input.
 */
function normalizeScheduleInput(body = {}, existing = null, todayIso = dates.businessToday()) {
    const merged = { ...(existing || {}), ...body };
    const out = {};
    const text = (value, max) => (value === undefined || value === null ? null : String(value).trim().slice(0, max) || null);

    for (const key of ['client_id', 'plan_id', 'client_service_id']) {
        if (key in body) {
            if (body[key] && !UUID.test(String(body[key]))) throw badRequest(`${key} is not a valid id.`);
            out[key] = body[key] || null;
        }
    }
    if ('label' in body || !existing) {
        out.label = text(merged.label, 120);
        if (!out.label) throw badRequest('Schedule name is required.');
    }
    if ('line_description' in body || !existing) {
        out.line_description = text(merged.line_description, 300);
        if (!out.line_description) throw badRequest('Line item description is required.');
    }
    if ('service_code' in body || !existing) {
        out.service_code = String(merged.service_code || 'CUST').toUpperCase();
        // Built-in codes plus codes of plans auto-detected from the website.
        if (!SERVICE_CODES.has(out.service_code) && !/^[A-Z0-9_]{2,16}$/.test(out.service_code)) throw badRequest('Unknown service type.');
    }
    for (const key of ['billing_email', 'cc_emails']) {
        if (key in body) {
            const emails = splitEmails(body[key]);
            if (emails.some(email => !isEmail(email))) throw badRequest(`${key.replace('_', ' ')} contains an invalid address.`);
            out[key] = emails.join(', ') || null;
        }
    }

    const amountMode = merged.amount_mode || 'fixed_jmd';
    if (!['fixed_jmd', 'usd_converted', 'fixed_usd'].includes(amountMode)) throw badRequest('Amount mode must be fixed_jmd, usd_converted or fixed_usd.');
    out.amount_mode = amountMode;
    out.currency = amountMode === 'fixed_usd' ? 'USD' : 'JMD';
    const decimal = (key, places) => {
        const value = merged[key];
        if (value === undefined || value === null || value === '') return null;
        if (!isPositiveDecimal(value, places)) throw badRequest(`${key.replace(/_/g, ' ')} must be a positive number with up to ${places} decimals.`);
        return Number(value);
    };
    out.amount_usd = decimal('amount_usd', 2);
    out.manual_fx_rate = decimal('manual_fx_rate', 6);
    out.fixed_amount_jmd = decimal('fixed_amount_jmd', 2);
    if (amountMode === 'fixed_jmd' && out.amount_usd && out.manual_fx_rate && ('manual_fx_rate' in body || 'amount_usd' in body || !out.fixed_amount_jmd)) {
        // You enter the rate; the fixed JMD amount is computed (half-up to the cent).
        out.fixed_amount_jmd = multiplyRoundHalfUp(out.amount_usd, out.manual_fx_rate);
    }
    if (amountMode !== 'fixed_jmd') { out.fixed_amount_jmd = null; out.manual_fx_rate = null; }

    out.frequency = merged.frequency || 'monthly';
    if (!dates.MONTHS_PER_PERIOD[out.frequency]) throw badRequest('Frequency must be monthly, quarterly or yearly.');
    out.issue_day = Number(merged.issue_day ?? 14);
    if (!Number.isInteger(out.issue_day) || out.issue_day < 1 || out.issue_day > 31) throw badRequest('Issue day must be 1–31.');
    out.due_rule = merged.due_rule || 'same_day_next_month';
    if (!['same_day_next_month', 'days_after_issue'].includes(out.due_rule)) throw badRequest('Unknown due date rule.');
    out.due_days = Number(merged.due_days ?? 30);
    if (!Number.isInteger(out.due_days) || out.due_days < 0 || out.due_days > 120) throw badRequest('Days until due must be 0–120.');

    out.start_date = merged.start_date || todayIso;
    if (!dates.isIsoDate(out.start_date)) throw badRequest('Start date must be YYYY-MM-DD.');
    out.end_date = merged.end_date || null;
    if (out.end_date && (!dates.isIsoDate(out.end_date) || out.end_date < out.start_date)) throw badRequest('End date must be on or after the start date.');

    out.payment_method = merged.payment_method || 'wire';
    if (!['wire', 'cash'].includes(out.payment_method)) throw badRequest('Payment method must be wire or cash.');
    if ('payment_instructions' in body) out.payment_instructions = text(body.payment_instructions, 2000);
    if ('notes_template' in body) out.notes_template = text(body.notes_template, 4000);
    if ('reminders_enabled' in body) out.reminders_enabled = Boolean(body.reminders_enabled);
    if ('send_receipt_on_payment' in body) out.send_receipt_on_payment = Boolean(body.send_receipt_on_payment);
    if ('reminder_config' in body) out.reminder_config = normalizeConfig(body.reminder_config);

    const scheduleChanged = !existing || ['start_date', 'issue_day', 'frequency'].some(key => key in body && String(body[key]) !== String(existing[key]));
    if (body.next_run_date) {
        if (!dates.isIsoDate(body.next_run_date)) throw badRequest('Next run date must be YYYY-MM-DD.');
        out.next_run_date = body.next_run_date;
    } else if (scheduleChanged) {
        // Never back-bill a past period automatically; use "Run now" for that.
        const from = out.start_date > todayIso ? out.start_date : todayIso;
        out.next_run_date = dates.firstIssueDate(from, out.issue_day);
    }
    return out;
}

module.exports = function recurringInvoicesRoutes({ billing, repo, env = process.env, isHosted = false, onPlansChanged = null }) {
    const router = express.Router();
    const jobs = express.Router();
    const send = (res, error) => {
        if (!error.status) console.error('[RECURRING API]', error);
        res.status(error.status || 500).json({ error: error.message });
    };
    const decorate = schedule => ({ ...schedule, problems: billing.readinessProblems(schedule), has_instructions: Boolean(billing.paymentInstructions(schedule)) });

    router.get('/schedules', async (req, res) => {
        try {
            const [schedules, invoices] = await Promise.all([repo.listSchedules(), repo.listRecurringInvoices({ limit: 200 })]);
            const today = dates.businessToday();
            res.json(schedules.map(schedule => {
                const own = invoices.filter(i => i.recurring_schedule_id === schedule.id);
                return {
                    ...decorate(schedule),
                    invoice_count: own.length,
                    overdue_count: own.filter(i => ['UNPAID', 'PARTIAL'].includes(i.payment_status) && i.due_date && i.due_date < today).length
                };
            }));
        } catch (error) { send(res, error); }
    });

    router.get('/schedules/:id', async (req, res) => {
        try {
            const schedule = await repo.getSchedule(req.params.id);
            if (!schedule) return res.status(404).json({ error: 'Schedule not found' });
            const invoices = await repo.listRecurringInvoices({ scheduleId: schedule.id });
            res.json({ ...decorate(schedule), invoices });
        } catch (error) { send(res, error); }
    });

    router.post('/schedules', async (req, res) => {
        try {
            const row = normalizeScheduleInput(req.body);
            row.status = 'paused'; // always created paused; resume once it checks out
            row.company_id = await repo.getDefaultCompanyId();
            const schedule = await repo.insertSchedule(row);
            res.status(201).json(decorate(schedule));
        } catch (error) { send(res, error); }
    });

    router.put('/schedules/:id', async (req, res) => {
        try {
            const existing = await repo.getSchedule(req.params.id);
            if (!existing) return res.status(404).json({ error: 'Schedule not found' });
            if (existing.status === 'cancelled') return res.status(409).json({ error: 'Cancelled schedules cannot be edited.' });
            const { clients, service_plans, ...current } = existing;
            const patch = normalizeScheduleInput(req.body, current);
            if (existing.status === 'active') {
                const problems = billing.readinessProblems({ ...existing, ...patch, clients: patch.client_id && patch.client_id !== existing.client_id ? null : clients });
                if (patch.client_id && patch.client_id !== existing.client_id) {
                    return res.status(409).json({ error: 'Pause the schedule before changing its client.' });
                }
                if (problems.length) return res.status(400).json({ error: `Active schedule would be invalid: ${problems.join(' ')}` });
            }
            res.json(decorate(await repo.updateSchedule(existing.id, patch)));
        } catch (error) { send(res, error); }
    });

    router.post('/schedules/:id/status', async (req, res) => {
        try {
            const status = String(req.body?.status || '');
            if (!['active', 'paused', 'cancelled'].includes(status)) return res.status(400).json({ error: 'Status must be active, paused or cancelled.' });
            const schedule = await repo.getSchedule(req.params.id);
            if (!schedule) return res.status(404).json({ error: 'Schedule not found' });
            if (schedule.status === 'cancelled') return res.status(409).json({ error: 'This schedule is cancelled. Create a new one instead.' });
            const patch = { status };
            if (status === 'active') {
                const problems = billing.readinessProblems(schedule);
                if (problems.length) return res.status(400).json({ error: `Fix before resuming: ${problems.join(' ')}`, problems });
                const today = dates.businessToday();
                if (schedule.next_run_date < today) {
                    // Resuming after a pause: continue from the next scheduled date, no back-billing.
                    patch.next_run_date = dates.firstIssueDate(today, schedule.issue_day);
                }
            }
            res.json(decorate(await repo.updateSchedule(schedule.id, patch)));
        } catch (error) { send(res, error); }
    });

    router.post('/schedules/:id/preview', async (req, res) => {
        try {
            res.json(await billing.generateForSchedule(req.params.id, { dryRun: true, force: true }));
        } catch (error) { send(res, error); }
    });

    router.post('/schedules/:id/run-now', async (req, res) => {
        try {
            const result = await billing.generateForSchedule(req.params.id, { force: true });
            res.status(result.outcome === 'blocked' ? 400 : 200).json(result);
        } catch (error) { send(res, error); }
    });

    // Website plan auto-detection (subscriptions.html -> service_plans).
    let lastSync = null;
    router.post('/website-plans/sync', async (req, res) => {
        try {
            const dryRun = req.body?.dryRun === true;
            // Page loads call this with ifStale: skip if synced in the last 10 minutes.
            if (req.body?.ifStale && lastSync && Date.now() - lastSync.at < 10 * 60 * 1000) return res.json({ ...lastSync.result, cached: true });
            const result = await billing.syncWebsitePlans({ dryRun });
            if (!dryRun) lastSync = { at: Date.now(), result: { ...result, messages: describeSync(result) } };
            res.json({ ...result, messages: describeSync(result) });
        } catch (error) { send(res, error); }
    });

    router.get('/invoices', async (req, res) => {
        try { res.json(await repo.listRecurringInvoices({ scheduleId: req.query.scheduleId || undefined, limit: 100 })); }
        catch (error) { send(res, error); }
    });

    router.get('/invoices/:id/history', async (req, res) => {
        try {
            const invoice = await repo.getInvoice(req.params.id);
            if (!invoice) return res.status(404).json({ error: 'Invoice not found' });
            const [emails, payments, schedule] = await Promise.all([
                invoice.recurring_schedule_id ? repo.getEmailLog(invoice.id) : [],
                repo.listPayments(invoice.id),
                invoice.recurring_schedule_id ? repo.getSchedule(invoice.recurring_schedule_id) : null
            ]);
            res.json({
                invoice: {
                    id: invoice.id, invoice_number: invoice.invoice_number, billing_period: invoice.billing_period,
                    total_amount: invoice.total_amount, amount_paid: invoice.amount_paid, balance_due: invoice.balance_due,
                    currency: invoice.currency, due_date: invoice.due_date, payment_status: invoice.payment_status,
                    status: invoice.status, amount_usd: invoice.amount_usd, fx_rate: invoice.fx_rate,
                    fx_rate_date: invoice.fx_rate_date, fx_rate_source: invoice.fx_rate_source,
                    fx_rate_is_fallback: invoice.fx_rate_is_fallback, reminders_paused: invoice.reminders_paused,
                    payment_method: invoice.payment_method
                },
                schedule: schedule ? { id: schedule.id, label: schedule.label, status: schedule.status, payment_method: schedule.payment_method } : null,
                emails, payments
            });
        } catch (error) { send(res, error); }
    });

    router.post('/invoices/:id/payments', async (req, res) => {
        try {
            res.json(await billing.recordPayment(req.params.id, req.body || {}, { recordedBy: req.user?.email || null }));
        } catch (error) { send(res, error); }
    });

    router.post('/invoices/:id/correct', async (req, res) => {
        try {
            if (!UUID.test(req.params.id)) return res.status(400).json({ error: 'Invalid invoice id' });
            res.json(await billing.correctInvoice(req.params.id, req.body || {}));
        } catch (error) { send(res, error); }
    });

    router.post('/invoices/:id/reminders', async (req, res) => {
        try {
            const invoice = await repo.getInvoice(req.params.id);
            if (!invoice?.recurring_schedule_id) return res.status(404).json({ error: 'Recurring invoice not found' });
            const updated = await repo.updateInvoice(invoice.id, { reminders_paused: Boolean(req.body?.paused) });
            res.json({ id: updated.id, reminders_paused: updated.reminders_paused });
        } catch (error) { send(res, error); }
    });

    router.get('/summary', async (req, res) => {
        try {
            const today = dates.businessToday();
            const open = await repo.listOpenRecurringInvoices();
            const overdue = open.filter(i => i.due_date && i.due_date < today);
            res.json({
                openCount: open.length,
                overdueCount: overdue.length,
                overdue: overdue.slice(0, 5).map(i => ({ id: i.id, invoice_number: i.invoice_number, client: i.clients?.name, due_date: i.due_date, balance_due: i.balance_due, currency: i.currency }))
            });
        } catch (error) { send(res, error); }
    });

    // Signed-in admin can run the whole daily job (dry run by default).
    router.post('/run', async (req, res) => {
        try { res.json(await billing.runDaily({ dryRun: req.body?.dryRun !== false })); }
        catch (error) { send(res, error); }
    });

    // Scheduler endpoint: requires CRON_SECRET (x-cron-secret header) when hosted.
    jobs.post('/recurring-billing', async (req, res) => {
        const secret = env.CRON_SECRET;
        if ((isHosted || secret) && (!secret || req.get('x-cron-secret') !== secret)) {
            return res.status(401).json({ error: 'Unauthorized: CRON_SECRET required' });
        }
        try {
            const dryRun = req.query.dryRun === 'true' || req.body?.dryRun === true;
            res.json(await billing.runDaily({ dryRun }));
        } catch (error) { send(res, error); }
    });

    return { router, jobs };
};

module.exports.normalizeScheduleInput = normalizeScheduleInput;
