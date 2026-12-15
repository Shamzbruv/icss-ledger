const $ = id => document.getElementById(id);
const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const money = (amount, currency = 'JMD') => new Intl.NumberFormat(currency === 'USD' ? 'en-US' : 'en-JM', { style: 'currency', currency, currencyDisplay: 'code' }).format(Number(amount || 0));
const longDate = iso => iso ? new Date(`${String(iso).slice(0, 10)}T12:00:00Z`).toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric', timeZone: 'UTC' }) : '—';
const jamaicaToday = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Jamaica' }).format(new Date());
const METHOD = { wire: 'Wire', cash: 'Cash' };
const STATUS_BADGE = { active: 'bg-success', paused: 'bg-warning', cancelled: 'bg-secondary', ended: 'bg-secondary' };

let schedules = [];
let clients = [];
let plans = [];
let invoices = [];

async function api(path, options = {}) {
    const response = await window.apiFetch(path, { ...options, body: options.body ? JSON.stringify(options.body) : undefined });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
        const error = new Error(data.error || `Request failed (${response.status})`);
        error.data = data;
        throw error;
    }
    return data;
}

function flash(message, kind = 'ok') {
    $('pageMessage').innerHTML = message ? `<div class="ri-alert ${kind}">${message}</div>` : '';
    if (message) window.scrollTo({ top: 0, behavior: 'smooth' });
}

function openModal(id) { $(id).classList.remove('d-none'); }
function closeModal(id) { $(id).classList.add('d-none'); }
document.querySelectorAll('.modal-overlay').forEach(modal => {
    modal.addEventListener('click', event => {
        if (event.target === modal || event.target.closest('[data-close]')) closeModal(modal.id);
    });
});
document.addEventListener('keydown', event => {
    if (event.key === 'Escape') document.querySelectorAll('.modal-overlay:not(.d-none)').forEach(m => closeModal(m.id));
});

function scheduleAmount(s) {
    if (s.amount_mode === 'fixed_usd') return money(s.amount_usd, 'USD');
    if (s.amount_mode === 'usd_converted') return `${money(s.amount_usd, 'USD')} → JMD (live rate)`;
    if (s.fixed_amount_jmd) return `${money(s.fixed_amount_jmd, 'JMD')}${s.amount_usd ? `<br><small class="ri-muted">${money(s.amount_usd, 'USD')}${s.manual_fx_rate ? ` @ ${Number(s.manual_fx_rate)}` : ''}</small>` : ''}`;
    return '<span class="ri-muted">Not set</span>';
}

function renderSchedules() {
    const body = $('scheduleBody');
    if (!schedules.length) { body.innerHTML = '<tr><td colspan="7">No recurring schedules yet.</td></tr>'; return; }
    body.innerHTML = schedules.map(s => {
        const problems = s.problems || [];
        const isActive = s.status === 'active';
        const closed = ['cancelled', 'ended'].includes(s.status);
        return `<tr>
            <td data-label="Client / schedule"><div class="cell-content"><div><strong>${esc(s.clients?.name || 'No client')}</strong><br><small class="ri-muted">${esc(s.label)}</small>
                ${s.overdue_count ? `<br><span class="badge bg-danger">${s.overdue_count} overdue</span>` : ''}
                ${problems.length && !closed ? `<ul class="ri-problems">${problems.map(p => `<li>${esc(p)}</li>`).join('')}</ul>` : ''}
                ${s.last_error && !problems.length ? `<div class="ri-problems">Last run: ${esc(s.last_error)}</div>` : ''}</div></div></td>
            <td data-label="Service"><div class="cell-content">${esc(s.service_plans?.name || s.service_code)}<br><small class="ri-muted">${esc(s.frequency)} · day ${esc(s.issue_day)}</small></div></td>
            <td data-label="Amount"><div class="cell-content"><div>${scheduleAmount(s)}</div></div></td>
            <td data-label="Method"><div class="cell-content">${esc(METHOD[s.payment_method] || s.payment_method)}${s.payment_method === 'wire' && !s.has_instructions ? ' <span class="badge bg-warning">no instructions</span>' : ''}</div></td>
            <td data-label="Next run"><div class="cell-content">${closed ? '—' : esc(longDate(s.next_run_date))}</div></td>
            <td data-label="Status"><div class="cell-content"><span class="badge ${STATUS_BADGE[s.status] || 'bg-secondary'}">${esc(s.status)}</span></div></td>
            <td data-label="Actions"><div class="cell-content ri-actions">
                ${closed ? '' : `<button class="btn btn-sm btn-outline-light" data-act="edit" data-id="${s.id}">Edit</button>`}
                <button class="btn btn-sm btn-outline-light" data-act="preview" data-id="${s.id}">Preview next</button>
                ${isActive ? `<button class="btn btn-sm btn-primary" data-act="run" data-id="${s.id}">Run now</button>` : ''}
                ${isActive ? `<button class="btn btn-sm btn-warning" data-act="pause" data-id="${s.id}">Pause</button>` : ''}
                ${s.status === 'paused' ? `<button class="btn btn-sm btn-success" data-act="resume" data-id="${s.id}" ${problems.length ? 'disabled title="Fix the issues listed first"' : ''}>Resume</button>` : ''}
                ${closed ? '' : `<button class="btn btn-sm btn-outline-danger" data-act="cancel" data-id="${s.id}">Cancel</button>`}
            </div></td></tr>`;
    }).join('');
}

