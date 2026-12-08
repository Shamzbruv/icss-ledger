const form = document.getElementById('payment-link-form');
const gateway = document.getElementById('payment-gateway');
const currency = document.getElementById('payment-currency');
const amount = document.getElementById('payment-amount');
const preview = document.getElementById('payment-preview');
const generate = document.getElementById('payment-generate');
const result = document.getElementById('payment-result');
const url = document.getElementById('payment-url');
const error = document.getElementById('payment-link-error');
const feedback = document.getElementById('payment-link-feedback');
const expiryNote = document.getElementById('payment-expiry-note');
const sessionStatus = document.getElementById('payment-link-session');

const fygaroCurrencies = new Set(['JMD', 'USD']);
const fallbackRates = { JMD: 156.50, USD: 1, GBP: 0.78, CAD: 1.35, EUR: 0.91 };
let rates = fallbackRates;
let exchangeRateRequest;

function isFygaro() {
    return gateway.value === 'fygaro';
}

function checkoutAmount() {
    const value = Number(amount.value) || 0;
    if (isFygaro() || currency.value === 'JMD') return value;
    return value * rates.JMD / rates[currency.value];
}

function refreshPreview() {
    const checkoutCurrency = isFygaro() ? currency.value : 'JMD';
    preview.textContent = new Intl.NumberFormat('en-JM', {
        style: 'currency', currency: checkoutCurrency
    }).format(checkoutAmount());
}

function loadExchangeRates() {
    if (isFygaro() || currency.value === 'JMD' || exchangeRateRequest) return;
    exchangeRateRequest = fetch('https://open.er-api.com/v6/latest/USD', { signal: AbortSignal.timeout(5000) })
        .then(response => response.ok ? response.json() : {})
        .then(data => {
            if (Object.keys(fallbackRates).every(code => data.rates?.[code] > 0)) {
                rates = data.rates;
                refreshPreview();
            }
        })
        .catch(() => { exchangeRateRequest = null; });
}

function showError(message = '') {
    error.textContent = message;
    error.hidden = !message;
}

function updateAmount() {
    result.hidden = true;
    url.value = '';
    feedback.textContent = '';
    showError();
    refreshPreview();
    loadExchangeRates();
}

function updateGateway() {
    for (const option of currency.options) {
        option.disabled = isFygaro() && !fygaroCurrencies.has(option.value);
    }
    if (currency.selectedOptions[0]?.disabled) currency.value = 'JMD';
    expiryNote.hidden = !isFygaro();
    generate.textContent = `Generate ${isFygaro() ? 'Fygaro' : 'WiPay'} Link`;
    updateAmount();
}

async function createFygaroLink() {
    const response = await window.apiFetch('/api/payment-links/fygaro', {
        method: 'POST',
        body: JSON.stringify({ amount: amount.value, currency: currency.value }),
        signal: AbortSignal.timeout(15000)
    });
    if (response.status === 401) throw new Error('Your session has expired. Sign in to Command Center again.');
    const data = await response.json();
    if (!response.ok || !data.url) throw new Error(data.error || 'Could not generate a Fygaro link.');
    return data.url;
}

gateway.addEventListener('change', updateGateway);
currency.addEventListener('change', updateAmount);
amount.addEventListener('input', updateAmount);

form.addEventListener('submit', async event => {
    event.preventDefault();
    if (generate.disabled) return;
    updateAmount();
    if (!/^\d{1,9}(?:\.\d{1,2})?$/.test(amount.value) || Number(amount.value) <= 0) {
        showError('Enter a positive amount with up to two decimal places.');
        return;
    }

    const controls = [gateway, currency, amount, generate];
    controls.forEach(control => { control.disabled = true; });
    try {
        if (isFygaro()) {
            generate.textContent = 'Generating Fygaro Link…';
            url.value = await createFygaroLink();
        } else {
            if (currency.value !== 'JMD') await exchangeRateRequest;
            const jmd = checkoutAmount().toFixed(2);
            if (Number(jmd) <= 0) throw new Error('Enter an amount that converts to at least J$0.01.');
            url.value = `${window.location.origin}/pay.html?amount=${jmd}&desc=Custom_Invoice`;
        }
        result.hidden = false;
    } catch (linkError) {
        showError(linkError.name === 'TimeoutError' ? 'The request timed out. Please try again.' : linkError.message);
    } finally {
        controls.forEach(control => { control.disabled = false; });
        generate.textContent = `Generate ${isFygaro() ? 'Fygaro' : 'WiPay'} Link`;
    }
});

document.getElementById('payment-copy').addEventListener('click', async () => {
    try {
        await navigator.clipboard.writeText(url.value);
        feedback.textContent = 'Link copied.';
    } catch {
        url.select();
        feedback.textContent = 'Copy the selected link.';
    }
});

window.ensureSupabaseClient().then(client => client.auth.getSession()).then(({ data }) => {
    if (!data?.session) return;
    sessionStatus.hidden = true;
    document.getElementById('payment-link-workspace').hidden = false;
    updateGateway();
}).catch(() => {
    sessionStatus.textContent = 'Command Center sign-in is unavailable. Reload the page to try again.';
});
