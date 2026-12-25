# SeedScout — Automated Startup & Remote-Job Intelligence Pipeline

A zero-cost, serverless pipeline that aggregates **13 live startup-funding feeds and remote job boards**, deduplicates them in **Neon PostgreSQL**, enriches and scores fit with **Groq LLM (JSON mode)**, and pushes high-signal leads to **Discord** and a dual-tab **Google Sheet** every day at **1:00 PM IST**.

> **Built to solve a real workflow bottleneck:** Early-stage Seed startups rarely post junior/intern roles on public job boards—and remote aggregators bury matching opportunities under senior/US-only noise. SeedScout automates discovery, deduplication, and scoring in the cloud with **$0 infrastructure cost** and **0 local RAM overhead**.

<!-- Add a screenshot of your SeedScout Tracker Google Sheet + a 45s Loom link once uploaded! -->
<!-- ![SeedScout Tracker Preview](./docs/tracker-preview.png) -->
<!-- **45-Second Demo:** [Watch Loom Walkthrough](YOUR_LOOM_LINK) -->

---

## Architecture

```text
  Google Apps Script Time Trigger (Daily 1–2 PM IST)
           │  POST /dispatches (GitHub Actions REST API)
           ▼
┌─────────────────────────────────────────────────────────────────────────┐
│                    GitHub Actions Runner (scout.js)                     │
│                                                                         │
│  1. Startup Feeds (5)                 2. Remote Job APIs (8)            │
│     • HN Launch & Show HN (Algolia)      • HN Who Is Hiring (Algolia)   │
│     • US / EU / India Seed RSS           • Himalayas (5-page cursor)    │
│                                          • Arbeitnow EU (2 pages)       │
│                                          • Remotive, Jobicy, WWR,       │
│                                            RemoteOK, Working Nomads     │
│                                                                         │
│  3. Pre-Filter & Dedup ──► In-memory seenSet + Neon PostgreSQL          │
│                            (`ON CONFLICT DO NOTHING` across 2 tables)   │
│                                                                         │
│  4. Enrich & Score     ──► Homepage + /privacy HTML extraction          │
│                            (filters .example dummy emails)              │
│                            ──► Groq API (openai/gpt-oss-20b, JSON mode) │
│                            ──► 3x exponential backoff + timeout guard   │
└───────────────────────────┬──────────────────────────┬──────────────────┘
                            │                          │
        (fit_score >= 7)    ▼                          ▼ (fit_score >= 7)
                   Discord Webhook             Google Apps Script (doPost)
                 (1.5s rate pacing)            (Upsert by Apply Link into
                                                Sheet1 + Jobs tabs)
```

---

## Key Engineering Highlights

* **Evolution From Local Prototype to Serverless Cloud:** Originally prototyped visually using **Docker Compose (`n8n` + `PostgreSQL 16`)**, then migrated to **Node.js 20 + GitHub Actions + Neon Serverless Postgres** to eliminate 24/7 local Docker RAM overhead and laptop-sleep missed schedules.
* **Zero-Duplicate Guarantee & Cost Protection:** Pre-loads existing keys from `seen_startups` and `seen_jobs` into memory (`Set`) before per-source capping—preventing top-N starvation—backed by PostgreSQL `UNIQUE` constraints and parameterized `INSERT ... ON CONFLICT DO NOTHING` queries (**0 duplicate LLM calls**).
* **Fault Isolation & Rate-Limit Resilience:**
  * Every external API/RSS source runs inside isolated `try/catch` blocks with **8–9s `AbortSignal.timeout`** guards.
  * **Groq (`openai/gpt-oss-20b`)** and **Discord Webhooks** use **3x exponential backoff (`3000ms * attempt`)** and **1.5s pacing** to prevent `429` drops.
  * Unhandled per-item failures write cleanly into a PostgreSQL `failed_runs` dead-letter table instead of crashing the batch.
* **Bypassing OAuth Expiry & Cron Drift:** Instead of managing expiring local OAuth tokens or waiting on GitHub’s delayed `schedule:` queue, a **Google Apps Script** `doPost` webhook upserts directly into Google Sheets (`Sheet1` & `Jobs`), while an Apps Script Time-Driven Trigger reliably dispatches the GitHub workflow daily between **1:00–2:00 PM IST**.