function renderInvoices() {
    const body = $('invoiceBody');
    if (!invoices.length) { body.innerHTML = '<tr><td colspan="8">No recurring invoices yet.</td></tr>'; return; }
    const today = jamaicaToday();
    body.innerHTML = invoices.map(inv => {
        const open = ['UNPAID', 'PARTIAL'].includes(inv.payment_status);
        const overdue = open && inv.due_date && inv.due_date < today;
        const label = overdue ? 'OVERDUE' : inv.payment_status;
        const badge = inv.payment_status === 'PAID' ? 'bg-success' : overdue ? 'bg-danger' : inv.payment_status === 'PARTIAL' ? 'bg-warning' : 'bg-secondary';
        return `<tr>
            <td data-label="Invoice #"><div class="cell-content">${esc(inv.invoice_number)}</div></td>
            <td data-label="Client"><div class="cell-content">${esc(inv.clients?.name || '')}</div></td>
            <td data-label="Period"><div class="cell-content">${esc(inv.billing_period || '')}</div></td>
            <td data-label="Amount"><div class="cell-content">${money(inv.total_amount, inv.currency)}</div></td>
            <td data-label="Balance"><div class="cell-content">${money(inv.balance_due, inv.currency)}</div></td>
            <td data-label="Due"><div class="cell-content">${esc(longDate(inv.due_date))}</div></td>
            <td data-label="Status"><div class="cell-content"><span class="badge ${badge}">${esc(label)}</span>${inv.payment_status === 'PARTIAL' ? '<br><small class="ri-muted">short</small>' : ''}${inv.reminders_paused ? '<br><small class="ri-muted">reminders paused</small>' : ''}</div></td>
            <td data-label="Actions"><div class="cell-content ri-actions">
                ${open ? `<button class="btn btn-sm btn-primary" data-inv="pay" data-id="${inv.id}">Record payment</button>` : ''}
                ${inv.payment_status !== 'PAID' ? `<button class="btn btn-sm btn-outline-light" data-inv="correct" data-id="${inv.id}">Correct</button>` : ''}
                <button class="btn btn-sm btn-outline-light" data-inv="history" data-id="${inv.id}">History</button>
                ${open ? `<button class="btn btn-sm btn-outline-light" data-inv="reminders" data-id="${inv.id}" data-paused="${inv.reminders_paused}">${inv.reminders_paused ? 'Resume reminders' : 'Pause reminders'}</button>` : ''}
                <button class="btn btn-sm btn-outline-light" data-inv="pdf" data-id="${inv.id}">PDF</button>
            </div></td></tr>`;
    }).join('');
}

async function loadAll() {
    try {
        [schedules, invoices] = await Promise.all([api('/api/recurring-invoices/schedules'), api('/api/recurring-invoices/invoices')]);
        renderSchedules();
        renderInvoices();
    } catch (error) {
        flash(`Could not load recurring billing: ${esc(error.message)}`, 'err');
    }
}

