// Email + notes templates for recurring invoices, reminders and receipts.
// Tone: professional and polite. No late fees are mentioned or charged.

const { formatCurrency } = require('../invoiceStateService');

const DEFAULT_NOTES_TEMPLATES = {
    wire: [
        'Billing period: {billing_period}.',
        'Amount due: {amount}{usd_equivalent} by {due_date}.',
        'Payment method: bank wire transfer, using the wire instructions below. Bank and wire fees are the sender\'s responsibility, so the net amount we receive should equal the invoice amount of {amount}.',
        'Please use {invoice_number} as the payment reference and email proof of payment to {proof_email}.',
        '',
        '{payment_instructions}'
    ].join('\n'),
    cash: [
        'Billing period: {billing_period}.',
        'Amount due: {amount}{usd_equivalent} by {due_date}.',
        'Payment method: cash. Please quote {invoice_number} when paying; a receipt will be issued once payment is received.',
        '',
        '{payment_instructions}'
    ].join('\n')
};

const METHOD_LABELS = { wire: 'Bank wire transfer', cash: 'Cash' };

function escapeHtml(value) {
    return String(value ?? '').replace(/[&<>'"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' }[c]));
}

function oneLine(value) {
    return String(value ?? '').replace(/[\r\n]+/g, ' ').trim();
}

function formatLongDate(iso) {
    if (!iso) return 'N/A';
    return new Date(`${String(iso).slice(0, 10)}T12:00:00Z`).toLocaleDateString('en-US', {
        year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC'
    });
}

function formatRate(rate) {
    return rate ? Number(rate).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 4 }) : '';
}

/** Values available to notes templates and emails. */
function buildPlaceholders({ invoice, schedule, client, instructions, proofEmail }) {
    const currency = invoice.currency || 'JMD';
    const amount = formatCurrency(Number(invoice.total_amount || 0), currency);
    const usd = invoice.amount_usd ? formatCurrency(Number(invoice.amount_usd), 'USD') : '';
    const rate = formatRate(invoice.fx_rate);
    const usdEquivalent = currency === 'JMD' && usd
        ? ` (equivalent to ${usd}${rate ? ` at US$1 = J$${rate}` : ''})`
        : '';
    return {
        invoice_number: invoice.invoice_number || '',
        amount,
        amount_jmd: currency === 'JMD' ? amount : '',
        amount_usd: usd,
        rate,
        usd_equivalent: usdEquivalent,
        due_date: formatLongDate(invoice.due_date),
        month: invoice.billing_period || '',
        billing_period: invoice.billing_period || '',
        client_name: client?.name || '',
        service: schedule?.label || '',
        payment_method: METHOD_LABELS[schedule?.payment_method] || 'Bank wire transfer',
        payment_instructions: instructions || '',
        proof_email: proofEmail || ''
    };
}

function fillTemplate(template, values) {
    return String(template || '').replace(/\{([a-z_]+)\}/g, (match, key) =>
        Object.prototype.hasOwnProperty.call(values, key) ? String(values[key]) : match
    ).replace(/\n{3,}/g, '\n\n').trim();
}

function renderNotes({ invoice, schedule, client, instructions, proofEmail }) {
    const template = schedule.notes_template || DEFAULT_NOTES_TEMPLATES[schedule.payment_method] || DEFAULT_NOTES_TEMPLATES.wire;
    return fillTemplate(template, buildPlaceholders({ invoice, schedule, client, instructions, proofEmail }));
}

function shell({ title, preheader, accent = '#0b2447', body }) {
    return `<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"><title>${escapeHtml(title)}</title></head>
<body style="margin:0;padding:0;background:#f3f5f8;font-family:Inter,Arial,sans-serif;color:#172033;">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;">${escapeHtml(preheader)}</div>
<table width="100%" cellpadding="0" cellspacing="0" style="padding:32px 14px;background:#f3f5f8;"><tr><td align="center">
<table width="620" cellpadding="0" cellspacing="0" style="width:100%;max-width:620px;background:#fff;border-radius:16px;overflow:hidden;box-shadow:0 12px 36px rgba(15,23,42,.08);">
<tr><td style="padding:28px 36px;background:${accent};color:#fff;">
<div style="font-size:12px;letter-spacing:1.6px;text-transform:uppercase;opacity:.8;">iCreate Solutions &amp; Services</div>
<h1 style="margin:8px 0 0;font-size:24px;line-height:1.3;">${escapeHtml(title)}</h1></td></tr>
<tr><td style="padding:28px 36px;font-size:15px;line-height:1.65;">${body}</td></tr>
<tr><td style="padding:18px 36px;background:#0b1220;color:#a9b6c8;text-align:center;font-size:12px;">iCreate Solutions &amp; Services · icreatesolutionsandservices.com</td></tr>
</table></td></tr></table></body></html>`;
}

