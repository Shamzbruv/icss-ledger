// Wires the recurring billing engine to the app's real Supabase client, PDF
// generator and Resend email sender (the same ones manual invoices use).

const { createRecurringBillingService } = require('./service');
const { createSupabaseRepo } = require('./repo');

function createDefaultRecurringBilling(supabase, overrides = {}) {
    const { generateInvoicePDF } = require('../pdfService');
    const { sendInvoiceEmail } = require('../emailService');
    const { generateReferenceCode } = require('../referenceService');
    return createRecurringBillingService({
        repo: createSupabaseRepo(supabase),
        generateInvoicePDF,
        sendInvoiceEmail,
        // Reminders: same Resend sender, no attachment, CC supported; throws on failure.
        sendEmail: async (to, subject, html, cc, text) => {
            await sendInvoiceEmail(to, subject, text || subject, html, null, null, null, cc && cc.length ? cc : null);
            return true;
        },
        generateReferenceCode,
        ...overrides
    });
}

module.exports = { createDefaultRecurringBilling };
