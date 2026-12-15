// Recurring invoice engine: generate due invoices, deliver them, mark overdue,
// send payment reminders, and record manual wire/cash payments.
// Every external effect goes through injected dependencies so a DRY RUN can
// compute everything without writing to the database or sending email.

const dates = require('./dates');
const { resolveScheduleAmount, getUsdJmdRate, roundMoney, isPositiveDecimal } = require('./fx');
const { selectReminder } = require('./reminders');
const templates = require('./templates');
const websitePlans = require('./websitePlans');
const { formatCurrency, computeInvoiceState, validateInvoiceState } = require('../invoiceStateService');

const PLACEHOLDER_EMAIL = /(^placeholder|example\.(invalid|com|test)$|\.invalid$)/i;

function splitEmails(value) {
    return String(value || '').split(/[,;\s]+/).map(v => v.trim()).filter(Boolean);
}

function isEmail(value) {
    return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
}

function createRecurringBillingService(deps) {
    const {
        repo,
        sendInvoiceEmail,          // (to, subject, text, html, pdfBuffer, invoiceNumber, bcc, cc) => Promise
        sendEmail,                 // (to, subject, html, cc, text) => Promise<boolean>
        generateInvoicePDF,        // (invoice, client, items) => Promise<Buffer>
        generateReferenceCode = () => null,
        env = process.env,
        now = () => new Date(),
        fetchImpl = globalThis.fetch,
        sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
        logger = console,
        onPlansChanged = null      // refresh service-name lookups after a plan sync
    } = deps;

    const adminEmail = () => (env.RECURRING_BILLING_ADMIN_EMAIL || env.ADMIN_EMAIL || '').trim();
    const proofEmail = () => (env.RECURRING_PROOF_OF_PAYMENT_EMAIL || env.RECURRING_BILLING_ADMIN_EMAIL || '').trim();
    // Safety valve for development: redirect EVERY recurring-billing email here.
    const testRecipient = () => (env.RECURRING_BILLING_TEST_RECIPIENT || '').trim();

    function paymentInstructions(schedule) {
        if (schedule.payment_instructions && schedule.payment_instructions.trim()) return schedule.payment_instructions.trim();
        const fromEnv = schedule.payment_method === 'cash' ? env.RECURRING_CASH_INSTRUCTIONS : env.RECURRING_WIRE_INSTRUCTIONS;
        return String(fromEnv || '').replace(/\\n/g, '\n').trim();
    }

    function recipientsFor(schedule, client) {
        const to = splitEmails(schedule.billing_email || client?.billing_email || client?.email);
        const cc = splitEmails(schedule.cc_emails);
        return { to, cc };
    }

    function routeRecipients({ to, cc }) {
        const redirect = testRecipient();
        if (!redirect) return { to, cc, redirectedFrom: null };
        return { to: [redirect], cc: [], redirectedFrom: [...to, ...cc] };
    }

    /** Problems that must be fixed before a schedule can invoice anyone. */
    function readinessProblems(schedule, client = schedule.clients) {
        const problems = [];
        if (!client) problems.push('No client selected.');
        const { to, cc } = recipientsFor(schedule, client);
        if (!to.length) problems.push('No billing email (schedule, client billing email or client email).');
        for (const email of [...to, ...cc]) {
            if (!isEmail(email)) problems.push(`Invalid email address: ${email}`);
            else if (PLACEHOLDER_EMAIL.test(email)) problems.push(`Placeholder email still set: ${email}`);
        }
        if (schedule.payment_method === 'wire' && !paymentInstructions(schedule)) {
            problems.push('Wire instructions are missing (set them on the schedule or in RECURRING_WIRE_INSTRUCTIONS).');
        }
        if (schedule.amount_mode === 'fixed_jmd' && !schedule.fixed_amount_jmd && !(schedule.amount_usd && schedule.manual_fx_rate)) {
            problems.push('Fixed JMD amount is not set: enter the JMD amount or the USD->JMD rate.');
        }
        if (['usd_converted', 'fixed_usd'].includes(schedule.amount_mode) && !schedule.amount_usd) {
            problems.push('USD plan price is required.');
        }
        if (/PLACEHOLDER/i.test(schedule.label || '')) problems.push('Schedule name still says PLACEHOLDER.');
        return problems;
    }

    async function withRetries(fn, attempts = 3) {
        let lastError;
        for (let i = 1; i <= attempts; i++) {
            try { return await fn(); } catch (error) {
                lastError = error;
                if (i < attempts) await sleep(1000 * 3 ** (i - 1));
            }
        }
        throw lastError;
    }

    /** Send one logged email exactly once (claim -> send with retries -> record). */
    async function sendLogged({ invoice, schedule, kind, to, cc, subject, send, dryRun }) {
        const routed = routeRecipients({ to, cc });
        if (dryRun) return { kind, status: 'dry_run', to: routed.to, cc: routed.cc, subject, redirectedFrom: routed.redirectedFrom };
        const claim = await repo.claimEmail({
            invoice_id: invoice.id, schedule_id: schedule?.id || invoice.recurring_schedule_id,
            kind, recipients: routed.to, cc: routed.cc, subject
        });
        if (!claim.claimed) return { kind, status: claim.log?.status === 'sent' ? 'already_sent' : 'skipped', to: routed.to };
        try {
            await withRetries(() => send(routed));
            await repo.finishEmail(claim.log.id, { ok: true });
            return { kind, status: 'sent', to: routed.to, cc: routed.cc, redirectedFrom: routed.redirectedFrom };
        } catch (error) {
            await repo.finishEmail(claim.log.id, { ok: false, error: error.message });
            logger.error(`[RECURRING] ${kind} email for ${invoice.invoice_number} failed:`, error.message);
            return { kind, status: 'failed', error: error.message, to: routed.to };
        }
    }

    function pdfInvoice(invoice, schedule) {
        const method = schedule?.payment_method || invoice.payment_method || 'wire';
        const instructions = schedule ? paymentInstructions(schedule) : '';
        return {
            ...invoice,
            payment_details_heading: method === 'cash' ? 'PAYMENT METHOD: CASH' : 'PAYMENT METHOD: BANK WIRE',
            payment_details_lines: instructions ? instructions.split('\n') : null
        };
    }

    /**
     * Send (or, with `correction`, re-send) an invoice email.
     * correction: { reason } sends a "Corrected invoice" email under its own log
     * kind, so a correction can go out even though the original was sent.
     */
    async function deliverInvoice(invoiceId, { dryRun = false, preloaded, correction = null } = {}) {
        const invoice = preloaded?.invoice || await repo.getInvoice(invoiceId);
        if (!invoice) throw new Error('Invoice not found');
        const schedule = preloaded?.schedule || await repo.getSchedule(invoice.recurring_schedule_id);
        const client = invoice.clients || schedule?.clients;
        const items = invoice.invoice_items || preloaded?.items || [];
        const instructions = paymentInstructions(schedule);
        const content = templates.invoiceEmail({ invoice, schedule, client, instructions, proofEmail: proofEmail(), correction });
        const { to, cc } = recipientsFor(schedule, client);
        const kind = correction ? `invoice_corrected_${correction.key || Date.now()}` : 'invoice';
        return sendLogged({
            invoice, schedule, kind, to, cc, subject: content.subject, dryRun,
            send: async routed => {
                const pdf = await generateInvoicePDF(pdfInvoice(invoice, schedule), client, items);
                await sendInvoiceEmail(routed.to, content.subject, content.text, content.html, pdf, invoice.invoice_number, null, routed.cc.length ? routed.cc : null);
            }
        });
    }

    /**
     * Generate the invoice for one schedule.
     * force=true ("Run now") bills the next scheduled period immediately even if
     * its date has not arrived yet. Never creates a second invoice for a period.
     */
    async function generateForSchedule(scheduleOrId, { dryRun = false, force = false, todayIso = dates.businessToday(now()) } = {}) {
        const schedule = typeof scheduleOrId === 'string' ? await repo.getSchedule(scheduleOrId) : scheduleOrId;
        if (!schedule) throw new Error('Schedule not found');
        const result = { scheduleId: schedule.id, label: schedule.label, warnings: [] };

        if (schedule.status !== 'active' && !(force && dryRun)) {
            return { ...result, outcome: 'not_active', message: `Schedule is ${schedule.status}.` };
        }
        let plan = dates.resolveRun({
            nextRunIso: schedule.next_run_date, todayIso, frequency: schedule.frequency,
            issueDay: schedule.issue_day, endDate: schedule.end_date
        });
        if (!plan.runDate && force && !plan.ended) {
            plan = {
                runDate: schedule.next_run_date, skipped: [],
                following: dates.nextIssueDate(schedule.next_run_date, schedule.frequency, schedule.issue_day),
                ended: false
            };
            if (schedule.end_date && plan.runDate > schedule.end_date) plan = { runDate: null, ended: true, skipped: [] };
        }
        if (plan.ended && !plan.runDate) {
            if (!dryRun) await repo.updateSchedule(schedule.id, { status: 'ended', last_run_at: now().toISOString() });
            return { ...result, outcome: 'ended', message: 'Schedule has passed its end date.' };
        }
        if (!plan.runDate) return { ...result, outcome: 'not_due', nextRunDate: schedule.next_run_date };
        if (plan.skipped.length) {
            result.warnings.push(`${schedule.label}: missed run(s) on ${plan.skipped.join(', ')} were NOT invoiced (only the latest period was).`);
        }

        const period = dates.billingPeriod(plan.runDate, schedule.frequency);
        const dueDate = dates.dueDateFor(plan.runDate, schedule);
        const nextPatch = plan.ended
            ? { status: 'ended', next_run_date: plan.following || schedule.next_run_date }
            : { next_run_date: plan.following };

        const existing = await repo.findInvoiceForPeriod(schedule.id, period.start);
        if (existing) {
            if (!dryRun) {
                await repo.updateSchedule(schedule.id, { ...nextPatch, last_run_at: now().toISOString() }, { expectNextRun: schedule.next_run_date });
            }
            return { ...result, outcome: 'already_invoiced', invoiceNumber: existing.invoice_number, billingPeriod: period.label };
        }

        const problems = readinessProblems(schedule);
        if (problems.length && !dryRun) {
            await repo.updateSchedule(schedule.id, { last_error: problems.join(' ') });
            return { ...result, outcome: 'blocked', problems, billingPeriod: period.label };
        }
        result.problems = problems;

        const client = schedule.clients || { name: '(no client selected)' };
        let amount;
        try {
            amount = await resolveScheduleAmount(schedule, {
                rateProvider: () => getUsdJmdRate({ fetchImpl, repo: dryRun ? { getLastExchangeRate: (...a) => repo.getLastExchangeRate(...a) } : repo, today: todayIso })
            });
        } catch (error) {
            if (!dryRun) throw error;
            const known = problems.some(problem => problem.slice(0, 24) === error.message.slice(0, 24));
            return { ...result, outcome: 'blocked', problems: known ? problems : [...problems, error.message], billingPeriod: period.label };
        }
        if (amount.warning) result.warnings.push(`${schedule.label}: ${amount.warning}`);

        const description = `${schedule.line_description} – ${period.label}`;
        const items = [{ description, quantity: 1, unit_price: amount.total }];
        const instructions = paymentInstructions(schedule);
        const issueDateIso = todayIso;

        const buildRow = invoiceNumber => {
            const draft = {
                invoice_number: invoiceNumber,
                total_amount: amount.total,
                currency: amount.currency,
                due_date: dueDate,
                billing_period: period.label,
                amount_usd: amount.amountUsd,
                fx_rate: amount.fxRate
            };
            return {
                invoice_number: invoiceNumber,
                company_id: schedule.company_id,
                client_id: schedule.client_id,
                issue_date: `${issueDateIso}T12:00:00-05:00`,
                due_date: dueDate,
                notes: templates.renderNotes({ invoice: draft, schedule, client, instructions, proofEmail: proofEmail() }),
                total_amount: amount.total,
                currency: amount.currency,
                service_code: schedule.service_code || 'CUST',
                payment_expected_type: 'FULL',
                payment_expected_percentage: 100,
                remaining_amount: amount.total,
                balance_due: amount.total,
                amount_paid: 0,
                payment_status: 'UNPAID',
                status: 'pending',
                is_subscription: false,
                plan_name: schedule.service_plans?.name || null,
                billing_cycle: schedule.frequency,
                recurring_schedule_id: schedule.id,
                billing_period: period.label,
                billing_period_start: period.start,
                amount_usd: amount.amountUsd,
                fx_rate: amount.fxRate,
                fx_rate_date: amount.fxRateDate,
                fx_rate_source: amount.fxRateSource,
                fx_rate_is_fallback: amount.isFallback,
                payment_method: schedule.payment_method
            };
        };

        if (dryRun) {
            const row = buildRow('INV-ICSS-(next)');
            const content = templates.invoiceEmail({ invoice: row, schedule, client, instructions, proofEmail: proofEmail() });
            const routed = routeRecipients(recipientsFor(schedule, client));
            return {
                ...result, outcome: 'would_create', billingPeriod: period.label, scheduledDate: plan.runDate,
                issueDate: issueDateIso, dueDate, amount: formatCurrency(amount.total, amount.currency), amountUsd: amount.amountUsd,
                fxRate: amount.fxRate, fxRateSource: amount.fxRateSource, lineItem: description,
                notes: row.notes, emailSubject: content.subject, emailTo: routed.to, emailCc: routed.cc,
                redirectedFrom: routed.redirectedFrom, emailHtml: content.html,
                nextRunDateAfter: nextPatch.next_run_date
            };
        }

        const created = await repo.createInvoice(buildRow, items);
        if (created.duplicate) {
            await repo.updateSchedule(schedule.id, { ...nextPatch, last_run_at: now().toISOString() }, { expectNextRun: schedule.next_run_date });
            return { ...result, outcome: 'already_invoiced', billingPeriod: period.label };
        }
        let invoice = created.invoice;
        const reference = generateReferenceCode(client.name, invoice.invoice_number, invoice.service_code, 100);
        if (reference) invoice = await repo.updateInvoice(invoice.id, { reference_code: reference });

        validateInvoiceState(computeInvoiceState({ ...invoice }, client));

        // Advance first: even if email fails below, the period is never billed twice.
        await repo.updateSchedule(schedule.id, {
            ...nextPatch, last_run_at: now().toISOString(), last_invoice_id: invoice.id, last_error: null
        }, { expectNextRun: schedule.next_run_date });

        try {
            await repo.queueInvoiceEvent({
                invoice, eventType: 'INVOICE_CREATED',
                payload: { ...invoice, client_name: client.name, payment_method: schedule.payment_method === 'cash' ? 'cash' : 'bank' }
            });
        } catch (error) {
            result.warnings.push(`${invoice.invoice_number}: accounting event could not be queued (${error.message}).`);
        }

        const delivery = await deliverInvoice(invoice.id, { preloaded: { invoice: { ...invoice, clients: client }, schedule, items } });
        if (delivery.status === 'failed') {
            result.warnings.push(`${invoice.invoice_number}: invoice email failed (${delivery.error}); it will be retried on the next run.`);
        }
        return {
            ...result, outcome: 'created', invoiceId: invoice.id, invoiceNumber: invoice.invoice_number,
            billingPeriod: period.label, dueDate, amount: formatCurrency(amount.total, amount.currency),
            client: client.name, email: delivery.status, emailTo: delivery.to
        };
    }

    async function processReminders({ todayIso, dryRun }) {
        const results = [];
        const invoices = await repo.listOpenRecurringInvoices();
        const logs = await repo.listEmailLogs(invoices.map(i => i.id));
        const scheduleCache = new Map();
        for (const invoice of invoices) {
            try {
                if (!scheduleCache.has(invoice.recurring_schedule_id)) {
                    scheduleCache.set(invoice.recurring_schedule_id, await repo.getSchedule(invoice.recurring_schedule_id));
                }
                const schedule = scheduleCache.get(invoice.recurring_schedule_id);
                if (!schedule || schedule.status === 'cancelled') continue;
                const sentKinds = logs.filter(l => l.invoice_id === invoice.id && ['sent', 'sending'].includes(l.status)).map(l => l.kind);
                const reminder = selectReminder({
                    invoice, todayIso, sentKinds, config: schedule.reminder_config, enabled: schedule.reminders_enabled
                });
                if (!reminder) continue;

                // Re-read right before sending: stop immediately if it was just paid.
                const fresh = dryRun ? invoice : await repo.getInvoice(invoice.id);
                if (!fresh || !['UNPAID', 'PARTIAL'].includes(String(fresh.payment_status).toUpperCase()) || fresh.reminders_paused) continue;

                const client = fresh.clients || schedule.clients;
                const content = templates.reminderEmail({
                    invoice: fresh, schedule, client, instructions: paymentInstructions(schedule), proofEmail: proofEmail(), reminder
                });
                const { to, cc } = recipientsFor(schedule, client);
                const ccList = reminder.ccAdmin && adminEmail() ? [...cc, adminEmail()] : cc;
                const outcome = await sendLogged({
                    invoice: fresh, schedule, kind: reminder.kind, to, cc: ccList, subject: content.subject, dryRun,
                    send: async routed => {
                        const ok = await sendEmail(routed.to, content.subject, content.html, routed.cc, content.text);
                        if (!ok) throw new Error('Email provider rejected the reminder');
                    }
                });
                results.push({ invoice_number: fresh.invoice_number, kind: reminder.kind, daysOverdue: reminder.daysOverdue, ...outcome });
            } catch (error) {
                results.push({ invoice_number: invoice.invoice_number, kind: 'reminder', status: 'failed', error: error.message });
            }
        }
        return results;
    }

    async function sendAdminSummary(report) {
        const to = adminEmail();
        if (!to) { report.warnings.push('RECURRING_BILLING_ADMIN_EMAIL is not set, so no run summary was emailed.'); return; }
        const content = templates.adminSummaryEmail(report);
        try {
            const ok = await sendEmail([to], content.subject, content.html);
            if (!ok) logger.error('[RECURRING] Admin summary email was rejected');
        } catch (error) {
            logger.error('[RECURRING] Admin summary email failed:', error.message);
        }
    }

    async function syncWebsitePlans({ dryRun = false } = {}) {
        const result = await websitePlans.syncWebsitePlans({ repo, dryRun, fetchImpl, env });
        if (!dryRun && onPlansChanged) await onPlansChanged();
        return result;
    }

    /** The daily job. Safe to run any number of times per day. */
    async function runDaily({ dryRun = false } = {}) {
        const todayIso = dates.businessToday(now());
        const report = { date: todayIso, dryRun, created: [], previews: [], blocked: [], reminders: [], overdue: [], retried: [], warnings: [], errors: [] };

        // 0. Detect plans on the public subscriptions page (new ones are added, prices never auto-changed).
        if (repo.listServicePlans && env.RECURRING_SKIP_WEBSITE_PLAN_SYNC !== 'true') {
            try {
                report.websitePlans = await syncWebsitePlans({ dryRun });
                report.warnings.push(...websitePlans.describeSync(report.websitePlans));
            } catch (error) { report.warnings.push(`Website plan sync failed: ${error.message}`); }
        }

        let schedules = [];
        try { schedules = await repo.listDueSchedules(todayIso); } catch (error) { report.errors.push(error.message); }
        for (const schedule of schedules) {
            try {
                const outcome = await generateForSchedule(schedule, { dryRun, todayIso });
                report.warnings.push(...(outcome.warnings || []));
                if (dryRun && outcome.problems?.length) report.warnings.push(`${schedule.label}: would be blocked – ${outcome.problems.join(' ')}`);
                if (outcome.outcome === 'created') report.created.push(outcome);
                else if (outcome.outcome === 'would_create') { const { emailHtml, ...preview } = outcome; report.previews.push(preview); }
                else if (outcome.outcome === 'blocked') {
                    report.blocked.push(outcome);
                    report.warnings.push(`${schedule.label}: not invoiced – ${outcome.problems.join(' ')}`);
                }
            } catch (error) {
                report.errors.push(`${schedule.label}: ${error.message}`);
                if (!dryRun) await repo.updateSchedule(schedule.id, { last_error: error.message }).catch(() => {});
            }
        }

        if (!dryRun) {
            try {
                for (const invoiceId of await repo.listUndeliveredInvoices()) {
                    const delivery = await deliverInvoice(invoiceId);
                    if (['sent', 'failed'].includes(delivery.status)) report.retried.push({ invoiceId, ...delivery });
                }
            } catch (error) { report.errors.push(`Delivery retry: ${error.message}`); }
        }

        try {
            report.overdue = dryRun ? await repo.previewOverdue(todayIso) : await repo.markOverdue(todayIso);
        } catch (error) { report.errors.push(error.message); }

        try { report.reminders = await processReminders({ todayIso, dryRun }); } catch (error) { report.errors.push(`Reminders: ${error.message}`); }
        for (const failed of report.reminders.filter(r => r.status === 'failed')) {
            report.warnings.push(`Reminder ${failed.kind} for ${failed.invoice_number} failed: ${failed.error}`);
        }

        const hasActivity = report.created.length || report.reminders.length || report.overdue.length || report.warnings.length || report.errors.length;
        if (!dryRun && hasActivity) await sendAdminSummary(report);
        logger.log(`[RECURRING] ${dryRun ? 'DRY RUN ' : ''}${todayIso}: ${dryRun ? report.previews.length + ' would be created' : report.created.length + ' created'}, ${report.reminders.length} reminder(s), ${report.overdue.length} overdue, ${report.warnings.length} warning(s), ${report.errors.length} error(s)`);
        return report;
    }

    /** Record a wire/cash payment received (full or partial). */
    async function recordPayment(invoiceId, input = {}, { recordedBy = null } = {}) {
        const invoice = await repo.getInvoice(invoiceId);
        if (!invoice) { const e = new Error('Invoice not found'); e.status = 404; throw e; }
        const status = String(invoice.payment_status || 'UNPAID').toUpperCase();
        if (status === 'PAID') { const e = new Error('This invoice is already marked Paid.'); e.status = 409; throw e; }
        if (!isPositiveDecimal(input.amount_received)) { const e = new Error('Enter the amount received (positive, up to 2 decimals).'); e.status = 400; throw e; }
        const dateReceived = String(input.date_received || '').slice(0, 10);
        if (!dates.isIsoDate(dateReceived) || dateReceived > dates.businessToday(now())) {
            const e = new Error('Enter a valid date received (not in the future).'); e.status = 400; throw e;
        }
        const method = ['wire', 'cash'].includes(input.method) ? input.method : (invoice.payment_method || 'wire');
        const total = roundMoney(invoice.total_amount || 0);
        const alreadyPaid = roundMoney(invoice.amount_paid || 0);
        const balanceBefore = roundMoney(Math.max(0, total - alreadyPaid));
        const amount = roundMoney(input.amount_received);
        if (amount > balanceBefore) {
            const e = new Error(`Amount received exceeds the balance due (${formatCurrency(balanceBefore, invoice.currency)}).`); e.status = 400; throw e;
        }
        const amountPaid = roundMoney(alreadyPaid + amount);
        const balance = roundMoney(total - amountPaid);
        const paidInFull = balance <= 0;
        const reference = String(input.reference || '').trim().slice(0, 120) || null;
        const notes = String(input.notes || '').trim().slice(0, 1000) || null;

        const payment = await repo.insertPayment({
            invoice_id: invoice.id, amount, method, reference_id: reference,
            payment_date: `${dateReceived}T12:00:00-05:00`, notes: [notes, recordedBy ? `Recorded by ${recordedBy}` : null].filter(Boolean).join(' · ') || null,
            shortfall: paidInFull ? 0 : balance
        });
        const updated = await repo.updateInvoice(invoice.id, {
            amount_paid: amountPaid,
            balance_due: paidInFull ? 0 : balance,
            remaining_amount: paidInFull ? 0 : balance,
            payment_status: paidInFull ? 'PAID' : 'PARTIAL',
            status: paidInFull ? 'paid' : (invoice.status === 'overdue' ? 'overdue' : 'pending'),
            paid_at: paidInFull ? `${dateReceived}T12:00:00-05:00` : null,
            payment_date: `${dateReceived}T12:00:00-05:00`
        });

        const warnings = [];
        try {
            await repo.queueInvoiceEvent({
                invoice: updated, eventType: 'PAYMENT_APPLIED',
                payload: { ...updated, client_name: invoice.clients?.name || 'Client', payment_method: method === 'cash' ? 'cash' : 'bank', amount_paid_this_payment: amount, payment_date: `${dateReceived}T12:00:00-05:00` }
            });
        } catch (error) { warnings.push(`Accounting event could not be queued: ${error.message}`); }

        let receipt = null;
        const schedule = invoice.recurring_schedule_id ? await repo.getSchedule(invoice.recurring_schedule_id) : null;
        const wantsReceipt = input.send_receipt !== undefined ? Boolean(input.send_receipt) : (schedule?.send_receipt_on_payment ?? true);
        if (wantsReceipt && invoice.clients) {
            const content = templates.receiptEmail({ invoice: updated, client: invoice.clients, payment });
            const recipients = schedule ? recipientsFor(schedule, invoice.clients) : { to: splitEmails(invoice.clients.billing_email || invoice.clients.email), cc: [] };
            receipt = await sendLogged({
                invoice: updated, schedule, kind: `receipt_${payment.id}`, to: recipients.to, cc: recipients.cc, subject: content.subject,
                send: async routed => {
                    const pdf = await generateInvoicePDF(pdfInvoice(updated, schedule), invoice.clients, invoice.invoice_items || []);
                    await sendInvoiceEmail(routed.to, content.subject, content.text, content.html, pdf, updated.invoice_number, null, routed.cc.length ? routed.cc : null);
                }
            });
            if (receipt.status === 'failed') warnings.push(`Receipt email failed: ${receipt.error}`);
        }

        return {
            invoice: updated, payment, paidInFull,
            shortfall: paidInFull ? 0 : balance,
            shortfallFormatted: paidInFull ? null : formatCurrency(balance, invoice.currency),
            receipt, warnings
        };
    }

    /**
     * Fix a recurring invoice that went out with the wrong period or dates, and
     * optionally email the client a "Corrected invoice". Amounts are not touched.
     * input: { issue_date, due_date, billing_period?, next_run_date?, reason?, send_email? }
     */
    async function correctInvoice(invoiceId, input = {}) {
        const invoice = await repo.getInvoice(invoiceId);
        if (!invoice?.recurring_schedule_id) throw Object.assign(new Error('Recurring invoice not found'), { status: 404 });
        const schedule = await repo.getSchedule(invoice.recurring_schedule_id);
        const bad = message => Object.assign(new Error(message), { status: 400 });
        const issueDate = String(input.issue_date || '').slice(0, 10);
        const dueDate = String(input.due_date || '').slice(0, 10);
        if (!dates.isIsoDate(issueDate)) throw bad('Enter a valid issue date.');
        if (!dates.isIsoDate(dueDate) || dueDate < issueDate) throw bad('Enter a due date on or after the issue date.');
        const period = dates.billingPeriod(issueDate, schedule?.frequency || 'monthly');
        const label = String(input.billing_period || '').trim() || period.label;
        if (label.length > 80) throw bad('Billing period label is too long.');
        if (period.start !== invoice.billing_period_start) {
            const clash = await repo.findInvoiceForPeriod(invoice.recurring_schedule_id, period.start);
            if (clash && clash.id !== invoice.id) throw bad(`${clash.invoice_number} already covers that period.`);
        }
        let nextRun = null;
        if (input.next_run_date) {
            nextRun = String(input.next_run_date).slice(0, 10);
            if (!dates.isIsoDate(nextRun) || nextRun <= issueDate) throw bad('The next run date must come after this invoice\'s issue date.');
        }

        const open = ['UNPAID', 'PARTIAL'].includes(invoice.payment_status);
        const today = dates.businessToday(now());
        const keepsDay = String(invoice.issue_date || '').slice(0, 10) === issueDate;
        const patch = {
            // Midday Jamaica time, so the stored timestamp reads as the same calendar day everywhere.
            issue_date: keepsDay ? invoice.issue_date : `${issueDate}T12:00:00-05:00`,
            due_date: dueDate,
            billing_period: label,
            billing_period_start: period.start,
            updated_at: now().toISOString()
        };
        if (open) patch.status = dueDate < today ? 'overdue' : 'pending';
        if (schedule) {
            patch.notes = templates.renderNotes({
                invoice: { ...invoice, ...patch }, schedule, client: invoice.clients,
                instructions: paymentInstructions(schedule), proofEmail: proofEmail()
            });
        }
        const updated = await repo.updateInvoice(invoice.id, patch);
        if (invoice.billing_period && invoice.billing_period !== label) await repo.relabelInvoiceItems(invoice.id, invoice.billing_period, label);
        if (nextRun && schedule) await repo.updateSchedule(schedule.id, { next_run_date: nextRun, updated_at: now().toISOString() });

        let email = null;
        if (input.send_email !== false) {
            email = await deliverInvoice(invoice.id, {
                correction: {
                    key: String(now().getTime()),
                    reason: String(input.reason || '').trim().slice(0, 400)
                        || `The billing period is ${label}, and payment is due ${templates.formatLongDate(dueDate)}.`
                }
            });
        }
        return { invoice: updated, nextRunDate: nextRun || schedule?.next_run_date || null, email };
    }

    return {
        readinessProblems,
        paymentInstructions,
        generateForSchedule,
        deliverInvoice,
        correctInvoice,
        processReminders,
        runDaily,
        recordPayment,
        syncWebsitePlans
    };
}

module.exports = { createRecurringBillingService, splitEmails, isEmail, PLACEHOLDER_EMAIL };