function summaryTable(rows) {
    return `<table width="100%" cellpadding="0" cellspacing="0" style="margin:18px 0;border:1px solid #e4e8ef;border-radius:12px;background:#f8fafc;">
${rows.filter(Boolean).map(([label, value, strong]) => `<tr><td style="padding:10px 16px;color:#667085;font-size:14px;">${escapeHtml(label)}</td><td style="padding:10px 16px;text-align:right;font-size:14px;font-weight:${strong ? 800 : 600};">${escapeHtml(value)}</td></tr>`).join('\n')}
</table>`;
}

function instructionsBlock(method, instructions, invoiceNumber) {
    const heading = method === 'cash' ? 'How to pay (cash)' : 'Wire instructions';
    const body = instructions
        ? `<pre style="margin:0;white-space:pre-wrap;font-family:inherit;font-size:14px;">${escapeHtml(instructions)}</pre>`
        : '<p style="margin:0;">Please reply to this email for payment instructions.</p>';
    return `<div style="margin:18px 0;padding:16px 18px;border-left:4px solid #2563eb;background:#eff6ff;border-radius:8px;">
<div style="font-weight:800;margin-bottom:6px;">${heading}</div>${body}
<p style="margin:10px 0 0;font-size:14px;"><strong>Payment reference:</strong> ${escapeHtml(invoiceNumber)}</p></div>`;
}

function amountRows(invoice) {
    const currency = invoice.currency || 'JMD';
    const rows = [['Amount due', formatCurrency(Number(invoice.balance_due ?? invoice.total_amount ?? 0), currency), true]];
    if (Number(invoice.amount_paid || 0) > 0) {
        rows.unshift(['Invoice total', formatCurrency(Number(invoice.total_amount || 0), currency)]);
        rows.splice(1, 0, ['Received so far', formatCurrency(Number(invoice.amount_paid), currency)]);
    }
    if (currency === 'JMD' && invoice.amount_usd) {
        rows.push(['USD equivalent', `${formatCurrency(Number(invoice.amount_usd), 'USD')}${invoice.fx_rate ? ` @ ${formatRate(invoice.fx_rate)}` : ''}`]);
    }
    return rows;
}

function invoiceEmail({ invoice, schedule, client, instructions, proofEmail, correction = null }) {
    const serviceName = schedule.label.replace(/\s*\(PLACEHOLDER.*\)$/i, '');
    const subject = oneLine(`${correction ? 'Corrected invoice' : 'Invoice'} ${invoice.invoice_number} – ${serviceName} – due ${formatLongDate(invoice.due_date)}`);
    const correctionHtml = correction
        ? `<p style="margin:0 0 12px;padding:10px 12px;border-left:4px solid #f59e0b;background:#fffbeb;"><strong>Correction:</strong> ${escapeHtml(correction.reason || 'Please use this invoice in place of the one sent earlier.')} Please disregard the earlier email.</p>`
        : '';
    const method = schedule.payment_method;
    const feeLine = method === 'wire'
        ? '<p style="margin:0 0 12px;">Bank and wire fees are the sender\'s responsibility, so the net amount received should equal the invoice amount.</p>'
        : '';
    const proofLine = method === 'wire' && proofEmail
        ? `<p style="margin:0 0 12px;">Once sent, please email proof of payment to <a href="mailto:${escapeHtml(proofEmail)}">${escapeHtml(proofEmail)}</a>.</p>`
        : '';
    const html = shell({
        title: `Invoice ${invoice.invoice_number}`,
        preheader: `${formatCurrency(Number(invoice.total_amount), invoice.currency)} for ${invoice.billing_period}, due ${formatLongDate(invoice.due_date)}.`,
        body: `<p style="margin:0 0 12px;">Hello ${escapeHtml(client.name)},</p>
${correctionHtml}<p style="margin:0 0 12px;">Thank you for your continued business. Your ${escapeHtml(serviceName)} invoice for <strong>${escapeHtml(invoice.billing_period)}</strong> is attached.</p>
${summaryTable([
    ['Invoice number', invoice.invoice_number],
    ['Billing period', invoice.billing_period],
    ...amountRows(invoice),
    ['Due date', formatLongDate(invoice.due_date)],
    ['Payment method', METHOD_LABELS[method]]
])}
${instructionsBlock(method, instructions, invoice.invoice_number)}
${feeLine}${proofLine}
<p style="margin:0;">If you have any questions, simply reply to this email.</p>`
    });
    const text = [
        `Hello ${client.name},`, '',
        ...(correction ? [`Correction: ${correction.reason || 'Please use this invoice in place of the one sent earlier.'} Please disregard the earlier email.`, ''] : []),
        `Your ${serviceName} invoice for ${invoice.billing_period} is attached.`, '',
        `Invoice number: ${invoice.invoice_number}`,
        ...amountRows(invoice).map(([l, v]) => `${l}: ${v}`),
        `Due date: ${formatLongDate(invoice.due_date)}`,
        `Payment method: ${METHOD_LABELS[method]}`,
        `Payment reference: ${invoice.invoice_number}`, '',
        instructions || 'Reply to this email for payment instructions.', '',
        method === 'wire' ? 'Bank and wire fees are the sender\'s responsibility, so the net amount received should equal the invoice amount.' : '',
        method === 'wire' && proofEmail ? `Please email proof of payment to ${proofEmail}.` : '',
        '', 'iCreate Solutions & Services'
    ].filter((line, i, all) => line !== '' || all[i - 1] !== '').join('\n');
    return { subject, html, text };
}