async function loadLookups() {
    [clients, plans] = await Promise.all([api('/api/clients'), api('/api/service-plans')]);
    $('sf-client').innerHTML = '<option value="">— Select client —</option>' + clients.map(c => `<option value="${c.id}">${esc(c.name)}${c.email ? ` (${esc(c.email)})` : ''}</option>`).join('');
    $('sf-plan').innerHTML = '<option value="">— Custom (no plan) —</option>' + plans.map(p => `<option value="${p.id}">${esc(p.name)} · US$${Number(p.price).toFixed(2)}/${esc(p.billing_cycle || 'monthly')}${p.website_listed ? ' · on website' : p.website_listed === false ? ' · no longer on website' : ''}</option>`).join('');
    plans.forEach(p => ensureServiceOption(p.service_code, p.name));
}

// ---------------------------------------------------------------- schedule form
const form = $('scheduleForm');
const PLAN_CODES = { 'Content Refresh': 'REFRESH', 'Web Maintenance': 'MAINT', 'Hosting Only': 'HOST_PRO', 'Hosting + Domain Management': 'HOST_DOM', 'App Monitoring': 'MONITOR', 'Graphic Design': 'GD', 'Business Automation': 'AUTO_BIZ', 'Industry Automation': 'AUTO_IND' };
function ensureServiceOption(code, name) {
    if (!code || [...form.service_code.options].some(o => o.value === code)) return;
    form.service_code.add(new Option(name, code));
}

function roundHalfUpCents(usd, rate) {
    // Mirrors the server: exact decimal multiply, half-up to the cent.
    const parts = v => { const [w, f = ''] = String(v).trim().split('.'); return { d: BigInt(w + f), s: f.length }; };
    if (!/^\d+(\.\d+)?$/.test(String(usd).trim()) || !/^\d+(\.\d+)?$/.test(String(rate).trim())) return null;
    const a = parts(usd), b = parts(rate); const p = a.d * b.d; const s = a.s + b.s;
    if (s <= 2) return Number(p * 10n ** BigInt(2 - s)) / 100;
    const div = 10n ** BigInt(s - 2); let cents = p / div; if ((p % div) * 2n >= div) cents += 1n;
    return Number(cents) / 100;
}

function syncFormVisibility() {
    const mode = form.amount_mode.value;
    form.querySelectorAll('[data-mode]').forEach(el => { el.hidden = el.dataset.mode !== mode; });
    form.querySelectorAll('[data-due]').forEach(el => { el.hidden = form.due_rule.value !== el.dataset.due; });
    const computed = roundHalfUpCents(form.amount_usd.value, form.manual_fx_rate.value);
    if (mode === 'fixed_jmd' && computed) {
        form.fixed_amount_jmd.value = computed.toFixed(2);
        $('sf-jmd-hint').textContent = `US$${form.amount_usd.value} × ${form.manual_fx_rate.value} = J$${computed.toLocaleString('en-US', { minimumFractionDigits: 2 })} (half-up to the cent)`;
    }
}
['amount_mode', 'due_rule', 'amount_usd', 'manual_fx_rate'].forEach(name => form[name].addEventListener('input', syncFormVisibility));
form.plan_id.addEventListener('change', () => {
    const plan = plans.find(p => p.id === form.plan_id.value);
    if (!plan) return;
    form.amount_usd.value = Number(plan.price).toFixed(2);
    const code = plan.service_code || PLAN_CODES[plan.name];
    if (code) { ensureServiceOption(code, plan.name); form.service_code.value = code; }
    if (['monthly', 'quarterly', 'yearly'].includes(plan.billing_cycle)) form.frequency.value = plan.billing_cycle;
    if (!form.line_description.value) form.line_description.value = `${plan.name} plan`;
    const client = clients.find(c => c.id === form.client_id.value);
    if (!form.label.value || form.label.dataset.auto === 'true') { form.label.value = `${plan.name}${client ? ` – ${client.name}` : ''}`; form.label.dataset.auto = 'true'; }
    syncFormVisibility();
});
form.label.addEventListener('input', () => { form.label.dataset.auto = 'false'; });

