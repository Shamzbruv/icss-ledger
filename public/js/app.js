function formatDateInputValue(date) {
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, '0');
    const day = String(date.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
}

function addMonthsClamped(date, months) {
    const target = new Date(date.getFullYear(), date.getMonth() + months, 1);
    const lastDay = new Date(target.getFullYear(), target.getMonth() + 1, 0).getDate();
    target.setDate(Math.min(date.getDate(), lastDay));
    return target;
}

function setDefaultInvoiceDates() {
    const today = new Date();
    const dueDate = new Date(today);
    dueDate.setDate(today.getDate() + 30);

    const dueDateInput = document.getElementById('dueDate');
    if (dueDateInput) dueDateInput.value = formatDateInputValue(dueDate);

    const renewalDateInput = document.getElementById('renewalDate');
    if (renewalDateInput) renewalDateInput.value = formatDateInputValue(addMonthsClamped(today, 1));
}

let editingInvoiceId = null;

function formatInvoiceMoney(amount, currency = 'JMD') {
    const normalized = String(currency || 'JMD').toUpperCase() === 'USD' ? 'USD' : 'JMD';
    return new Intl.NumberFormat(normalized === 'USD' ? 'en-US' : 'en-JM', {
        style: 'currency', currency: normalized, currencyDisplay: 'code'
    }).format(Number(amount || 0));
}

function escapeInvoiceHtml(value) {
    return String(value ?? '').replace(/[&<>"']/g, character => ({
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[character]));
}

document.addEventListener('DOMContentLoaded', async () => {
    // 1. Auto-set dates
    setDefaultInvoiceDates();

    // 2. Fetch Clients (+ website subscription plans for Service Type)
    await Promise.all([loadClients(), loadServicePlanOptions()]);

    // 4. Load Dashboard
    await loadInvoices();
    await fetchPreviewState();
});

// --- TOGGLES ---
// Expose functions to global scope for HTML onclick events
window.toggleClientMode = function () {
    const isNew = document.getElementById('clientNew').checked;
    const existing = document.getElementById('existingClientSection');
    const newClient = document.getElementById('newClientSection');

    if (isNew) {
        existing.classList.add('d-none');
        newClient.classList.remove('d-none');
    } else {
        existing.classList.remove('d-none');
        newClient.classList.add('d-none');
    }
};

window.toggleSubscription = function () {
    if (!document.getElementById('isSubscription')) return;
    const isSub = document.getElementById('isSubscription')?.checked || false;
    const fields = document.getElementById('subscriptionFields');
    const dueDateContainer = document.getElementById('dueDateContainer');
    const dueDateInput = document.getElementById('dueDate');
    const renewalDateInput = document.getElementById('renewalDate');

    if (isSub) {
        fields.classList.remove('d-none');
        fields.classList.add('d-block');

        if (dueDateContainer) dueDateContainer.classList.add('d-none');
        if (dueDateInput) dueDateInput.required = false;

        // Auto-set renewal date to Today + 1 Month (matching backend logic)
        if (renewalDateInput) {
            const now = new Date();
            renewalDateInput.value = formatDateInputValue(addMonthsClamped(now, 1));
        }

    } else {
        fields.classList.add('d-none');
        fields.classList.remove('d-block');

        if (dueDateContainer) dueDateContainer.classList.remove('d-none');
        if (dueDateInput) dueDateInput.required = true;
    }
};

window.togglePercentage = function () {
    const type = document.getElementById('paymentType').value;
    const container = document.getElementById('pctContainer');

    if (container) {
        if (type === 'PARTIAL') {
            container.classList.remove('d-none');
            document.getElementById('paymentPercentage').value = 50;
        } else {
            container.classList.add('d-none');
            document.getElementById('paymentPercentage').value = 100;
        }
    }
};

window.togglePaymentStatus = function () {
    const status = document.getElementById('paymentStatus').value;
    const isSub = false;

    // Elements
    const depositFields = document.getElementById('depositFields');
    const partialFields = document.getElementById('partialFields');
    const paidFields = document.getElementById('paidFields');
    const dueDateContainer = document.getElementById('dueDateContainer');
    const pctContainer = document.getElementById('pctContainer');

    // Default: hide everything
    depositFields.classList.add('d-none');
    partialFields.classList.add('d-none');
    paidFields.classList.add('d-none');

    if (status === 'DEPOSIT') {
        depositFields.classList.remove('d-none');
        if (pctContainer) pctContainer.classList.add('d-none');
    } else if (status === 'PARTIAL') {
        partialFields.classList.remove('d-none');
    } else if (status === 'PAID') {
        paidFields.classList.remove('d-none');
        // Auto-set Date Paid to today
        document.getElementById('paidAt').value = formatDateInputValue(new Date());
        // Hide Due Date if Paid
        if (dueDateContainer) dueDateContainer.classList.add('d-none');
    }

    // Re-show Due Date if not Paid and not Subscription
    if (status !== 'PAID' && !isSub) {
        if (dueDateContainer) dueDateContainer.classList.remove('d-none');
    }
};

