-- 09: Recurring invoice schedules, delivery/reminder log, exchange-rate log.
-- Additive only: new tables and new NULLABLE columns on invoices/payments.
-- Safe to run more than once.
BEGIN;

-- ---------------------------------------------------------------------------
-- Recurring invoice schedules (templates). One row per client subscription
-- that should invoice itself (any plan, paid by wire or cash).
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.recurring_invoice_schedules (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id uuid REFERENCES public.companies(id),
    client_id uuid REFERENCES public.clients(id) ON DELETE RESTRICT,
    plan_id uuid REFERENCES public.service_plans(id) ON DELETE SET NULL,
    client_service_id uuid REFERENCES public.client_services(id) ON DELETE SET NULL,
    label text NOT NULL,
    billing_email text,
    cc_emails text,
    service_code text NOT NULL DEFAULT 'CUST',
    line_description text NOT NULL,
    currency text NOT NULL DEFAULT 'JMD' CHECK (currency IN ('JMD', 'USD')),
    amount_mode text NOT NULL DEFAULT 'fixed_jmd'
        CHECK (amount_mode IN ('fixed_jmd', 'usd_converted', 'fixed_usd')),
    amount_usd numeric(12,2) CHECK (amount_usd IS NULL OR amount_usd > 0),
    fixed_amount_jmd numeric(14,2) CHECK (fixed_amount_jmd IS NULL OR fixed_amount_jmd > 0),
    manual_fx_rate numeric(12,6) CHECK (manual_fx_rate IS NULL OR manual_fx_rate > 0),
    frequency text NOT NULL DEFAULT 'monthly' CHECK (frequency IN ('monthly', 'quarterly', 'yearly')),
    issue_day smallint NOT NULL DEFAULT 14 CHECK (issue_day BETWEEN 1 AND 31),
    due_rule text NOT NULL DEFAULT 'same_day_next_month'
        CHECK (due_rule IN ('same_day_next_month', 'days_after_issue')),
    due_days smallint NOT NULL DEFAULT 30 CHECK (due_days BETWEEN 0 AND 120),
    start_date date NOT NULL,
    end_date date,
    next_run_date date NOT NULL,
    status text NOT NULL DEFAULT 'paused' CHECK (status IN ('active', 'paused', 'cancelled', 'ended')),
    payment_method text NOT NULL DEFAULT 'wire' CHECK (payment_method IN ('wire', 'cash')),
    payment_instructions text,
    notes_template text,
    reminders_enabled boolean NOT NULL DEFAULT true,
    reminder_config jsonb NOT NULL DEFAULT '{"before_due_days":7,"on_due_date":true,"after_due_days":[3,7],"repeat_every_days":7,"max_overdue_reminders":4,"cc_admin_from_days_overdue":7}'::jsonb,
    send_receipt_on_payment boolean NOT NULL DEFAULT true,
    last_run_at timestamptz,
    last_invoice_id uuid,
    last_error text,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT recurring_active_needs_client CHECK (status <> 'active' OR client_id IS NOT NULL),
    CONSTRAINT recurring_end_after_start CHECK (end_date IS NULL OR end_date >= start_date)
);

CREATE INDEX IF NOT EXISTS recurring_schedules_due_idx
    ON public.recurring_invoice_schedules (status, next_run_date);

DROP TRIGGER IF EXISTS update_recurring_invoice_schedules_updated_at ON public.recurring_invoice_schedules;
CREATE TRIGGER update_recurring_invoice_schedules_updated_at
    BEFORE UPDATE ON public.recurring_invoice_schedules
    FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

