// Reconcile invoices with the ledger.
//   node scripts/repair_invoice_ledger.js           → audit only (exit 2 if anything is out of sync)
//   node scripts/repair_invoice_ledger.js --apply   → post the adjusting journals
require('dotenv').config();
const supabase = require('../src/db');
const { defaultLedgerSync } = require('../src/services/invoiceLedgerSync');

async function main() {
    const { data: company, error } = await supabase.from('companies').select('id, name').limit(1).single();
    if (error || !company) throw error || new Error('No company is configured');
    const apply = process.argv.includes('--apply');
    const result = apply
        ? await defaultLedgerSync().sync(company.id)
        : await defaultLedgerSync().audit(company.id);
    console.log(JSON.stringify({ company: company.name, mode: apply ? 'sync' : 'audit', ...result }, null, 2));
    if (!apply && result.outOfSyncCount > 0) process.exitCode = 2;
    if (apply && result.errors.length) process.exitCode = 1;
}

main().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
});