// --- ITEM MANAGEMENT ---
window.addItem = function () {
    const div = document.createElement('div');
    div.className = 'item-row fade-in';
    div.innerHTML = `
        <input type="text" placeholder="Description of service or item" class="item-desc" required>
        <input type="number" placeholder="Qty" class="item-qty" value="1" required>
        <input type="number" placeholder="Price" class="item-price" step="0.01" required>
        <button type="button" class="remove-btn" onclick="removeItem(this)">✕</button>
    `;
    document.getElementById('itemsContainer').appendChild(div);
    schedulePreviewRefresh();
};

window.removeItem = function (btn) {
    const row = btn.parentElement;
    // Check if it's the only one
    if (document.querySelectorAll('.item-row').length > 1) {
        row.remove();
        schedulePreviewRefresh();
    } else {
        if (typeof showAlert === 'function') showAlert("You need at least one item.", 'info');
        else alert("You need at least one item.");
    }
};



// Enable/Disable Delete Button based on selection
document.addEventListener('DOMContentLoaded', () => {
    const clientSelect = document.getElementById('clientId');
    const deleteBtn = document.getElementById('deleteClientBtn');

    if (clientSelect && deleteBtn) {
        clientSelect.addEventListener('change', () => {
            if (clientSelect.value) {
                deleteBtn.disabled = false;
            } else {
                deleteBtn.disabled = true;
            }
        });
    }
});

window.deleteClient = async function () {
    const clientSelect = document.getElementById('clientId');
    const clientId = clientSelect.value;
    const clientName = clientSelect.options[clientSelect.selectedIndex].text;

    if (!clientId) {
        if (typeof showAlert === 'function') showAlert('Please select a client to delete.', 'error');
        else alert('Please select a client to delete.');
        return;
    }

    // Custom Confirmation (using window.confirm for now, or could use the custom modal if preferred)
    // The user requested "always have the option to delete", let's use a standard verify first.
    // If the user has a custom confirm modal (showConfirm), we should use that if available.
    // Checking previous context, user was implementing `showConfirm`.
    // Let's check if `showConfirm` is available in global scope (it might be in layout.js or index.html scripts).
    // Based on `client-care.html` reading, `showConfirm` is likely available or we can fallback.

    let confirmed = false;
    if (typeof showConfirm === 'function') {
        confirmed = await showConfirm(`Are you sure you want to delete ${clientName}?\n\nWARNING: This will permanently delete ALL invoices, services, and history for this client.`, 'danger', 'Delete Client');
    } else {
        confirmed = confirm(`Are you sure you want to delete ${clientName}?\n\nWARNING: This will permanently delete ALL invoices, services, and history for this client.`);
    }

    if (!confirmed) return;

    try {
        const deleteBtn = document.getElementById('deleteClientBtn');
        deleteBtn.disabled = true;
        deleteBtn.innerHTML = '⏳';

        const res = await apiFetch(`/api/clients/${clientId}`, {
            method: 'DELETE'
        });

        const data = await res.json();

        if (res.ok) {
            if (typeof showAlert === 'function') await showAlert('Client deleted successfully.', 'success');
            else alert('Client deleted successfully.');
            // Refresh
            await loadClients();
            // Reset invoice table if it was showing that client's invoices? 
            // The dashboard shows all invoices, but maybe we should reload that too.
            await loadInvoices();
        } else {
            if (typeof showAlert === 'function') showAlert('Error deleting client: ' + (data.error || 'Unknown error'), 'error');
            else alert('Error deleting client: ' + (data.error || 'Unknown error'));
        }
    } catch (err) {
        console.error(err);
        if (typeof showAlert === 'function') showAlert('Failed to delete client.', 'error');
        else alert('Failed to delete client.');
    } finally {
        const deleteBtn = document.getElementById('deleteClientBtn');
        if (deleteBtn) {
            deleteBtn.innerHTML = '🗑️';
            deleteBtn.disabled = true; // Selection is gone/reset
        }
    }
};

