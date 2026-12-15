// Shared invoice numbering (INV-ICSS-###), used by the manual invoice form and
// the recurring invoice job so both draw from the same sequence.

function highestInvoiceSequence(invoiceNumbers = []) {
    let maxSeq = 0;
    for (const value of invoiceNumbers) {
        for (const part of String(value || '').split('-')) {
            if (/^\d+$/.test(part)) maxSeq = Math.max(maxSeq, parseInt(part, 10));
        }
    }
    return maxSeq;
}

function formatInvoiceNumber(sequence) {
    return `INV-ICSS-${String(sequence).padStart(3, '0')}`;
}

async function getNextInvoiceNumber(supabase) {
    const { data: allInvoices, error } = await supabase
        .from('invoices')
        .select('invoice_number')
        .ilike('invoice_number', 'INV-ICSS-%');
    if (error) console.error('Error fetching invoices for numbering:', error);

    let nextSeq = highestInvoiceSequence((allInvoices || []).map(inv => inv.invoice_number)) + 1;
    const { data: sequenceValue, error: sequenceError } = await supabase.rpc('get_next_invoice_sequence');
    if (!sequenceError && Number.isFinite(Number(sequenceValue))) {
        nextSeq = Number(sequenceValue);
    } else if (sequenceError) {
        console.warn(`Invoice sequence RPC unavailable; using compatibility fallback: ${sequenceError.message}`);
    }
    return formatInvoiceNumber(nextSeq);
}

module.exports = { highestInvoiceSequence, formatInvoiceNumber, getNextInvoiceNumber };
