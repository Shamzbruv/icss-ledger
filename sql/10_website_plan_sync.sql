-- 10: Track which service_plans come from the public subscriptions page.
-- Additive only. The website sync inserts NEW plans; it never overwrites an
-- existing plan's price (a changed website price is stored in website_price_usd
-- and flagged for the owner to review).
BEGIN;
ALTER TABLE public.service_plans
    ADD COLUMN IF NOT EXISTS service_code text,
    ADD COLUMN IF NOT EXISTS website_plan_id text,
    ADD COLUMN IF NOT EXISTS website_price_usd numeric(12,2),
    ADD COLUMN IF NOT EXISTS source text,
    ADD COLUMN IF NOT EXISTS website_synced_at timestamptz,
    ADD COLUMN IF NOT EXISTS website_listed boolean;
CREATE UNIQUE INDEX IF NOT EXISTS service_plans_website_plan_id_unique
    ON public.service_plans (website_plan_id) WHERE website_plan_id IS NOT NULL;
COMMIT;