async function loadInvoices() {
    try {
        const tbody = document.getElementById('invoiceTableBody');
        if (tbody) {
            tbody.innerHTML = '<tr><td colspan="8">Loading...</td></tr>';
            const response = await apiFetch('/api/invoices');
            if (response.ok) {
                const invoices = await response.json();
                if (invoices.length === 0) {
                    tbody.innerHTML = '<tr><td colspan="8">No recent invoices found.</td></tr>';
                } else {
                    tbody.innerHTML = '';
                    invoices.forEach(inv => {
                        const clientName = inv.clients ? inv.clients.name : 'Unknown';

                        // New Status Badge Logic
                        const status = inv.payment_status || (inv.status === 'paid' ? 'PAID' : 'UNPAID');
                        let badgeClass = 'bg-secondary';
                        if (status === 'PAID') badgeClass = 'bg-success';
                        if (status === 'DEPOSIT') badgeClass = 'bg-secondary'; // Fallback badge
                        if (status === 'PARTIAL') badgeClass = 'bg-warning';
                        if (status === 'UNPAID') badgeClass = 'bg-danger';
                        const canDelete = Number(inv.amount_paid || 0) <= 0;
                        const balance = inv.balance_due !== null && inv.balance_due !== undefined
                            ? Number(inv.balance_due)
                            : (inv.remaining_amount !== null && inv.remaining_amount !== undefined
                                ? Number(inv.remaining_amount)
                                : Math.max(0, Number(inv.total_amount || 0) - Number(inv.amount_paid || 0)));
                        const hasOutstandingBalance = Number.isFinite(balance) && balance > 0 && status !== 'PAID';

                        const row = document.createElement('tr');
                        row.innerHTML = `
                            <td data-label="Invoice #"><div class="cell-content">${escapeInvoiceHtml(inv.invoice_number)}${inv.recurring_schedule_id ? `<br><a href="/recurring-invoices?invoice=${encodeURIComponent(inv.id)}" class="badge bg-secondary" title="Generated by a recurring schedule – view reminder history">Recurring · ${escapeInvoiceHtml(inv.billing_period || '')}</a>` : ''}</div></td>
                            <td data-label="Client"><div class="cell-content">${escapeInvoiceHtml(clientName)}</div></td>
                            <td data-label="Date Issued"><div class="cell-content">${new Date(inv.issue_date).toLocaleDateString()}</div></td>
                            <td data-label="Currency"><div class="cell-content"><span class="currency-pill">${escapeInvoiceHtml(inv.currency || 'JMD')}</span></div></td>
                            <td data-label="Amount"><div class="cell-content">${formatInvoiceMoney(inv.total_amount, inv.currency)}</div></td>
                            <td data-label="Balance"><div class="cell-content">${formatInvoiceMoney(balance, inv.currency)}</div></td>
                            <td data-label="Status"><div class="cell-content"><span class="badge ${badgeClass}">${escapeInvoiceHtml(status)}</span></div></td>
                            <td data-label="Actions">
                                <div class="cell-content d-flex gap-2">
                                    <button class="btn btn-sm btn-outline-light" onclick="viewPDF('${inv.id}')" title="View PDF">View PDF</button>
                                    <button class="btn btn-sm btn-outline-light" onclick="resendInvoiceEmail('${inv.id}')" title="Resend Email">Resend</button>
                                    <button class="btn btn-sm btn-outline-light" onclick="editInvoice('${inv.id}')" title="Edit Invoice">Edit</button>
                                    <button class="btn btn-sm btn-primary" onclick="updateStatusInvoice('${inv.id}', '${status}')">Update</button>
                                    ${hasOutstandingBalance
                                        ? `<button class="btn btn-sm btn-warning" onclick="sendDelinquencyAlert('${inv.id}')" title="Send an outstanding balance notice">Balance Alert</button>`
                                        : '<button class="btn btn-sm btn-outline-light" disabled title="No outstanding balance">Paid in Full</button>'}
                                    ${canDelete
                                        ? `<button class="btn btn-sm btn-outline-danger" onclick="deleteInvoice('${inv.id}', '${inv.invoice_number}')" title="Delete Invoice">Delete</button>`
                                        : '<button class="btn btn-sm btn-outline-danger" disabled title="Paid invoices must be corrected, not deleted">Delete</button>'}
                                </div>
                            </td>
                         `;
                        tbody.appendChild(row);
                    });
                }
            } else {
                tbody.innerHTML = '<tr><td colspan="8">Error loading invoices. Server might be restarting?</td></tr>';
            }
        }
    } catch (e) {
        console.error('Error fetching invoices', e);
    }
}

async function loadServicePlanOptions() {
    const select = document.getElementById('serviceCode');
    if (!select) return;
    try {
        const response = await apiFetch('/api/service-plans');
        if (!response.ok) return;
        const plans = await response.json();
        for (const plan of plans) {
            if (plan.service_code && plan.website_listed !== false && ![...select.options].some(o => o.value === plan.service_code)) {
                select.add(new Option(plan.name, plan.service_code));
            }
        }
    } catch (e) {
        console.error('Error loading service plans', e);
    }
}

