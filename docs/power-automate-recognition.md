# 300 Degrees recognition: flow, list and raffle

The portal side is `recognition.js`, `recognition.css` and the Worker route
`POST /submit/recognition`. This page is the other half: the SharePoint list
on the Vitop site and the one Power Automate flow. Nothing here is built yet,
and the Worker route answers 500 until `FLOW_RECOGNITION` and
`RECOGNITION_SECRET` are both set.

## Program rules the system has to keep

From the Quarterly Peer to Peer Recognition Bonus Program (2024) and HR:

- One raffle slip per nomination. Someone nominated twelve times has twelve slips.
- A group recognition gives **every person named** their own slip.
- Only full-time hourly employees still employed at quarter end can win. The
  roster has no hourly flag, so every row arrives Eligible and HR marks the
  ones who can't win by hand at quarter end.
- The certificate needs what they did **and** how it helped.
- The raffle stays on paper: HR prints the slips, the GM draws one at the All
  Employee Safety and Information Meeting.

## SharePoint list (Vitop site, HR-only permissions)

One list holds everything, raffle winners included.

**300 Degrees Recognitions**: one row per person named.

| Column | Type | Notes |
|---|---|---|
| Reference | Text | `REC-nnnnnn`, shared by every row from one submission |
| Submitted | Date and time | |
| Quarter | Text | `2026 Q4`, worked out in **America/Chicago** time |
| Nominee | Text | As typed, first name and last initial |
| Category | Choice | Exactly the four values in `RECOGNITION_CATEGORIES` |
| What they did | Multiple lines | `description` |
| How it helped | Multiple lines | `benefit` |
| Submitted by | Text | `submitterName`, first and last name as typed |
| Language | Text | `en` or `es` |
| Source | Choice | Portal / Paper (HR keys paper certificates in here too) |
| Raffle status | Choice | Eligible (default) / Not eligible |
| Not eligible reason | Text | Salaried, part-time, left before quarter end |
| Raffle winner | Yes/No | Default No. HR ticks the winning row |

Views: This quarter, By employee, By category, Not eligible, Winners
(Raffle winner = Yes, grouped by Quarter), and **Raffle slips** (Eligible only, sorted by Submitted, columns Nominee,
Quarter, Category, Reference, which is what HR exports to print slips from).

## The flow

Trigger: *When an HTTP request is received* (premium, as the existing flows are).

1. Check `X-Portal-Secret` equals the stored secret; otherwise answer 401.
2. No roster lookup. The form asks for the submitter's first and last name
   instead of a clock number (HR, 2026-12-10), so `submitterName` goes
   straight into Submitted by.
3. Duplicate check on `_ref`: rows already exist for it, answer 200 with the
   same reference and write nothing (a retry after a timeout).
4. Compute the quarter from `_submittedAt` converted to Central time.
5. **Respond 200 `{"referenceId": _ref}` now**, before any email, as the
   maintenance flow does.
6. Apply to each of `nominees`: create one row, Raffle status Eligible. The
   flow does not match names; HR corrects eligibility by hand.

Request body as the Worker forwards it:

```json
{
  "submitterName": "Albiar Alvarez",
  "nominees": [{ "name": "Maria G." }, { "name": "Luis R." }],
  "category": "Going above and beyond",
  "description": "Stayed late to clear the jam on line 2.",
  "benefit": "Line 2 was back up before the next shift.",
  "lang": "en",
  "_ref": "REC-482913",
  "_submittedAt": "2026-12-10T18:02:11.000Z",
  "_form": "recognition",
  "_sourceIp": "203.0.113.7"
}
```

## Quarterly raffle (paper)

1. After the quarter closes, HR sets Not eligible on rows for anyone who
   can't win (salaried, part-time, left).
2. Export the view to Excel and print the slips from the Word mail-merge
   template, 10 per page, numbered.
3. Cut, and the GM draws one at the meeting.
4. HR finds that slip's row and ticks Raffle winner.

## Go-live

The flame is on every portal page in this PR (approved 2026-12-10), and
`sw.js` precaches it. Merging deploys the pages and the Worker
together, so before merging:

1. Create the SharePoint list and the flow above.
2. Add `FLOW_RECOGNITION` and `RECOGNITION_SECRET` to the Worker
   (`npx wrangler secret put ...`) and the same secret to the flow's check.
3. Send one test recognition through `/submit/recognition` and confirm the row.

Until step 2 is done, a submission returns an error and the employee sees
the save-error message (no celebration, so nobody thinks it went through).
