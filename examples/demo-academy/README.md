# Demo Academy (Fictional Reference Business)

> **Fictional data notice:** Everything in this directory — the business name "Demo Academy", its courses, prices, schedules, policies, contact handles, email addresses, and all synthetic student/cohort parameters — is **100% fictional**. It exists solely as a realistic, zero-PII reference workload to demonstrate and test **Keel**.

## Business Profile

**Demo Academy** is a fictional Indonesian online live-course provider serving learners across Indonesia (all schedules in **WIB / UTC+7**).

- **Format:** Small-cohort online live classes via Zoom or Google Meet, with session recordings available for 90 days after each batch ends.
- **Course catalog:** 5 practical courses spanning graphic/UI design, spreadsheet & data analysis, practical English conversation, public speaking & presentation, and a youth creative design track (ages 13–17, with verified guardian consent).
- **Volume profile (synthetic target):** ~300 active students, 30–80 inbound support chats per day, and at most 20 retention check-in candidates per week.
- **Office hours:** Monday–Friday, **09:00–17:00 WIB** (closed Saturdays, Sundays, and Indonesian national holidays).
- **Staff channel:** Operational staff handle handoffs, dispute escalations, and retention message approvals via **Telegram** (a staff group set per deployment; no public handle is published) and the fictional email `halo@demo-academy.example`.
- **Customer channels:** Web chat simulator (primary demo), Telegram Bot API, and WhatsApp Cloud API (test number only).
- **Quiet hours & opt-out:** No proactive outbound messages are sent during 20:00–08:00 WIB. Replying `berhenti` or `stop` immediately suppresses automated outbound messages.

## Agents Demonstrated

| Agent | Responsibility | Human Gate |
|---|---|---|
| **Support** | Answers FAQs from `kb/` with citations, checks a student's own schedule, and escalates disputes or admin requests | Handoff to staff on request, low confidence, refund exception, or dispute |
| **Sales follow-up** | Sends one scope-limited follow-up to leads who asked about a course without booking, using catalog prices only | Stops immediately on opt-out |
| **Retention** | Daily scan for students with 2+ missed sessions (excluding approved pauses and reschedules), verified adult/guardian contact, and consent | Every retention check-in requires staff approval in Telegram; 20% randomized holdout tracks 30-day return rate |

## Directory Contents

- [`kb/`](kb/): 14 Markdown knowledge base documents with YAML front matter (`id`, `title`, `owner`, `audience`, `status`, `effective_date`, `review_date`, `lang`), including:
  - 12 `public` + `published` documents (10 in Bahasa Indonesia, 2 in English)
  - 1 `staff` + `published` handoff SOP (must never be served to public users)
  - 1 `public` + `draft` unreleased promo document (must never be served until published)
- [`seed/`](seed/): Synthetic seed definitions consumed by the seed generator:
  - [`courses.json`](seed/courses.json): Course definitions and prices matching `kb/01-katalog-kursus-dan-harga.md`
  - [`session-templates.json`](seed/session-templates.json): Recurring live-class schedule templates (WIB)
  - [`cohort.config.json`](seed/cohort.config.json): Generator parameters (~300 students, attendance patterns, 2+ missed-session share, guardians for minors, consent ratios, and retention holdout ratio)