async function loadClients() {
    try {
        const clientSelect = document.getElementById('clientId');
        if (clientSelect) {
            clientSelect.innerHTML = '<option value="">Loading...</option>';
            const response = await apiFetch('/api/clients');
            if (response.ok) {
                const clients = await response.json();
                clientSelect.innerHTML = '<option value="">-- Select Client --</option>';
                clients.forEach(client => {
                    const opt = document.createElement('option');
                    opt.value = client.id;
                    opt.dataset.clientName = client.name;
                    opt.innerText = `${client.name} (${client.email})`;
                    clientSelect.appendChild(opt);
                });
            } else {
                clientSelect.innerHTML = '<option value="">Error loading clients</option>';
            }
        }
    } catch (e) {
        console.error('Error fetching clients', e);
    }
}

window.editInvoice = async function (invoiceId) {
    try {
        const response = await apiFetch(`/api/invoices/${invoiceId}`);
        const invoice = await response.json();
        if (!response.ok) throw new Error(invoice.error || 'Could not load invoice');
        if (invoice.is_subscription) throw new Error('Subscription invoices are no longer editable or generated.');

        editingInvoiceId = invoice.id;
        document.getElementById('clientExisting').checked = true;
        toggleClientMode();
        document.getElementById('clientId').value = invoice.client_id || '';
        document.getElementById('dueDate').value = invoice.due_date || '';
        document.getElementById('currency').value = invoice.currency || 'JMD';
        document.getElementById('serviceCode').value = invoice.service_code || 'CUST';
        document.getElementById('paymentType').value = invoice.payment_expected_type || invoice.payment_type || 'FULL';
        document.getElementById('paymentPercentage').value = invoice.payment_expected_percentage || 100;
        document.getElementById('paymentStatus').value = invoice.payment_status || 'UNPAID';
        document.getElementById('depositPercent').value = invoice.deposit_percent || '';
        document.getElementById('amountPaid').value = invoice.amount_paid || '';
        document.getElementById('paidAt').value = invoice.paid_at ? String(invoice.paid_at).slice(0, 10) : '';
        document.getElementById('notes').value = invoice.notes || '';

        const itemsContainer = document.getElementById('itemsContainer');
        itemsContainer.replaceChildren();
        (invoice.invoice_items || []).forEach(item => {
            const row = document.createElement('div');
            row.className = 'item-row fade-in';
            row.innerHTML = `
                <input type="text" placeholder="Description of service or item" class="item-desc" required>
                <input type="number" placeholder="Qty" class="item-qty" required step="0.01">
                <input type="number" placeholder="Price" class="item-price" step="0.01" required>
                <button type="button" class="remove-btn" onclick="removeItem(this)">×</button>`;
            row.querySelector('.item-desc').value = item.description || '';
            row.querySelector('.item-qty').value = item.quantity || 1;
            row.querySelector('.item-price').value = item.unit_price || 0;
            itemsContainer.appendChild(row);
        });
        if (!itemsContainer.children.length) addItem();

        document.getElementById('editingInvoiceNumber').textContent = invoice.invoice_number;
        document.getElementById('editModeBanner').classList.remove('d-none');
        document.getElementById('invoiceSubmitBtn').textContent = 'Save Invoice Changes';
        togglePercentage();
        togglePaymentStatus();
        schedulePreviewRefresh();
        window.scrollTo({ top: 0, behavior: 'smooth' });
    } catch (err) {
        showAlert(err.message, 'error');
    }
};

window.cancelInvoiceEdit = function () {
    editingInvoiceId = null;
    document.getElementById('invoiceForm').reset();
    document.getElementById('editModeBanner').classList.add('d-none');
    document.getElementById('invoiceSubmitBtn').textContent = 'Create & Send Invoice';
    setDefaultInvoiceDates();
    toggleClientMode();
    togglePercentage();
    togglePaymentStatus();
    schedulePreviewRefresh();
};