-- ---------------------------------------------------------------------------
-- Invoice links back to its schedule + billing period + FX audit trail.
-- ---------------------------------------------------------------------------
ALTER TABLE public.invoices
    ADD COLUMN IF NOT EXISTS recurring_schedule_id uuid
        REFERENCES public.recurring_invoice_schedules(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS billing_period text,
    ADD COLUMN IF NOT EXISTS billing_period_start date,
    ADD COLUMN IF NOT EXISTS amount_usd numeric(12,2),
    ADD COLUMN IF NOT EXISTS fx_rate numeric(12,6),
    ADD COLUMN IF NOT EXISTS fx_rate_date date,
    ADD COLUMN IF NOT EXISTS fx_rate_source text,
    ADD COLUMN IF NOT EXISTS fx_rate_is_fallback boolean,
    ADD COLUMN IF NOT EXISTS payment_method text,
    ADD COLUMN IF NOT EXISTS reminders_paused boolean NOT NULL DEFAULT false;

-- Idempotency: one invoice per schedule per billing period, enforced by the DB.
CREATE UNIQUE INDEX IF NOT EXISTS invoices_recurring_period_unique
    ON public.invoices (recurring_schedule_id, billing_period_start)
    WHERE recurring_schedule_id IS NOT NULL;

-- ---------------------------------------------------------------------------
-- Every invoice / reminder / receipt email. UNIQUE (invoice_id, kind) means a
-- given reminder can only ever be claimed once per invoice.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.recurring_invoice_email_log (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    invoice_id uuid NOT NULL REFERENCES public.invoices(id) ON DELETE CASCADE,
    schedule_id uuid REFERENCES public.recurring_invoice_schedules(id) ON DELETE SET NULL,
    kind text NOT NULL,
    recipients text[] NOT NULL DEFAULT '{}',
    cc text[] NOT NULL DEFAULT '{}',
    subject text,
    status text NOT NULL DEFAULT 'sending' CHECK (status IN ('sending', 'sent', 'failed')),
    attempts integer NOT NULL DEFAULT 0,
    last_error text,
    claimed_at timestamptz NOT NULL DEFAULT now(),
    sent_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT recurring_email_once UNIQUE (invoice_id, kind)
);
CREATE INDEX IF NOT EXISTS recurring_email_log_invoice_idx ON public.recurring_invoice_email_log (invoice_id);

-- ---------------------------------------------------------------------------
-- Exchange rates fetched for usd_converted schedules (last-known fallback).
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.exchange_rate_log (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    base text NOT NULL,
    quote text NOT NULL,
    rate numeric(12,6) NOT NULL CHECK (rate > 0),
    rate_date date NOT NULL,
    source text NOT NULL,
    fetched_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS exchange_rate_log_pair_idx ON public.exchange_rate_log (base, quote, fetched_at DESC);

-- ---------------------------------------------------------------------------
-- Manual wire / cash payment records.
-- ---------------------------------------------------------------------------
ALTER TABLE public.payments
    ADD COLUMN IF NOT EXISTS notes text,
    ADD COLUMN IF NOT EXISTS shortfall numeric(14,2);

-- Backend uses the service key; no public policies on the new tables.
ALTER TABLE public.recurring_invoice_schedules ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.recurring_invoice_email_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.exchange_rate_log ENABLE ROW LEVEL SECURITY;

-- ---------------------------------------------------------------------------
-- Seed: Content Refresh, US$67.99/month, invoiced in a fixed JMD amount, wire.
-- PAUSED with PLACEHOLDERS: pick the client, set the billing email, enter the
-- USD->JMD rate (fixed amount is computed from it) and the wire instructions,
-- then Resume it in Command Center > Recurring Invoices.
-- ---------------------------------------------------------------------------
INSERT INTO public.recurring_invoice_schedules (
    company_id, client_id, plan_id, label, billing_email, service_code, line_description,
    currency, amount_mode, amount_usd, fixed_amount_jmd, manual_fx_rate,
    frequency, issue_day, due_rule, due_days, start_date, next_run_date,
    status, payment_method, payment_instructions
)
SELECT
    (SELECT id FROM public.companies ORDER BY name LIMIT 1),
    NULL,
    (SELECT id FROM public.service_plans WHERE name = 'Content Refresh' LIMIT 1),
    'Content Refresh (PLACEHOLDER - choose client)',
    'PLACEHOLDER-set-billing-email@example.invalid',
    'REFRESH',
    'Content Refresh plan - monthly website content updates',
    'JMD', 'fixed_jmd', 67.99, NULL, NULL,
    'monthly', 14, 'same_day_next_month', 30, DATE '2027-01-14', DATE '2027-01-14',
    'paused', 'wire', NULL
WHERE NOT EXISTS (
    SELECT 1 FROM public.recurring_invoice_schedules WHERE label LIKE 'Content Refresh (PLACEHOLDER%'
);

COMMIT;