function openScheduleForm(schedule = null) {
    form.reset();
    $('scheduleFormError').classList.add('d-none');
    $('scheduleModalTitle').textContent = schedule ? 'Edit recurring schedule' : 'New recurring schedule';
    form.querySelectorAll('[data-edit-only]').forEach(el => { el.hidden = !schedule; });
    form.id.value = schedule?.id || '';
    form.label.dataset.auto = schedule ? 'false' : 'true';
    if (schedule) {
        if (schedule.service_code) ensureServiceOption(schedule.service_code, schedule.service_plans?.name || schedule.service_code);
        for (const name of ['client_id', 'plan_id', 'label', 'line_description', 'service_code', 'billing_email', 'cc_emails', 'payment_method', 'amount_mode', 'amount_usd', 'manual_fx_rate', 'fixed_amount_jmd', 'frequency', 'issue_day', 'due_rule', 'due_days', 'start_date', 'end_date', 'next_run_date', 'payment_instructions', 'notes_template']) {
            if (form[name]) form[name].value = schedule[name] ?? '';
        }
        form.reminders_enabled.checked = schedule.reminders_enabled !== false;
        form.send_receipt_on_payment.checked = schedule.send_receipt_on_payment !== false;
    } else {
        form.start_date.value = jamaicaToday();
    }
    syncFormVisibility();
    openModal('scheduleModal');
}

form.addEventListener('submit', async event => {
    event.preventDefault();
    const data = Object.fromEntries(new FormData(form).entries());
    const id = data.id; delete data.id;
    data.reminders_enabled = form.reminders_enabled.checked;
    data.send_receipt_on_payment = form.send_receipt_on_payment.checked;
    data.issue_day = Number(data.issue_day); data.due_days = Number(data.due_days);
    if (!id) delete data.next_run_date;
    else if (data.next_run_date === (schedules.find(s => s.id === id)?.next_run_date || '')) delete data.next_run_date;
    try {
        await api(id ? `/api/recurring-invoices/schedules/${id}` : '/api/recurring-invoices/schedules', { method: id ? 'PUT' : 'POST', body: data });
        closeModal('scheduleModal');
        flash(id ? 'Schedule saved.' : 'Schedule created (paused). Preview it, then Resume when ready.');
        loadAll();
    } catch (error) {
        $('scheduleFormError').textContent = error.message;
        $('scheduleFormError').classList.remove('d-none');
    }
});

// ---------------------------------------------------------------- schedule actions
function renderPreview(p) {
    const rows = [
        ['Outcome', p.outcome === 'would_create' ? 'Ready — this is what will be created' : p.outcome],
        ['Billing period', p.billingPeriod], ['Scheduled date', p.scheduledDate && longDate(p.scheduledDate)],
        ['Due date', p.dueDate && longDate(p.dueDate)], ['Amount', p.amount],
        ['USD / rate', p.amountUsd ? `US$${p.amountUsd}${p.fxRate ? ` @ ${p.fxRate} (${p.fxRateSource || ''})` : ''}` : null],
        ['Line item', p.lineItem], ['Email to', p.emailTo?.join(', ')], ['CC', p.emailCc?.join(', ')],
        ['Redirected from', p.redirectedFrom?.join(', ')], ['Subject', p.emailSubject], ['Next run after', p.nextRunDateAfter && longDate(p.nextRunDateAfter)],
        ['Additional Notes', p.notes]
    ].filter(([, v]) => v);
    const problems = (p.problems || []).length ? `<div class="ri-alert warn"><strong>Must fix before this can send:</strong><ul class="ri-problems">${p.problems.map(x => `<li>${esc(x)}</li>`).join('')}</ul></div>` : '';
    const warnings = (p.warnings || []).length ? `<div class="ri-alert warn">${p.warnings.map(esc).join('<br>')}</div>` : '';
    $('previewBody').innerHTML = `${problems}${warnings}<dl class="ri-kv">${rows.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join('')}</dl>
        ${p.emailHtml ? '<h4>Email preview</h4><iframe class="ri-preview-frame" sandbox="" title="Invoice email preview"></iframe>' : ''}`;
    const frame = $('previewBody').querySelector('iframe');
    if (frame) frame.srcdoc = p.emailHtml;
}