document.getElementById('invoiceForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const messageDiv = document.getElementById('message');
    const submitBtn = e.target.querySelector('button[type="submit"]');

    // UX: Loading State
    messageDiv.innerText = editingInvoiceId ? 'Saving invoice changes...' : 'Creating invoice and sending email...';
    messageDiv.style.color = 'var(--secondary-color)';
    submitBtn.disabled = true;
    submitBtn.innerText = editingInvoiceId ? 'Saving...' : 'Processing...';

    // Get Values
    const dueDate = document.getElementById('dueDate').value;
    const notes = document.getElementById('notes').value;
    const serviceCode = document.getElementById('serviceCode').value;
    const paymentType = document.getElementById('paymentType').value;
    const paymentPercentage = document.getElementById('paymentPercentage') ? document.getElementById('paymentPercentage').value : 100;
    const currency = document.getElementById('currency').value;

    const isSubscription = false;

    // Payment Status Fields
    const paymentStatus = document.getElementById('paymentStatus').value;
    const depositPercent = document.getElementById('depositPercent').value;
    const amountPaid = document.getElementById('amountPaid').value;
    const paidAt = document.getElementById('paidAt').value;

    // Client Data (Conditional)
    const isNewClient = document.getElementById('clientNew').checked;
    let clientId = document.getElementById('clientId').value;
    let newClientDetails = null;

    if (isNewClient) {
        const name = document.getElementById('newClientName').value;
        const email = document.getElementById('newClientEmail').value;
        const address = document.getElementById('newClientAddress').value;
        if (!name || !email) {
            if (typeof showAlert === 'function') showAlert('Please provide Name and Email for new client.', 'error');
            else alert('Please provide Name and Email for new client.');
            submitBtn.disabled = false;
            submitBtn.innerText = 'Create & Send Invoice';
            return;
        }
        newClientDetails = { name, email, address };
        clientId = 'NEW'; // Flag for server
    } else {
        if (!clientId) {
            if (typeof showAlert === 'function') showAlert('Please select a client.', 'error');
            else alert('Please select a client.');
            submitBtn.disabled = false;
            submitBtn.innerText = 'Create & Send Invoice';
            return;
        }
    }

    const itemRows = document.querySelectorAll('.item-row');
    const items = [];
    itemRows.forEach(row => {
        // UPDATED CLASS NAMES HERE
        const descInput = row.querySelector('.item-desc');
        const qtyInput = row.querySelector('.item-qty');
        const priceInput = row.querySelector('.item-price');

        const desc = descInput ? descInput.value : '';
        const qty = qtyInput ? parseFloat(qtyInput.value) : 0;
        const price = priceInput ? parseFloat(priceInput.value) : 0;

        if (desc && qty > 0 && Number.isFinite(price) && price >= 0) {
            items.push({ description: desc, quantity: qty, price: price });
        }
    });

    if (items.length === 0) {
        messageDiv.innerText = 'Please add at least one item.';
        messageDiv.style.color = 'var(--danger-color)';
        submitBtn.disabled = false;
        submitBtn.innerText = editingInvoiceId ? 'Save Invoice Changes' : 'Create & Send Invoice';
        return;
    }

    try {
        const response = await apiFetch(editingInvoiceId ? `/api/invoices/${editingInvoiceId}` : '/api/invoices/create', {
            method: editingInvoiceId ? 'PUT' : 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                clientId,
                newClientDetails, // Send this if mode is new
                dueDate,
                notes,
                items,
                serviceCode,
                paymentType,
                paymentPercentage,
                currency,
                isSubscription,
                // New Fields
                paymentStatus,
                depositPercent: paymentStatus === 'DEPOSIT' ? depositPercent : null,
                amountPaid: paymentStatus === 'PARTIAL' ? amountPaid : null,
                paidAt: paymentStatus === 'PAID' ? paidAt : null
            })
        });

        const data = await response.json();
        if (response.ok) {
            const wasEditing = Boolean(editingInvoiceId);
            messageDiv.innerText = wasEditing ? 'Invoice changes saved and the ledger correction was queued.' : (data.emailWarning || 'Success! Invoice created and email sent.');
            messageDiv.style.color = data.emailWarning ? 'var(--warning-color)' : 'var(--success-color)';
            editingInvoiceId = null;
            document.getElementById('invoiceForm').reset();
            document.getElementById('editModeBanner').classList.add('d-none');
            document.getElementById('invoiceSubmitBtn').textContent = 'Create & Send Invoice';
            setDefaultInvoiceDates();

            // Reset UI state
            toggleClientMode();
            togglePercentage();
            togglePaymentStatus();
            schedulePreviewRefresh();

            // Refresh
            await loadInvoices();
            if (isNewClient) await loadClients(); // Refresh dropdown

            setTimeout(() => {
                submitBtn.disabled = false;
                submitBtn.innerText = 'Create & Send Invoice';
                messageDiv.innerText = '';
            }, 3000);
        } else {
            throw new Error(data.error || 'Unknown error');
        }
    } catch (err) {
        console.error(err);
        messageDiv.innerText = 'Error: ' + err.message;
        messageDiv.style.color = 'var(--danger-color)';
        submitBtn.disabled = false;
        submitBtn.innerText = editingInvoiceId ? 'Save Invoice Changes' : 'Create & Send Invoice';
    }
});