---

## Data Sources (13 Live Feeds)

| Pipeline | Sources | Filtering & Pagination |
| :--- | :--- | :--- |
| **Seed & Launch Startups (`Sheet1`)** | Hacker News `Launch HN`, `Show HN`, US (`TechCrunch`/`FinSMEs`/`AlleyWatch`), EU (`EU-Startups`/`Tech.eu`/`Sifted`/`UKTN`), India (`Entrackr`/`Inc42`/`YourStory`) | Unescapes HN HTML entities to resolve real startup URLs; extracts public & `/privacy` emails; rejects dummy `.example`/`.test` addresses; tags regional outreach windows (`INDIA` / `EU` / `US`). |
| **Remote Jobs (`Jobs` tab)** | `HN Who Is Hiring`, `Himalayas`, `Arbeitnow EU`, `Remotive`, `Jobicy`, `We Work Remotely`, `RemoteOK`, `Working Nomads` | Cursor pagination on Himalayas (`5 pages = 100 jobs`), 2-page EU scan on Arbeitnow (`200 jobs`); strict title/tag filter dropping senior/management/sales/US-only postings before LLM scoring. |

---

## Real Bugs Encountered & Fixes

| Incident / Failure | Root Cause | Fix Applied |
| :--- | :--- | :--- |
| **Cloudflare `403` on startup blogs** | Direct RSS requests blocked by bot protection on datacenter IPs | Routed regional funding queries through Google News RSS (`site:...`) with isolated error handling. |
| **Groq `404 model_not_found`** | Deprecated model ID in initial config | Queried `/openai/v1/models` against live key and switched to active `openai/gpt-oss-20b` (`json_mode`). |
| **Discord `429` burst failures** | Sending all high-fit leads concurrently in `<1s` | Added sequential `1500ms` pacing + `3x` exponential retry loop on `429`. |
| **Top-N starvation across runs** | Per-source `count >= 5` cap broke *before* checking Postgres duplicates | Loaded `seenSet` from Neon Postgres upfront so already-seen top items are skipped while scanning deeper. |
| **Dummy emails & stale placeholders** | Credential/auth startups listed `name@acme.example` in landing-page examples | Added `.example`/`.test` domain exclusion and deterministic fallback timing tags when LLM returns `Unknown`. |
| **GitHub Actions `schedule` drift** | Free `cron` runs delayed or skipped during peak UTC slots | Added a daily Google Apps Script time-driven trigger calling GitHub’s `workflow_dispatch` REST API. |

---

## Quick Setup ($0 Stack)

### 1. Database (Neon PostgreSQL)
Create a free project at [neon.tech](https://neon.tech) and run the table definitions (`seen_startups`, `seen_jobs`, `failed_runs`) in the Neon SQL Editor.

### 2. Google Sheets Endpoint
Create a Google Sheet with two tabs (`Sheet1` and `Jobs`), paste the `Code.gs` Apps Script webhook (`Extensions -> Apps Script`), deploy as a Web App (`Execute as: Me`, `Access: Anyone`), and configure a daily time-driven trigger if desired.

### 3. GitHub Secrets
Add these 5 repository secrets under **Settings -> Secrets and variables -> Actions**:
* `DATABASE_URL` — Neon Postgres connection string
* `GROQ_API_KEY` — Free Groq API key
* `DISCORD_WEBHOOK_URL` — Discord channel webhook
* `SHEET_WEBHOOK_URL` — Deployed Apps Script Web App URL
* `SHEET_SECRET` — Shared secret verified inside `doPost(e)`

### 4. Run
Trigger manually anytime via **Actions -> SeedScout Daily Run -> Run workflow**, or let the daily schedule handle it automatically.

---

## Tech Stack
* **Runtime & Language:** Node.js 20 (ESM), JavaScript
* **Database:** Neon Serverless PostgreSQL (`pg`)
* **AI Scoring:** Groq REST API (`openai/gpt-oss-20b`, JSON mode)
* **Automation & Hosting:** GitHub Actions, Google Apps Script, Discord Webhooks
* **Initial Prototype:** Docker Compose, n8n, PostgreSQL 16
