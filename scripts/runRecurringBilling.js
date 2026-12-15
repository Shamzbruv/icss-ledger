#!/usr/bin/env node
// Daily recurring billing job: generate due invoices, retry failed deliveries,
// mark overdue invoices, send payment reminders, email the admin a summary.
//
//   node scripts/runRecurringBilling.js            # real run
//   node scripts/runRecurringBilling.js --dry-run  # log only: no DB writes, no email
//
// Used by the Railway cron service (railway.cron.toml). Safe to run repeatedly.
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

async function main() {
    const dryRun = process.argv.includes('--dry-run') || process.env.RECURRING_BILLING_DRY_RUN === 'true';
    const supabase = require('../src/db');
    const { createDefaultRecurringBilling } = require('../src/services/recurringBilling');
    const report = await createDefaultRecurringBilling(supabase).runDaily({ dryRun });
    console.log(JSON.stringify(report, null, 2));
    process.exit(report.errors.length ? 1 : 0);
}

main().catch(error => {
    console.error('[RECURRING] Job crashed:', error);
    process.exit(1);
});