// --- STATUS MANAGEMENT ---
window.updateStatusInvoice = function (id, currentStatus) {
    const modal = document.getElementById('statusUpdateModal');
    const idInput = document.getElementById('updateInvoiceId');
    const statusSelect = document.getElementById('modalPaymentStatus');
    const depositPercentInput = document.getElementById('modalDepositPercent');
    const amountPaidInput = document.getElementById('modalAmountPaid');

    if (!modal) return;

    // Reset fields
    idInput.value = id;
    statusSelect.value = currentStatus.toUpperCase();
    depositPercentInput.value = '';
    amountPaidInput.value = '';

    // Show modal
    modal.classList.remove('d-none');
    toggleModalStatusFields();
};

window.closeStatusModal = function () {
    const modal = document.getElementById('statusUpdateModal');
    if (modal) modal.classList.add('d-none');
};

window.toggleModalStatusFields = function () {
    const status = document.getElementById('modalPaymentStatus').value;
    const depositFields = document.getElementById('modalDepositFields');
    const partialFields = document.getElementById('modalPartialFields');

    depositFields.classList.add('d-none');
    partialFields.classList.add('d-none');

    if (status === 'DEPOSIT') {
        depositFields.classList.remove('d-none');
    } else if (status === 'PARTIAL') {
        partialFields.classList.remove('d-none');
    }
};

window.submitStatusUpdate = async function () {
    const id = document.getElementById('updateInvoiceId').value;
    const status = document.getElementById('modalPaymentStatus').value;
    const depositPercent = document.getElementById('modalDepositPercent').value;
    const amountPaid = document.getElementById('modalAmountPaid').value;
    const submitBtn = document.getElementById('modalSubmitBtn');

    // Simple validation
    if (status === 'DEPOSIT' && !depositPercent) {
        if (typeof showAlert === 'function') showAlert('Please enter a deposit percentage.', 'error');
        else alert('Please enter a deposit percentage.');
        return;
    }
    if (status === 'PARTIAL' && !amountPaid) {
        if (typeof showAlert === 'function') showAlert('Please enter the amount paid.', 'error');
        else alert('Please enter the amount paid.');
        return;
    }

    try {
        submitBtn.disabled = true;
        submitBtn.innerText = 'Updating...';

        const res = await apiFetch('/api/invoices/resend', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                invoiceId: id,
                paymentStatus: status,
                depositPercent: status === 'DEPOSIT' ? depositPercent : null,
                amountPaid: status === 'PARTIAL' ? amountPaid : null
            })
        });

        if (res.ok) {
            if (typeof showAlert === 'function') await showAlert('Invoice status updated and email resent!', 'success');
            else alert('Invoice status updated and email resent!');
            closeStatusModal();
            loadInvoices();
        } else {
            const err = await res.json();
            if (typeof showAlert === 'function') showAlert('Error: ' + err.error, 'error');
            else alert('Error: ' + err.error);
        }
    } catch (err) {
        if (typeof showAlert === 'function') showAlert('Failed to update: ' + err.message, 'error');
        else alert('Failed to update: ' + err.message);
    } finally {
        submitBtn.disabled = false;
        submitBtn.innerText = 'Update & Resend';
    }
};

window.viewPDF = async function (id) {
    const newWindow = window.open('about:blank', '_blank');
    let tokenStr = '';
    try {
        const supabaseClient = await ensureSupabaseClient();
        const { data: { session } } = await supabaseClient.auth.getSession();
        if (session && session.access_token) {
            tokenStr = `?token=${session.access_token}`;
        }
    } catch(e) {
        console.error("Auth token error", e);
    }
    newWindow.location.href = `/api/invoices/download/${id}${tokenStr}`;
};

// --- LIVE PREVIEW LOGIC (Single Source of Truth) ---
let previewDebounceTimer;
let previewAbortController;

function schedulePreviewRefresh() {
    clearTimeout(previewDebounceTimer);
    previewDebounceTimer = setTimeout(fetchPreviewState, 250);
}

window.switchPreview = function (type) {
    const showEmail = type === 'email';
    document.getElementById('emailPreviewContainer')?.classList.toggle('d-none', !showEmail);
    document.getElementById('pdfPreviewContainer')?.classList.toggle('d-none', showEmail);
    document.querySelectorAll('.preview-tabs .tab-btn').forEach((button, index) => {
        button.classList.toggle('active', showEmail ? index === 0 : index === 1);
        button.setAttribute('aria-selected', String(showEmail ? index === 0 : index === 1));
    });
};

// Delegated Listener for Form Inputs (Handles dynamic items too)
const invoiceForm = document.getElementById('invoiceForm');
if (invoiceForm) {
    invoiceForm.addEventListener('input', handlePreviewTrigger);
    invoiceForm.addEventListener('change', handlePreviewTrigger);
}

function handlePreviewTrigger(e) {
    // triggers on any input/select/textarea change
    if (e.target.matches('input, select, textarea')) {
        schedulePreviewRefresh();
    }
}