document.addEventListener('click', async event => {
    const button = event.target.closest('button[data-act], button[data-inv]');
    if (!button) return;
    const id = button.dataset.id;
    const schedule = schedules.find(s => s.id === id);
    try {
        switch (button.dataset.act || button.dataset.inv) {
            case 'edit': openScheduleForm(schedule); break;
            case 'preview': {
                $('previewBody').innerHTML = '<p>Building preview (dry run — nothing is saved or sent)…</p>';
                openModal('previewModal');
                renderPreview(await api(`/api/recurring-invoices/schedules/${id}/preview`, { method: 'POST' }));
                break;
            }
            case 'run': {
                if (!confirm(`Generate and EMAIL the next invoice for "${schedule.label}" now (period starting ${longDate(schedule.next_run_date)})? It will never duplicate a period that is already invoiced.`)) return;
                button.disabled = true;
                const r = await api(`/api/recurring-invoices/schedules/${id}/run-now`, { method: 'POST' });
                flash(r.outcome === 'created'
                    ? `Created ${esc(r.invoiceNumber)} (${esc(r.billingPeriod)}, ${esc(r.amount)}). Email: ${esc(r.email)}.${r.warnings?.length ? `<br>${r.warnings.map(esc).join('<br>')}` : ''}`
                    : `Nothing created: ${esc(r.outcome)}${r.invoiceNumber ? ` (${esc(r.invoiceNumber)})` : ''}.`, r.outcome === 'created' ? 'ok' : 'warn');
                loadAll();
                break;
            }
            case 'pause': case 'resume': case 'cancel': {
                const status = { pause: 'paused', resume: 'active', cancel: 'cancelled' }[button.dataset.act];
                if (status === 'cancelled' && !confirm(`Cancel "${schedule.label}"? No further invoices will be generated. Existing invoices are kept.`)) return;
                await api(`/api/recurring-invoices/schedules/${id}/status`, { method: 'POST', body: { status } });
                flash(`Schedule ${status}.`);
                loadAll();
                break;
            }
            case 'pay': openPaymentForm(invoices.find(i => i.id === id)); break;
            case 'history': openHistory(id); break;
            case 'correct': openCorrectForm(invoices.find(i => i.id === id)); break;
            case 'reminders': {
                await api(`/api/recurring-invoices/invoices/${id}/reminders`, { method: 'POST', body: { paused: button.dataset.paused !== 'true' } });
                loadAll();
                break;
            }
            case 'pdf': {
                const response = await window.apiFetch(`/api/invoices/download/${id}`);
                if (!response.ok) throw new Error('Could not load the PDF');
                window.open(URL.createObjectURL(await response.blob()), '_blank');
                break;
            }
        }
    } catch (error) {
        flash(esc(error.message), 'err');
        button.disabled = false;
    }
});

$('newScheduleBtn').addEventListener('click', () => openScheduleForm());

async function syncPlans({ ifStale = false, announce = true } = {}) {
    try {
        const r = await api('/api/recurring-invoices/website-plans/sync', { method: 'POST', body: { ifStale } });
        const messages = r.messages || [];
        if (announce || messages.length) {
            flash(messages.length
                ? `<strong>Website plans (${esc(r.source)}):</strong><br>${messages.map(esc).join('<br>')}`
                : `Website plans are in sync (${r.matched?.length || 0} plans on ${esc(r.source)}).`, r.priceChanges?.length ? 'warn' : 'ok');
        }
        return r;
    } catch (error) {
        if (announce) flash(`Website plan sync failed: ${esc(error.message)}`, 'err');
        return null;
    }
}
$('syncPlansBtn').addEventListener('click', async () => { await syncPlans(); await loadLookups(); });
$('dryRunBtn').addEventListener('click', async () => {
    flash('Running today\'s job in dry-run mode…', 'ok');
    try {
        const r = await api('/api/recurring-invoices/run', { method: 'POST', body: { dryRun: true } });
        const list = (title, items, fmt) => items.length ? `<strong>${title}</strong><ul class="ri-problems" style="color:inherit">${items.map(i => `<li>${esc(fmt(i))}</li>`).join('')}</ul>` : '';
        flash(`<strong>Dry run for ${esc(r.date)} — nothing was saved or sent.</strong><br>
            ${list('Would create', r.previews, p => `${p.label}: ${p.billingPeriod}, ${p.amount}, due ${p.dueDate}, to ${p.emailTo?.join(', ')}`)}
            ${list('Would send reminders', r.reminders, x => `${x.invoice_number}: ${x.kind} to ${x.to?.join(', ')}`)}
            ${list('Would mark overdue', r.overdue, x => `${x.invoice_number} (due ${x.due_date})`)}
            ${list('Warnings', r.warnings, w => w)}${list('Errors', r.errors, e => e)}
            ${!r.previews.length && !r.reminders.length && !r.overdue.length && !r.warnings.length ? 'Nothing is due today.' : ''}`, r.errors.length ? 'err' : 'ok');
    } catch (error) { flash(esc(error.message), 'err'); }
});

