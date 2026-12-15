// Money + exchange-rate handling for recurring invoices.
// Amounts are multiplied as exact decimals (BigInt), then rounded half-up to the
// cent, so 67.99 x 159.09 = 10816.5291 -> 10816.53 with no float error.

const RATE_SOURCE_URL = 'https://open.er-api.com/v6/latest/USD';
const RATE_SOURCE_NAME = 'open.er-api.com (mid-market)';

function decimalParts(value) {
    const text = typeof value === 'number' ? value.toString() : String(value ?? '').trim();
    if (!/^\d+(\.\d+)?$/.test(text)) throw new Error(`Invalid decimal amount: ${value}`);
    const [whole, fraction = ''] = text.split('.');
    return { digits: BigInt(whole + fraction), scale: fraction.length };
}

/** a x b rounded half-up to 2 decimals, returned as a Number. */
function multiplyRoundHalfUp(a, b) {
    const x = decimalParts(a), y = decimalParts(b);
    const product = x.digits * y.digits;
    const scale = x.scale + y.scale;
    let cents;
    if (scale <= 2) {
        cents = product * 10n ** BigInt(2 - scale);
    } else {
        const divisor = 10n ** BigInt(scale - 2);
        cents = product / divisor;
        if ((product % divisor) * 2n >= divisor) cents += 1n;
    }
    return Number(cents) / 100;
}

function roundMoney(value) {
    return multiplyRoundHalfUp(value, 1);
}

function isPositiveDecimal(value, maxDecimals = 2) {
    const text = String(value ?? '').trim();
    return new RegExp(`^\\d{1,12}(\\.\\d{1,${maxDecimals}})?$`).test(text) && Number(text) > 0;
}

/**
 * Today's USD->JMD rate. On any failure, uses the last rate recorded in
 * exchange_rate_log and flags it (isFallback + warning) so the owner is told.
 * Throws only when there is neither a live rate nor a stored one.
 */
async function getUsdJmdRate({ fetchImpl = fetch, repo, today, timeoutMs = 8000 }) {
    let liveError;
    try {
        const response = await fetchImpl(RATE_SOURCE_URL, { signal: AbortSignal.timeout(timeoutMs) });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const body = await response.json();
        const rate = Number(body?.rates?.JMD);
        if (body?.result !== 'success' || !Number.isFinite(rate) || rate < 50 || rate > 1000) {
            throw new Error('Response did not contain a plausible USD->JMD rate');
        }
        const rounded = Number(rate.toFixed(6));
        if (repo?.saveExchangeRate) {
            await repo.saveExchangeRate({ base: 'USD', quote: 'JMD', rate: rounded, rate_date: today, source: RATE_SOURCE_NAME })
                .catch(() => { /* logging the rate must not block invoicing */ });
        }
        return { rate: rounded, date: today, source: RATE_SOURCE_NAME, isFallback: false, warning: null };
    } catch (error) {
        liveError = error;
    }
    const last = repo?.getLastExchangeRate ? await repo.getLastExchangeRate('USD', 'JMD') : null;
    if (!last) throw new Error(`USD->JMD rate unavailable (${liveError.message}) and no previous rate is stored.`);
    return {
        rate: Number(last.rate),
        date: last.rate_date,
        source: `${last.source} (last known rate)`,
        isFallback: true,
        warning: `Live USD->JMD rate failed (${liveError.message}); used last known rate ${last.rate} from ${last.rate_date}.`
    };
}

/**
 * Work out the invoice total for a schedule.
 * - fixed_jmd: fixed J$ amount (computed from amount_usd x manual_fx_rate when a rate is entered).
 * - usd_converted: amount_usd x today's live rate.
 * - fixed_usd: bill amount_usd in USD.
 */
async function resolveScheduleAmount(schedule, { rateProvider }) {
    const usd = schedule.amount_usd !== null && schedule.amount_usd !== undefined ? Number(schedule.amount_usd) : null;
    switch (schedule.amount_mode) {
        case 'fixed_jmd': {
            const rate = schedule.manual_fx_rate ? Number(schedule.manual_fx_rate) : null;
            const total = schedule.fixed_amount_jmd
                ? roundMoney(schedule.fixed_amount_jmd)
                : (usd && rate ? multiplyRoundHalfUp(usd, rate) : null);
            if (!total) throw new Error('Fixed JMD amount is not set. Enter the JMD amount or the USD->JMD rate on the schedule.');
            return {
                total, currency: 'JMD', amountUsd: usd, fxRate: rate,
                fxRateDate: null, fxRateSource: rate ? 'manual (set on schedule)' : null, isFallback: false, warning: null
            };
        }
        case 'usd_converted': {
            if (!usd) throw new Error('USD plan price is required for usd_converted schedules.');
            const fx = await rateProvider();
            return {
                total: multiplyRoundHalfUp(usd, fx.rate), currency: 'JMD', amountUsd: usd, fxRate: fx.rate,
                fxRateDate: fx.date, fxRateSource: fx.source, isFallback: fx.isFallback, warning: fx.warning
            };
        }
        case 'fixed_usd': {
            if (!usd) throw new Error('USD plan price is required for fixed_usd schedules.');
            return {
                total: roundMoney(usd), currency: 'USD', amountUsd: usd, fxRate: null,
                fxRateDate: null, fxRateSource: null, isFallback: false, warning: null
            };
        }
        default:
            throw new Error(`Unknown amount mode: ${schedule.amount_mode}`);
    }
}

module.exports = {
    RATE_SOURCE_URL,
    RATE_SOURCE_NAME,
    multiplyRoundHalfUp,
    roundMoney,
    isPositiveDecimal,
    getUsdJmdRate,
    resolveScheduleAmount
};