async function fetchPreviewState() {
    // 1. UI Loading State
    const spinner = document.getElementById('previewSpinner');
    const timestamp = document.getElementById('emailPreviewTimestamp');
    if (spinner) spinner.style.display = 'inline-block';
    if (timestamp) timestamp.style.opacity = '0.5';

    // Hide any previous errors (inject error box if missing)
    let errorBox = document.getElementById('previewErrorBox');
    if (!errorBox) {
        errorBox = document.createElement('div');
        errorBox.id = 'previewErrorBox';
        errorBox.className = 'alert alert-danger mt-2 d-none';
        const container = document.querySelector('.preview-tabs');
        if (container) container.parentNode.insertBefore(errorBox, container.nextSibling);
    }
    errorBox.classList.add('d-none');

    // 2. Abort previous request
    if (previewAbortController) {
        previewAbortController.abort();
    }
    previewAbortController = new AbortController();

    try {
        // 3. Gather Data (Comprehensive)
        const isClientNew = document.getElementById('clientNew').checked;
        const client = {};

        if (isClientNew) {
            client.name = document.getElementById('newClientName').value || 'New Client';
            client.email = document.getElementById('newClientEmail').value || 'client@example.com';
        } else {
            const select = document.getElementById('clientId');
            const opt = select.options[select.selectedIndex];
            client.name = opt?.dataset.clientName || (select.value ? opt?.text : 'Select a client');
            client.id = select.value;
        }

        const items = Array.from(document.querySelectorAll('.item-row')).map(row => ({
            description: row.querySelector('.item-desc').value,
            quantity: parseFloat(row.querySelector('.item-qty').value) || 0,
            price: parseFloat(row.querySelector('.item-price').value) || 0
        }));

        const total = items.reduce((sum, item) => sum + (item.quantity * item.price), 0);

        const invoice = {
            invoice_number: 'INV-PREVIEW',
            issue_date: new Date().toISOString(),
            due_date: document.getElementById('dueDate').value,
            service_code: document.getElementById('serviceCode').value,
            currency: document.getElementById('currency').value,
            total_amount: total,
            payment_status: document.getElementById('paymentStatus').value,
            deposit_percent: parseFloat(document.getElementById('depositPercent').value) || null,
            amount_paid: parseFloat(document.getElementById('amountPaid').value) || 0,
            paid_at: document.getElementById('paidAt').value || null,
            is_subscription: false,
            is_renewal: false
        };

        // 4. API Call
        const res = await apiFetch('/api/invoices/preview-state', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ invoice, client }),
            signal: previewAbortController.signal
        });

        if (!res.ok) {
            const details = await res.json().catch(() => ({}));
            throw new Error(details.error || 'Preview computation failed');
        }

        const state = await res.json();
        renderPreview(state);

    } catch (e) {
        if (e.name === 'AbortError') return;
        console.error('Preview Error:', e);
        if (errorBox) {
            errorBox.textContent = `Preview unavailable: ${e.message}`;
            errorBox.classList.remove('d-none');
        }
    } finally {
        if (spinner) spinner.style.display = 'none';
        if (timestamp) timestamp.style.opacity = '1';
    }
}