// ---------------------------------------------------------------- corrections
const correctForm = $('correctForm');
function openCorrectForm(invoice) {
    const schedule = schedules.find(s => s.id === invoice.recurring_schedule_id);
    correctForm.reset();
    correctForm.invoice_id.value = invoice.id;
    correctForm.billing_period.value = invoice.billing_period || '';
    correctForm.issue_date.value = String(invoice.issue_date || '').slice(0, 10);
    correctForm.due_date.value = String(invoice.due_date || '').slice(0, 10);
    correctForm.next_run_date.value = schedule?.next_run_date || '';
    $('correctSummary').textContent = `${invoice.invoice_number} · ${invoice.clients?.name || ''} · ${money(invoice.total_amount, invoice.currency)} (amount is not changed)`;
    $('correctResult').classList.add('d-none');
    openModal('correctModal');
}
correctForm.addEventListener('submit', async event => {
    event.preventDefault();
    const data = Object.fromEntries(new FormData(correctForm).entries());
    data.send_email = correctForm.send_email.checked;
    if (!data.next_run_date) delete data.next_run_date;
    const result = $('correctResult');
    const button = correctForm.querySelector('[type="submit"]');
    button.disabled = true;
    try {
        const r = await api(`/api/recurring-invoices/invoices/${data.invoice_id}/correct`, { method: 'POST', body: data });
        const email = r.email;
        result.className = `ri-alert ${!email || email.status === 'sent' ? 'ok' : 'warn'}`;
        result.innerHTML = `Saved: ${esc(r.invoice.billing_period)}, due ${esc(longDate(r.invoice.due_date))}. Next invoice date: ${esc(longDate(r.nextRunDate))}.`
            + (email ? `<br>Corrected email: <strong>${esc(email.status)}</strong>${email.to ? ` to ${esc(email.to.join(', '))}` : ''}${email.error ? ` — ${esc(email.error)}` : ''}` : '');
        loadAll();
    } catch (error) {
        result.className = 'ri-alert err';
        result.textContent = error.message;
    } finally {
        button.disabled = false;
    }
});

// ---------------------------------------------------------------- payments + history
const paymentForm = $('paymentForm');
let paymentInvoice = null;
function openPaymentForm(invoice) {
    paymentInvoice = invoice;
    paymentForm.reset();
    paymentForm.invoice_id.value = invoice.id;
    paymentForm.amount_received.value = Number(invoice.balance_due).toFixed(2);
    paymentForm.date_received.value = jamaicaToday();
    paymentForm.date_received.max = jamaicaToday();
    $('paymentSummary').textContent = `${invoice.invoice_number} · ${invoice.billing_period || ''} · balance ${money(invoice.balance_due, invoice.currency)}`;
    $('paymentResult').classList.add('d-none');
    $('pf-shortfall').classList.add('d-none');
    openModal('paymentModal');
}
paymentForm.amount_received.addEventListener('input', () => {
    const short = Number(paymentInvoice?.balance_due || 0) - Number(paymentForm.amount_received.value || 0);
    const el = $('pf-shortfall');
    el.classList.toggle('d-none', !(short > 0.004));
    el.textContent = short > 0.004 ? `Shortfall of ${money(short, paymentInvoice.currency)} (e.g. wire fees). The invoice will stay PARTIAL and reminders continue for the balance until you decide.` : '';
});
paymentForm.addEventListener('submit', async event => {
    event.preventDefault();
    const data = Object.fromEntries(new FormData(paymentForm).entries());
    data.send_receipt = paymentForm.send_receipt.checked;
    const result = $('paymentResult');
    try {
        const r = await api(`/api/recurring-invoices/invoices/${data.invoice_id}/payments`, { method: 'POST', body: data });
        result.className = `ri-alert ${r.paidInFull ? 'ok' : 'warn'}`;
        result.innerHTML = r.paidInFull
            ? `Marked PAID. ${r.receipt ? `Receipt: ${esc(r.receipt.status)}.` : ''}`
            : `Recorded. Shortfall remaining: <strong>${esc(r.shortfallFormatted)}</strong>. Invoice is PARTIAL.${r.receipt ? ` Receipt: ${esc(r.receipt.status)}.` : ''}`;
        if (r.warnings?.length) result.innerHTML += `<br>${r.warnings.map(esc).join('<br>')}`;
        loadAll();
    } catch (error) {
        result.className = 'ri-alert err';
        result.textContent = error.message;
    }
});

