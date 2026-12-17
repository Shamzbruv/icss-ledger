# ICSS Ledger

A free, full-stack billing system integrated with Supabase, PDF generation, Email (Gmail), and PayPal/Bank Transfer detection.

## Prerequisites

- Node.js (v18+)
- Supabase Account (Free)
- Gmail Account (with App Password)
- PayPal Developer Account (for Webhooks)

## Setup

1. **Clone & Install**
   ```bash
   npm install
   ```

2. **Database Setup**
   - Log in to Supabase and open the SQL Editor.
   - Run `SUPABASE_FINAL_MIGRATION.sql`. It is idempotent and includes the invoice, PayPal webhook, Client Care, relationship-email, Link Hub, plan, and checklist schema used by the current server.
   - Railway deploys application code only; it does not execute Supabase SQL automatically.
   - Historical PayPal-event recovery stays safely paused until the migration's unique payment-reference check is installed; Railway rechecks it automatically every hour.

3. **Environment Configuration**
   - Rename `.env.example` to `.env`.
   - Configure `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_KEY`, `RESEND_API_KEY`, `PAYPAL_CLIENT_ID`, `PAYPAL_CLIENT_SECRET`, `PAYPAL_WEBHOOK_ID`, and `PAYPAL_MODE`. Railway must have the service-role key in `SUPABASE_SERVICE_KEY`; the backend intentionally refuses to use the public anon key in production.
   - For automated GA4 traffic analysis, set `GOOGLE_ANALYTICS_SERVICE_ACCOUNT_JSON` (or its base64 form in `GOOGLE_ANALYTICS_SERVICE_ACCOUNT_BASE64`). In Client Care, save each site's numeric GA4 **Property ID** (Admin → Property settings, usually 9–10 digits — *not* the longer Data Stream ID and not the `G-` measurement ID) and grant the service-account email Viewer access to that property. The **Test Google Analytics** button in *Edit Service* explains in plain English what is (not) working.
   - Enable the **Google Analytics Admin API** (and the Data API) for the same Google Cloud project as the service account. With the Admin API on, the system can find a missing or mistyped Property ID itself (matching the site's `G-` tag, the Data Stream ID or the domain, and only when exactly one property matches) and it refuses to show a client another business's traffic.
   - Optional: `PAGESPEED_API_KEY` adds Google's PageSpeed score to the Web Maintenance and Content Refresh reports. Without it the check is simply left out. `CARE_ALERT_EMAIL` (default: `ADMIN_EMAIL`) receives alerts about outages, expiring certificates/domains and Google Analytics set-up problems. `PUBLIC_BASE_URL` sets the link used in those alerts.
   - Set `CRON_SECRET` for protected scheduled-job requests in production.

4.  **Run the Server**
    You need **two terminal windows** open during development:

    **Terminal 1 (Public URL Tunnel)**:
    ```bash
    npx localtunnel --port 3000
    ```

    **Terminal 2 (Your Application)**:
    ```bash
    npm start
    ```
    The server will start on http://localhost:3000.

## Usage

### Creating an Invoice
1. Open http://localhost:3000 in your browser.
2. Enter the Client ID (UUID from Supabase `clients` table).
3. Add items, due date, and notes.
4. Click "Create & Send Invoice".
   - This will:
     - Save invoice to DB.
     - Generate a PDF.
     - Email the PDF to the client.

### Payment Handling
- **PayPal**: Configure your PayPal Webhook to point to `https://your-domain.com/api/paypal/webhook`.
- **Bank Transfer**: The system includes an IMAP script to check for payment emails.
  - You can run it manually or schedule it:
    ```bash
    node -e 'require("./src/services/imapService").checkEmailsForPayments()'
    ```

### Client Care reports

Each active website plan gets a weekly report (and a monthly review on the 1st). Everything in a report comes from live checks of the client's own website and Google Analytics; nothing is invented.

| Plan | What is checked and explained |
| --- | --- |
| Hosting Only | online/uptime, page speed, SSL padlock, secure forwarding, phone-friendliness, visitor statistics, how the homepage looks on Google |
| Hosting + Domain Management | + domain renewal date, DNS, business-email protection, traffic sources and devices, how easy the page is to contact |
| Web Maintenance | + security settings, insecure page items, WordPress/plugin updates, broken links, search basics, day-by-day traffic and countries |
| Content Refresh | + page-by-page review, picture descriptions, sitemap, content freshness, and content ideas based on the most-viewed pages |

- In *Client Care*, **Preview** runs the real checks and shows exactly what the client would receive (plus notes for the team that clients never see). It sends and saves nothing. **Send test to me** emails that preview to the admin only. **Run Now** emails the client.
- The wording lives in `src/services/care/`: `carePlans.js` (what each plan covers), `careExplainers.js` (plain-English explanations), `careAnalytics.js` (visitor section), `careReport.js` (scoring and report model), `careReportEmail.js` (HTML + text rendering). The checks themselves are in `src/services/checks/`.
- A Google Analytics connection problem never lowers a client's score or shows Google's error text to the client. The client sees a gentle "we're still connecting your visitor statistics" note while the team gets an alert (at most weekly) with exact steps.
- Run the tests with `npm test`.

### Partner Contracts

*Partner Contracts* in the sidebar lists the companies iCreate owns (HaloManage) and general agreements:

- **HaloManage** — four role agreements (client acquisition, accounting/payroll, 90-day interim, HR consulting).
- **Referral Contract** — the *Referral Partner Commission Agreement* for anyone who introduces clients: a flat commission (default JMD $2,000) on projects below a threshold (default JMD $120,000) and a percentage (default 5%) above it, paid within 7/14/30 business days of the client's payment clearing. Each partner's copy can be customized (amounts, threshold, percentage, payment time, notice period, optional extra terms) before sending.

Both use the same workflow as client contracts: draft → email (or copy the link) → partner views → partner signs electronically (drawn or typed) → company countersignature is applied automatically → signed PDF with audit trail emailed to the partner, owner notified. Drafts can be edited and previewed as PDF; sent agreements can be resent or voided; signed ones can be downloaded. When the Company has no address/phone for a referral partner, the signing page asks for them, plus an optional TRN and an optional witness. The agreement wording lives in `src/services/referralContractTemplate.js` (referral) and `src/services/partnerContractTemplate.js` (HaloManage); the shared routes are in `src/routes/partnerContracts.js`. Referral terms are stored in `partner_contracts.custom_terms_json` / `signer_extra_json` (see `schema_partner_contracts.sql`).

## Development

- `src/services/pdfService.js`: Customizes the PDF layout.
- `src/services/emailService.js`: Handles email transport.
- `src/services/imapService.js`: Logic for detecting bank transfer emails.

## Website structure and content management

The public website now has dedicated `/services`, `/portfolio`, `/project.html?id=…`,
`/about`, `/contact` and `/work-with-icss` pages. The homepage preserves the original
blue technology theme, founder profile and social links, full service offerings,
packages, estimator, instant quote, reviews and inquiry tools. The estimator is at
`/#project-estimator`; `/project-planner.html` provides an additional entry point.

In Command Center, use **Website & Portfolio** or **Careers & Referrals** to open
`/website-manager`. Add or edit projects, choose a category and system type, set
visibility and portfolio display order, and publish changes. The homepage automatically
previews the three most recently added published projects; editing a project does
not reset its added date. Existing projects without an added date retain their
previous display order until new projects are added. Vacancies, referral
program information and the About story use the same editor. No vacancy is
advertised until it is published. Application reviews save immediately; content
changes use the Publish button. The website refreshes published content within
30 seconds.

Content is stored under `link_hub_settings.content.website` in the existing
single-business settings document. Link Hub saves preserve website content, and
website saves preserve Link Hub settings. Optimistic revision checks reject stale
edits. Apply `schema_link_hub.sql` if the settings table is missing. It enables RLS,
revokes browser access and explicitly grants only the backend service role. The server
uses its existing service connection; management APIs use Command Center auth.
Career and referral requests are saved in `leads` with `source = 'Work with ICSS'`
and are available both in the website manager's inbox and the existing Leads UI.

When the database is unavailable, public pages use the bundled portfolio and
business story. Admin publishing and form submissions return an error instead of
acknowledging an unsaved change. Restore database availability to use live content,
applications and accounting. The server retries its database health check once a
minute after an outage.

Dedicated pages use small local CSS and JavaScript files. Older public pages
use a precompiled Tailwind stylesheet instead of the browser runtime. After changing
utility classes on those pages, run `npm run build:styles` and commit the result.
`scripts/build-public-pages.py` regenerates dedicated pages from bundled defaults
and the homepage from the complete `project-planner.html` template. It replaces
only the homepage portfolio section with managed project cards. Runtime content
changes belong in Website Manager.

Command Center loads public authentication settings from `/auth/config`, using
`SUPABASE_URL` and `SUPABASE_PUBLISHABLE_KEY` or `SUPABASE_ANON_KEY`. This endpoint
rejects service-role keys. `/auth/login` uses an isolated public client per attempt
and returns a Supabase session for browser persistence; it does not depend on an
unconfigured Express session. `/auth/check` verifies an explicit bearer token.
The Supabase project must be active for real login and data access. Mocked tests
verify the login flow and provider-outage handling without real credentials.

Run `npm test` for the regression suite. Tests use mocked services and do not post
live accounting records, submit real applications or send production emails.


## Database recovery checks

`schema_client_relationship_messages.sql` restores the durable message claim store
used by existing subscription and client relationship workers. Apply it if the
table is missing; it does not enqueue messages. Both recovery schemas preserve
existing records and restrict table access to the backend service role.

Dashboard accounting activity reads the deployed `journals` / `journal_lines`
ledger, not the retired `journal_entries` table. It displays posted entries and
sums debit lines in the ledger's base currency, JMD.

### Continuing development and contract CC copies

Client contracts can use **Continuing development - existing client** to create an addendum that preserves the earlier project agreement. Drafts remain editable and can be previewed as PDF; the additional phase's payment arrangement is accepted when the client signs. The shared HTML/PDF wording is in `continuingDevelopmentTemplate.js`.

Every contract send/resend now opens a recipient review with up to five optional CC addresses. Only the designated signer receives the signing link. A second reference email carries the PDF with the selected visible CC recipients, and the completed signed PDF is copied to them. Recipients are validated before sending; selected CC addresses are stored in the existing terms snapshot, so this feature requires no database migration. If reference-copy delivery fails after the signer invitation succeeds, the interface reports that partial delivery explicitly.

## Installable Command Center

Admin pages and `/login` link to `/command-center.webmanifest`. Use **Install app**
in the admin navigation or **Install Command Center** on the login page. Supported
browsers open the installed app in a standalone window at `/dashboard`; the
existing sign-in remains required. The install control provides browser-specific
instructions when an install prompt is not available. App shortcuts open invoices,
contracts and accounting.

`public/command-center-sw.js` has root scope because the existing admin URLs are
flat. Its explicit route allowlist handles only admin document navigations. It
caches only a generic, self-contained offline screen: invoices, credentials,
API responses, signing links and public pages are never cached by this worker.
An internet connection is required to load records or save changes.

App icons are code-native assets under `public/assets/app-icons/`. The Invoice
navigation and page header use inline SVG so they render without an icon font.

## Accounting ↔ invoice sync

The ledger follows the invoices. Every invoice event (created, edited, paid,
payment removed, deleted) runs one sync for that invoice: it compares what the
invoice says (total billed, amount paid) with what the ledger holds for it and
posts only the difference as a labelled "Ledger sync — …" journal. Nothing is
edited or deleted, and running it again posts nothing once the books agree.

- Revenue is recognised on the invoice's issue date (accrual), payments on the
  payment date (Jamaica time). Cash payments go to 1000 Cash on Hand, everything
  else to 1010 Bank. Deposits held in 2010 are applied to the invoice.
- USD invoices use the invoice's own locked rate, else the rate its revenue was
  first booked at, else the rate in Accounting settings.
- An invoice marked PAID is treated as paid in full even if "amount paid" was
  left at 0; the Accounting page flags these.
- Closed periods are never posted into; the adjustment is dated today instead.
- A sweep runs hourly (first pass two minutes after boot) to catch anything an
  event missed. Set `LEDGER_AUTO_SYNC=off` to turn the sweep off; events still sync.

Accounting → Dashboard shows the reconciliation: invoices in and out of step,
A/R per invoices vs the ledger, failed postings, and the exact journals a sync
would post (**Review fixes**). **Sync ledger** posts them. From a shell:

```bash
node scripts/repair_invoice_ledger.js          # audit only
node scripts/repair_invoice_ledger.js --apply  # post the adjusting journals
```

## Recurring invoices (wire / cash subscriptions)

Any subscription can bill itself: each **schedule** links a client to a plan (or a custom line item), and the daily job creates a normal invoice (same `INV-ICSS-###` numbering, PDF, Resend email and ledger posting as the manual form), emails it, marks it overdue when unpaid past the due date, and sends polite reminders until you mark it paid. Payment method is per schedule: **wire** or **cash**. No late fees are added.

### How it works
- **Schedules** (`recurring_invoice_schedules`, migration `sql/09_recurring_invoices.sql`): client, plan, line item, amount mode, frequency (monthly/quarterly/yearly), issue day (29–31 fall back to the month's last day), due rule (same day next month, or N days after issue), start/end, status (active/paused/cancelled/ended), payment method + optional instructions override, notes template, reminder settings.
- **Amount modes:** `fixed_jmd` — enter the USD price and *your* USD→JMD rate; the JMD amount is computed once (half-up to the cent, e.g. 67.99 × 159.09 = J$10,816.53) and stays fixed until you edit it. `usd_converted` — re-converted at each invoice using the free open.er-api.com mid-market rate; if that fails, the last stored rate is used and you're warned. `fixed_usd` — bill in USD. The rate, source and date used are stored on each invoice.
- **Idempotent:** one invoice per schedule per billing period (unique index + pre-check). Running the job many times a day is safe. If runs were missed, only the latest period is invoiced and the skipped dates are reported to you.
- **Reminders** (only while Unpaid/Partial, stop the moment it's Paid): 7 days before due, on the due date, 3 and 7 days after (you're CC'd from day 7), then weekly to a maximum of 4 overdue notices. Each reminder kind is logged once per invoice (`recurring_invoice_email_log`), so none repeat. Pause per invoice from the Recurring Invoices page.
- **Website plans are auto-detected** from `subscriptions.html` (live page, falling back to the deployed copy) at the start of every daily run and when the Recurring Invoices page opens. A plan added to the website is inserted into `service_plans` (migration `sql/10_website_plan_sync.sql`) and appears in the plan picker and the invoice **Service Type** list. A changed website price is **flagged, never applied** to the stored plan or existing schedules.

### Environment variables
| Variable | Purpose |
|---|---|
| `RESEND_API_KEY` | Existing email provider (required to send). |
| `CRON_SECRET` | Protects `POST /api/jobs/recurring-billing` (header `x-cron-secret`). |
| `RECURRING_BILLING_ADMIN_EMAIL` | You: run summaries, CC on firm overdue notices. |
| `RECURRING_PROOF_OF_PAYMENT_EMAIL` | Address clients email wire proof to (defaults to the admin email). |
| `RECURRING_WIRE_INSTRUCTIONS` | Default wire instructions (bank, account name/number, SWIFT, branch). Use `\n` for new lines. Schedules can override. |
| `RECURRING_CASH_INSTRUCTIONS` | Optional default cash instructions. |
| `RECURRING_BILLING_TEST_RECIPIENT` | Development safety valve: redirects **every** recurring-billing email to this address. Leave empty in production. |
| `RECURRING_BILLING_DRY_RUN` | `true` makes the CLI job dry-run. |
| `WEBSITE_SUBSCRIPTIONS_URL` | Optional; defaults to https://icreatesolutionsandservices.com/subscriptions.html |
| `EMAIL_AUDIT_BCC` | Existing: BCC copy of every email. |

Bank details are never stored in source: they come from the env var or the schedule.

### Scheduler (Railway)
Add a second Railway service from this repo, set its config-as-code path to `railway.cron.toml` (runs `node scripts/runRecurringBilling.js` at `0 13 * * *` UTC = 08:00 America/Jamaica), and give it the same variables as the web service. Manual runs:
```bash
node scripts/runRecurringBilling.js --dry-run
```
```bash
curl -X POST -H "x-cron-secret: $CRON_SECRET" "https://<your-app>/api/jobs/recurring-billing?dryRun=true"
```
In the app, **Recurring Invoices → Dry run today's job** does the same while signed in.

### Add a recurring client
1. Command Center → **Recurring Invoices → + New schedule**. Pick the client and plan (price and service type fill in), choose wire or cash, enter your rate for a fixed JMD amount, set the issue day and due rule.
2. Save (schedules start **paused**), click **Preview next** to see the exact invoice, notes and email, then **Resume**. Resume is blocked until there is a client, a real billing email, an amount and (for wire) instructions.
3. **Run now** bills the next period immediately; it never duplicates a period.

### Mark an invoice paid
Recurring Invoices → recurring invoice → **Record payment**: date received, net amount received, method, reference, notes. A full amount marks it **Paid** (reminders stop, optional thank-you receipt with PDF). A smaller amount marks it **Partial** and shows the shortfall (e.g. wire fees) so you can decide whether to follow up; reminders continue for the balance. Payments are posted to the ledger (wire → bank 1010, cash → 1000).

## ICSS Family Finance (household planning assistant)

A shared household budget for the family, in its own space at **`/family/`** with its own sign-in screen and look. It has no Command Center menu and no links back to it; it runs on the same Railway service and the same Supabase project. The old `/family-finance` address redirects there. Ask in plain words, typed or spoken, for example *"We need groceries this week, but we also need J$200,000 for the hospital. How much can we afford to spend?"*. It answers from the household's own records: account balances, bills and loans, expected income, the hospital goal, the grocery list and the baby checklist. It never moves money and never makes up prices or income.

### How it works
- **Tables:** migration `sql/11_family_finance.sql` adds 16 `ff_*` tables (households, members, accounts, income, obligations, goals, grocery items/prices/lists, baby items, transactions, allocations, conversations, messages, pending actions), all with RLS on. The server reaches them only through the service key, and every request is scoped to the signed-in user's household.
- **Calculations are deterministic** (`src/services/familyFinance/engine.js`): integer cents, half-up rounding, America/Jamaica dates. Each figure is labelled **confirmed** (entered or confirmed by you), **estimate** (worked out from recorded prices or expected income) or **to be confirmed** (missing). A budget built from estimates is never presented as verified.
- **Priority order:** (1) food and medical essentials, (2) hospital and baby, (3) required bills and loans, (4) tithes and commitments per your rule, (5) flexible repayments such as family rent arrears, (6) emergency savings and other goals, (7) optional spending. This order bends to dates: a required bill due before the next reliable income is paid before this period's hospital savings when the hospital payment falls later. Essentials are never pushed down. When money doesn't cover the essentials, a **survival budget** is shown.
- **Groceries:** a reusable household item list with essential/optional flags, substitutes and minimum quantities. You record real prices (store, date, receipt or your own entry); the planner never guesses one. Checking a list against the safe budget drops optional items first, then tries cheaper substitutes, then smaller quantities, and names any essential food shortfall. **Finish shopping** records what you actually spent.
- **Hospital goal:** seeded at J$200,000 for Feb–Mar 2027. The saved amount and the deadline are "to be confirmed" until you enter them. The page shows what remains, the time left and the amount needed per week and per month, and recalculates as things change. When the goal can't be reached it explains the gap and offers options without counting on new income.
- **Baby checklist:** stages (before delivery, shortly after, can wait, optional), groups (clothing, diapers, hygiene, sleeping, transport, feeding, other) and status (needed, owned, gifted, borrowed, purchased). Nothing is assumed to be bought new.
- **Money came in:** suggests a split across essentials, upcoming bills, hospital, baby, required debt, tithe, flexible debt, savings and remaining. You can accept it, change it or reject it. It records a plan only; you move the money yourself.
- **Changes need your confirmation:** anything the assistant wants to save (a price, a payment, a new balance, a goal update) is shown first as a pending change with **Confirm / Cancel**. That always applies to voice input. Each pending change can be confirmed only once.
- **First-run questionnaire:** the first time the household opens the space, it asks about the situation one topic at a time:
  - who is in the household
  - the baby and the hospital (due date, cost, amount saved, when payment is due)
  - money on hand, with any money set aside for the hospital
  - income, and how sure each source is
  - bills, loans and flexible debts such as rent owed to family
  - the weekly food minimum, the tithe rule, the usual groceries with prices paid, and baby items already owned, gifted or borrowed

  Before anything is saved it reads back what it understood, with confirmed/estimate labels, a "still to confirm" list and a first plan built from those answers. **Looks right — save it** then fills in the accounts, income, bills, grocery list, prices, hospital goal, baby checklist and household rules. **Our answers** reopens the questionnaire filled in from what is saved. Answering again updates the same records: rows you leave out are switched off, not deleted, and nothing is duplicated. Code: `src/services/familyFinance/onboarding.js`, `public/family/onboarding.js`.
- **Sharing and sign-ins:** the first person to open the space creates the household. In **Money setup → Household members** the owner creates a sign-in for their spouse: email, name and a temporary password. That account is marked `family_only` (in Supabase `app_metadata`, which only the server can set). The server refuses every Command Center API request from it, and the Command Center login sends it to `/family/`. A spouse who already has a sign-in keeps their own password and joins the household. Anyone can change their password from the account menu.

### Assistant brain
With `ANTHROPIC_API_KEY` set, Claude (`claude-opus-5-5` by default) handles the conversation. It can only call read-only planning tools that run the same engine, plus a "propose a change" tool that creates a pending change. Without a key, or if a call fails, the built-in rule-based planner answers instead and gives the same numbers. Voice uses the browser's speech recognition (Chrome/Edge/Safari); no audio is sent to the server.

| Variable | Purpose |
|---|---|
| `ANTHROPIC_API_KEY` | Optional. Turns on the Claude conversation. Without it the built-in planner answers. |
| `FAMILY_ASSISTANT_MODEL` | Optional model override (default `claude-opus-5-5`). |
| `FAMILY_ASSISTANT_EFFORT` | Optional: `low`, `medium` (default) or `high`. |
| `FAMILY_ASSISTANT_FALLBACKS` | `off` disables Claude's server-side refusal fallback (on by default). |
| `FAMILY_ASSISTANT_AI` | `off` forces the built-in planner even when a key is set. |

### First setup
1. Run `sql/11_family_finance.sql` in Supabase (already applied to the ICSS Ledger project).
2. Open `https://<your-site>/family/`, sign in, and answer the questionnaire. Check the read-back, then save.
3. Create your spouse's sign-in under **Money setup → Household members**. Fill in anything listed under *Still to confirm* when you know it (**Our answers** or the tabs).