function formatPreviewDate(value) {
    const match = String(value || '').match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (!match) return '';
    const date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
    return date.toLocaleDateString(undefined, { year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC' });
}

function setPreviewDateLine(container, label, value) {
    const strong = document.createElement('strong');
    const span = document.createElement('span');
    strong.textContent = `${label}: `;
    span.textContent = formatPreviewDate(value);
    container.replaceChildren(strong, span);
}

function renderPreview(state) {
    // 1. PDF Preview
    const pdfStatusEl = document.getElementById('pdfPreviewStatus'); // Contextual status in PDF preview?
    // Note: invoiceStateService returns pdfWatermarkText which includes status info

    const pdfWatermarkEl = document.getElementById('pdfWatermarkPreview');
    if (pdfWatermarkEl) {
        pdfWatermarkEl.innerText = state.pdfWatermarkText;
        pdfWatermarkEl.style.color = state.pdfWatermarkColor;
        pdfWatermarkEl.style.borderColor = state.pdfWatermarkColor;
    }

    const prevInvNum = document.getElementById('previewInvoiceNum');
    if (prevInvNum) prevInvNum.innerText = state.invoiceNumber;

    const prevTotal = document.getElementById('previewTotal');
    if (prevTotal) prevTotal.innerText = state.totalAmountFormatted;

    const prevDueDateLine = document.getElementById('previewDueDateLine');
    const prevDueDate = document.getElementById('previewDueDate');
    if (prevDueDateLine) {
        if (state.pdfShowPaidDate) {
            setPreviewDateLine(prevDueDateLine, 'Date Paid', state.paidAt);
            prevDueDateLine.classList.remove('d-none');
        } else if (state.pdfShowDueDate && state.dueDate) {
            setPreviewDateLine(prevDueDateLine, 'Due Date', state.dueDate);
            prevDueDateLine.classList.remove('d-none');
        } else {
            prevDueDateLine.classList.add('d-none');
        }
    }

    // 2. Email Preview (Use Backend Summary)
    const emailSubjectEl = document.getElementById('previewSubject'); // Matches HTML ID
    if (emailSubjectEl) emailSubjectEl.textContent = state.emailSubjectText;

    const emailClientEl = document.getElementById('previewClientName');
    if (emailClientEl) emailClientEl.textContent = state.clientName;

    const intro = document.getElementById('previewIntroText');
    if (intro) {
        if (state.isSubscription) intro.textContent = state.paymentStatus === 'PAID'
            ? 'Your subscription payment has been received. Your paid invoice is attached.'
            : 'Here is a preview of your subscription invoice and renewal details.';
        else intro.textContent = state.paymentStatus === 'PAID'
            ? 'Thank you — your payment has been received in full.'
            : 'Please review the invoice summary below.';
    }

    // Build Summary Table from Backend Rows
    const summaryContainer = document.getElementById('previewSummaryRows');
    if (summaryContainer) {
        summaryContainer.replaceChildren(...state.emailSummaryRows.map(row => {
            const line = document.createElement('div');
            line.className = 'preview-summary-row';
            const label = document.createElement('span');
            const value = document.createElement('span');
            label.textContent = `${row.label}:`;
            value.textContent = row.value;
            line.append(label, value);
            return line;
        }));
    }

    // 3. Timestamp
    const ts = document.getElementById('emailPreviewTimestamp');
    if (ts) ts.innerText = `Preview updated at ${new Date().toLocaleTimeString()}`;
}

window.resendInvoiceEmail = async function (id) {
    if (typeof showConfirm === 'function') {
        const confirmed = await showConfirm('Are you sure you want to resend this invoice to the client?', 'info', 'Resend Invoice');
        if (!confirmed) return;
    } else {
        if (!confirm('Are you sure you want to resend this invoice to the client?')) return;
    }

    try {
        if (typeof showAlert === 'function') {
            showAlert('Resending invoice...', 'info');
        }
        
        const res = await apiFetch('/api/invoices/resend-email-only', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ invoiceId: id })
        });
        
        if (res.ok) {
            if (typeof showAlert === 'function') await showAlert('Invoice email resent successfully!', 'success');
            else alert('Invoice email resent successfully!');
        } else {
            const err = await res.json();
            if (typeof showAlert === 'function') showAlert('Error: ' + err.error, 'error');
            else alert('Error: ' + err.error);
        }
    } catch (err) {
        if (typeof showAlert === 'function') showAlert('Failed to resend: ' + err.message, 'error');
        else alert('Failed to resend: ' + err.message);
    }
};

window.sendDelinquencyAlert = async function(id) {
    if (typeof showConfirm === 'function') {
        const confirmed = await showConfirm('Send this client a reminder showing their current outstanding balance?', 'info', 'Outstanding Balance');
        if (!confirmed) return;
    } else {
        if (!confirm('Send this client an outstanding balance reminder?')) return;
    }

    try {
        if (typeof showAlert === 'function') {
            showAlert('Sending balance alert...', 'info');
        }
        
        const res = await apiFetch('/api/invoices/delinquency-alert', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ invoiceId: id })
        });
        
        if (res.ok) {
            if (typeof showAlert === 'function') await showAlert('Outstanding balance notice sent to the client!', 'success');
            else alert('Outstanding balance notice sent to the client!');
        } else {
            const err = await res.json();
            if (typeof showAlert === 'function') showAlert('Error: ' + err.error, 'error');
            else alert('Error: ' + err.error);
        }
    } catch (err) {
        if (typeof showAlert === 'function') showAlert('Failed to send alert: ' + err.message, 'error');
        else alert('Failed to send alert: ' + err.message);
    }
};

// Delete Invoice
window.deleteInvoice = async function(invoiceId, invoiceNumber) {
    const confirmed = await showConfirm(
        `Are you sure you want to permanently delete invoice ${invoiceNumber}? This cannot be undone.`,
        'danger',
        'Delete Invoice'
    );
    if (!confirmed) return;

    try {
        const res = await apiFetch(`/api/invoices/${invoiceId}`, { method: 'DELETE' });
        if (res.ok) {
            await showAlert(`Invoice ${invoiceNumber} has been deleted.`, 'success');
            loadInvoices();
        } else {
            const err = await res.json();
            showAlert('Error deleting invoice: ' + err.error, 'error');
        }
    } catch (err) {
        showAlert('Failed to delete invoice: ' + err.message, 'error');
    }
};