async function openHistory(id) {
    $('historyBody').innerHTML = '<p>Loading…</p>';
    openModal('historyModal');
    try {
        const h = await api(`/api/recurring-invoices/invoices/${id}/history`);
        const inv = h.invoice;
        $('historyTitle').textContent = `History · ${inv.invoice_number}`;
        $('historyBody').innerHTML = `<dl class="ri-kv">
            <dt>Schedule</dt><dd>${esc(h.schedule?.label || '—')}</dd>
            <dt>Billing period</dt><dd>${esc(inv.billing_period || '—')}</dd>
            <dt>Total / paid / balance</dt><dd>${money(inv.total_amount, inv.currency)} / ${money(inv.amount_paid, inv.currency)} / ${money(inv.balance_due, inv.currency)}</dd>
            ${inv.fx_rate ? `<dt>Rate</dt><dd>US$${esc(inv.amount_usd)} @ ${esc(inv.fx_rate)} · ${esc(inv.fx_rate_source || '')}${inv.fx_rate_date ? ` · ${esc(inv.fx_rate_date)}` : ''}${inv.fx_rate_is_fallback ? ' · <strong>last-known fallback</strong>' : ''}</dd>` : ''}
            <dt>Due</dt><dd>${esc(longDate(inv.due_date))} · ${esc(inv.payment_status)}${inv.reminders_paused ? ' · reminders paused' : ''}</dd></dl>
            <h4>Emails &amp; reminders</h4>
            ${h.emails.length ? `<table class="ri-log"><thead><tr><th>Type</th><th>Status</th><th>To</th><th>Attempts</th><th>When</th></tr></thead><tbody>${h.emails.map(e => `<tr><td>${esc(e.kind)}</td><td>${esc(e.status)}${e.last_error ? `<br><small class="ri-muted">${esc(e.last_error)}</small>` : ''}</td><td>${esc([...(e.recipients || []), ...(e.cc || []).map(c => `cc ${c}`)].join(', '))}</td><td>${esc(e.attempts)}</td><td>${esc(new Date(e.sent_at || e.claimed_at).toLocaleString())}</td></tr>`).join('')}</tbody></table>` : '<p class="ri-muted">No emails logged.</p>'}
            <h4 class="mt-3">Payments</h4>
            ${h.payments.length ? `<table class="ri-log"><thead><tr><th>Date</th><th>Amount</th><th>Method</th><th>Reference</th><th>Shortfall</th><th>Notes</th></tr></thead><tbody>${h.payments.map(p => `<tr><td>${esc(longDate(p.payment_date))}</td><td>${money(p.amount, inv.currency)}</td><td>${esc(p.method || '')}</td><td>${esc(p.reference_id || '')}</td><td>${p.shortfall ? money(p.shortfall, inv.currency) : '—'}</td><td>${esc(p.notes || '')}</td></tr>`).join('')}</tbody></table>` : '<p class="ri-muted">No payments recorded.</p>'}`;
    } catch (error) {
        $('historyBody').innerHTML = `<p class="ri-alert err">${esc(error.message)}</p>`;
    }
}

window.ensureSupabaseClient().then(client => client.auth.getSession()).then(async ({ data }) => {
    if (!data?.session) return;
    // Auto-detect plans on the public subscriptions page (new ones appear in the plan picker).
    const sync = await syncPlans({ ifStale: true, announce: false });
    await Promise.all([loadLookups().catch(error => flash(esc(error.message), 'err')), loadAll()]);
    if (sync?.added?.length && !sync.cached) flash(`New website plan(s) detected and added: ${sync.added.map(p => esc(p.name)).join(', ')}.`, 'ok');
    const focus = new URLSearchParams(window.location.search).get('invoice');
    if (focus) openHistory(focus);
});