function reminderEmail({ invoice, schedule, client, instructions, proofEmail, reminder }) {
    const due = formatLongDate(invoice.due_date);
    const balance = formatCurrency(Number(invoice.balance_due ?? invoice.total_amount ?? 0), invoice.currency || 'JMD');
    const number = invoice.invoice_number;
    let subject, title, intro, accent = '#0b2447';
    if (reminder.stage === 'upcoming') {
        subject = `Friendly reminder: invoice ${number} is due ${due}`;
        title = 'Upcoming payment reminder';
        intro = `This is a friendly reminder that invoice <strong>${escapeHtml(number)}</strong> for ${escapeHtml(invoice.billing_period)} is due on <strong>${escapeHtml(due)}</strong>.`;
    } else if (reminder.stage === 'due') {
        subject = `Invoice ${number} is due today`;
        title = 'Payment due today';
        intro = `Invoice <strong>${escapeHtml(number)}</strong> for ${escapeHtml(invoice.billing_period)} is due today.`;
    } else if (!reminder.firm) {
        subject = `Overdue: invoice ${number} (${reminder.daysOverdue} days past due)`;
        title = 'Payment overdue';
        accent = '#7a4b00';
        intro = `Our records show that invoice <strong>${escapeHtml(number)}</strong>, due on ${escapeHtml(due)}, is now <strong>${reminder.daysOverdue} days</strong> past due. If you have already sent payment, thank you, and please disregard this notice or reply with your proof of payment.`;
    } else {
        subject = `Second notice: invoice ${number} is ${reminder.daysOverdue} days overdue`;
        title = 'Overdue payment notice';
        accent = '#7a271a';
        intro = `Invoice <strong>${escapeHtml(number)}</strong>, due on ${escapeHtml(due)}, remains unpaid and is now <strong>${reminder.daysOverdue} days</strong> past due. We would appreciate payment at your earliest convenience. If there is an issue with this invoice or you need to discuss arrangements, please reply and we will be happy to help.`;
    }
    const proof = schedule.payment_method === 'wire' && proofEmail
        ? `<p style="margin:0 0 12px;">After sending the wire, please email proof of payment to <a href="mailto:${escapeHtml(proofEmail)}">${escapeHtml(proofEmail)}</a>.</p>`
        : '';
    const html = shell({
        title, accent,
        preheader: `${balance} on invoice ${number}, due ${due}.`,
        body: `<p style="margin:0 0 12px;">Hello ${escapeHtml(client.name)},</p>
<p style="margin:0 0 12px;">${intro}</p>
${summaryTable([
    ['Invoice number', number],
    ['Billing period', invoice.billing_period],
    ...amountRows(invoice),
    ['Due date', due],
    reminder.daysOverdue > 0 ? ['Days overdue', String(reminder.daysOverdue)] : null
])}
${instructionsBlock(schedule.payment_method, instructions, number)}
${proof}
<p style="margin:0;">Thank you for your business.</p>`
    });
    const text = [
        `Hello ${client.name},`, '',
        intro.replace(/<[^>]+>/g, ''), '',
        `Invoice number: ${number}`,
        `Amount due: ${balance}`,
        `Due date: ${due}`,
        reminder.daysOverdue > 0 ? `Days overdue: ${reminder.daysOverdue}` : '',
        `Payment reference: ${number}`, '',
        instructions || '', '',
        'iCreate Solutions & Services'
    ].filter(Boolean).join('\n');
    return { subject: oneLine(subject), html, text };
}

