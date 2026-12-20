# Demo Academy seed, ingestion and traffic

Run from the repository root after `pnpm db:migrate`. Use a disposable synthetic database. The seed and ingest commands read `DATABASE_URL`.

## Seed

```sh
pnpm exec tsx --env-file-if-exists=.env scripts/seed/seed.ts --json
pnpm exec tsx --env-file-if-exists=.env scripts/seed/seed.ts --reference-date 2027-03-01 --prune
```

The generator reads `examples/demo-academy/seed` or `--dir`. The seed and WIB calendar date determine the rows, including audit timestamps. Changing the date keeps the primary keys and moves the calendar. Each batch counts only sessions before midnight in Asia/Jakarta as held.

| Default seed 20261217 on 2026-12-17           |         Count |
| --------------------------------------------- | ------------: |
| Courses / sessions                            |       5 / 246 |
| Students / minors / guardians                 | 300 / 54 / 54 |
| Bookings / attendance marks                   | 2,592 / 1,582 |
| Paused / rescheduled students                 |       12 / 24 |
| Consent records / opt-outs / suppressions     | 755 / 19 / 23 |
| Sales leads / booked / opted out              |   60 / 23 / 4 |
| Students with at least two recent misses      |            42 |
| Holdout assignments across all students       |            56 |
| Eligible before holdout / treatment / holdout |   32 / 24 / 8 |
| Weekly treatment candidate limit              |            20 |

Each minor has one guardian and no direct contact details. Retention requires misses in both latest countable sessions, no active pause, a verified adult contact, active retention consent and no opt-out. Excused pauses and reschedules neither count nor reset the streak. Adult contact verification is stored in `sis.students.contact_verified_at` and session platforms in `sis.sessions.platform`. A schedule with a missing platform goes to staff. The profile simulates holdout and 30-day return outcomes. It assumes no recent outreach or human takeover. The weekly total caps eligible treatment students. This command never queues outreach. The live scan still needs stored eligibility history, frequency limits, quiet hours and staff approval.

### Safety and reruns

- Display names use numbered Demo Student, Demo Guardian and Demo Tutor labels. Phones follow `+620000RRNNNNN`. The zeros after the country code make these invalid subscriber numbers despite passing a syntax check. Role codes are 11 for students, 21 for guardians, 31 for visitors and 41 for sales leads. Never normalize or dial them.
- Telegram IDs use `synth_learner_NNNN`, `synth_learner_gNNNN` or `synth_lead_NNNN`, with no numeric ID or username marker. Web leads use `synth_web_lead_NNNN`. Emails use `synthetic.demo-academy.example`. Web opt-outs use synthetic visitor keys. A guardian's sequence follows the student ID.
- A transaction locks the seed tables against concurrent writes. `sis.seed_ownership` is created by migration 0002, so the seed needs no schema privileges and refuses to run on an unmigrated database. It stores the table name, row UUID and a SHA-256 digest of each row written. Keep it with the data when restoring. Migration 0002 re-stamps digests of unedited student and session rows seeded before its new columns existed.
- An unchanged rerun inserts and updates zero rows. New input can update untouched seed records. An untracked ID collision or an operator edit to a targeted SIS row aborts the transaction. Existing suppressions for the same channel and chat always win. A suppression ID collision with another chat aborts the transaction. Leads must have matching numbered contacts and each revoked lead must have a suppression. Pruning retains suppressions for revoked leads that remain in the database. Earlier seeds without ownership records require a fresh demo database or an explicit operator reconciliation.
- By default, stale rows stay. Use `--prune` when replacing a cohort. It deletes only previously written records whose stored hash still matches. It leaves edited records and parents with remaining dependents in place. Check these before using the generated summary as a database count.

## Knowledge base

```sh
pnpm exec tsx --env-file-if-exists=.env scripts/seed/ingest.ts --fake-embedder
pnpm exec tsx --env-file-if-exists=.env scripts/seed/ingest.ts
```

Use the first command only for offline smoke tests. It writes fake vectors. Re-ingest with the configured provider before serving real queries. The second command reads `LLM_EMBEDDING_MODEL`, `LLM_EMBEDDING_DIMENSIONS` (768) and the provider privacy policy. Both use normalized `real[]` vectors.

The directory is authoritative. The default is `examples/demo-academy/kb`. Only set `--dir` to a complete KB because omitted, draft and expired documents are removed. Published staff documents retain their audience. Unchanged documents retain their revision. A changed embedding model triggers fresh embeddings.

## Traffic

```sh
pnpm exec tsx scripts/seed/traffic.ts --messages 20
pnpm exec tsx scripts/seed/traffic.ts --send --base-url http://127.0.0.1:3000 --rate 30 --minutes 60 --concurrency 4
```

Dry run is the default. Only `--send` enables requests and `--dry-run` takes precedence. Use an HTTP(S) origin with `127.0.0.1`, `[::1]` or `localhost` (pinned to IPv4 loopback). Redirects, credentials and remote targets are refused. Plans and reports omit message text and session tokens.

`--rate` specifies average messages per minute (default 12, maximum 600). Sessions and messages each have a 100 ms minimum gap. Use up to 100 interleaved conversations and 100,000 messages. The replay counts HTTP 429 responses without retrying. `--llm=mock|ollama|live` labels the report only. Configure the local runtime separately and verify its route before using `--send`. A mock label alone cannot prevent provider calls.