function receiptEmail({ invoice, client, payment }) {
    const currency = invoice.currency || 'JMD';
    const paidInFull = String(invoice.payment_status).toUpperCase() === 'PAID';
    const subject = paidInFull
        ? `Payment received – thank you (invoice ${invoice.invoice_number})`
        : `Partial payment received for invoice ${invoice.invoice_number}`;
    const rows = [
        ['Invoice number', invoice.invoice_number],
        ['Billing period', invoice.billing_period],
        ['Amount received', formatCurrency(Number(payment.amount), currency), true],
        ['Date received', formatLongDate(payment.payment_date)],
        payment.reference_id ? ['Reference', payment.reference_id] : null,
        ['Invoice total', formatCurrency(Number(invoice.total_amount), currency)],
        ['Balance remaining', formatCurrency(Number(invoice.balance_due || 0), currency)]
    ];
    const html = shell({
        title: paidInFull ? 'Payment received – thank you' : 'Partial payment received',
        accent: '#0f5132',
        preheader: `We received ${formatCurrency(Number(payment.amount), currency)} for invoice ${invoice.invoice_number}.`,
        body: `<p style="margin:0 0 12px;">Hello ${escapeHtml(client.name)},</p>
<p style="margin:0 0 12px;">Thank you, we have received your payment for invoice <strong>${escapeHtml(invoice.invoice_number)}</strong>.${paidInFull ? ' The invoice is now paid in full.' : ' A balance remains on this invoice.'} Your receipt is attached.</p>
${summaryTable(rows)}
<p style="margin:0;">We appreciate your business.</p>`
    });
    const text = [`Hello ${client.name},`, '', `Thank you, we have received your payment for invoice ${invoice.invoice_number}.`,
        ...rows.filter(Boolean).map(([l, v]) => `${l}: ${v}`), '', 'iCreate Solutions & Services'].join('\n');
    return { subject: oneLine(subject), html, text };
}

function adminSummaryEmail(report) {
    const lines = [];
    const push = (label, items, fmt) => { if (items.length) { lines.push(`<h3 style="margin:18px 0 6px;font-size:15px;">${escapeHtml(label)}</h3><ul style="margin:0;padding-left:18px;">${items.map(i => `<li>${escapeHtml(fmt(i))}</li>`).join('')}</ul>`); } };
    push('Invoices created', report.created, i => `${i.invoice_number} · ${i.client} · ${i.amount} · due ${i.due_date} · ${i.billing_period}${i.email ? ` · email ${i.email}` : ''}`);
    push('Reminders sent', report.reminders, i => `${i.invoice_number} · ${i.kind} · ${i.status}`);
    push('Marked overdue', report.overdue, i => `${i.invoice_number} (due ${i.due_date})`);
    push('Needs your attention', report.warnings, w => w);
    push('Errors', report.errors, e => e);
    const subject = `[Recurring billing] ${report.created.length} invoice(s), ${report.reminders.length} reminder(s)${report.warnings.length || report.errors.length ? ' – action needed' : ''} – ${report.date}`;
    const html = shell({
        title: 'Recurring billing run',
        preheader: subject,
        body: `<p style="margin:0;">Run date (Jamaica): <strong>${escapeHtml(report.date)}</strong>${report.dryRun ? ' · DRY RUN (nothing written or sent)' : ''}</p>${lines.join('') || '<p>No activity.</p>'}`
    });
    return { subject: oneLine(subject), html };
}

module.exports = {
    DEFAULT_NOTES_TEMPLATES,
    METHOD_LABELS,
    escapeHtml,
    formatLongDate,
    buildPlaceholders,
    fillTemplate,
    renderNotes,
    invoiceEmail,
    reminderEmail,
    receiptEmail,
    adminSummaryEmail
};
