# 300 Degrees recognition: build guide

The click-by-click version of `power-automate-recognition.md`. That page says
*what* the lists and flow must do. This one is the build: create three
SharePoint lists, build one flow, connect it to the Worker, then print the
first quarter's slips from the Word template.

Budget about two hours. Nothing here touches the live portal: the Worker
route stays dormant until both secrets are set, and the flame stays unlinked
until go-live is approved separately.

Files that go with this guide:

| File | What it is |
|---|---|
| `docs/recognition/raffle-slips-template.docx` | Word mail-merge template, 10 numbered slips per Letter page |
| `docs/recognition/sample-raffle-export.csv` | 23 made-up rows in the export's exact column names, to test the template |
| `docs/recognition/trigger-schema.json` | Paste into the HTTP trigger's *Request Body JSON Schema* |

---

## Part 1: SharePoint lists (Vitop site)

Build all three on the **Vitop** site with *New > List > Blank list*.

> **Name columns without spaces first, then rename.** A column created as
> `What they did` gets the internal name `What_x0020_they_did`, and that ugly
> name is what filters and expressions use. Create it as `WhatTheyDid`, save,
> then rename the display name to *What they did*. The internal name never
> changes, so every filter in this guide uses the no-space names.

### 1a. `300 Degrees Recognitions`: one row per person named

Rename the built-in **Title** column to **Nominee** (it stays `Title`
internally, and it stays required).

| Create as (internal) | Rename to | Type | Settings |
|---|---|---|---|
| `Title` | Nominee | Single line of text | Built in. Required. |
| `Reference` | Reference | Single line of text | **Indexed** (List settings > Indexed columns). Not unique: a group shares one. |
| `Submitted` | Submitted | Date and time | Include time: Yes |
| `Quarter` | Quarter | Single line of text | Holds `2026 Q4` |
| `Category` | Category | Choice | Exactly these four, one per line, no default:<br>`Going above and beyond`<br>`Helped with`<br>`Great Idea`<br>`Needed help and` |
| `WhatTheyDid` | What they did | Multiple lines of text | Plain text |
| `HowItHelped` | How it helped | Multiple lines of text | Plain text |
| `SubmittedBy` | Submitted by | Single line of text | Roster display name |
| `SubmitterClock` | Submitter clock number | Single line of text | Text, so leading zeros survive |
| `Language` | Language | Single line of text | `en` or `es` |
| `Source` | Source | Choice | `Portal`, `Paper`. Default: `Paper` (so a row HR keys in by hand is right without thinking; the flow always sets `Portal`) |
| `RaffleStatus` | Raffle status | Choice | `Eligible`, `Not eligible`. Default: `Eligible` |
| `NotEligibleReason` | Not eligible reason | Single line of text | |

The category spellings must match the Worker's `RECOGNITION_CATEGORIES`
character for character, including the capital I in *Great Idea*.

**Views** (*All items* dropdown > *Create new view*):

| View | Filter | Sort / group | Columns |
|---|---|---|---|
| This quarter | Quarter is equal to `2026 Q4` | Submitted, newest first | all |
| By employee | none | Group by Nominee | Nominee, Quarter, Category, Submitted |
| By category | none | Group by Category | Nominee, Quarter, Submitted |
| Not eligible | Raffle status is equal to `Not eligible` | Quarter | Nominee, Quarter, Not eligible reason |
| **Raffle slips** | Quarter is equal to `2026 Q4` **and** Raffle status is equal to `Eligible` | Submitted, oldest first | **Nominee, Quarter, Category, Reference** (only these four, in this order) |

SharePoint views cannot work out "the current quarter" on their own, so the
two quarter filters are edited once a quarter (ten seconds: *Edit current
view*, change the text). The Raffle slips view's four columns are exactly the
merge fields in the Word template; keep their display names as they are.

### 1b. `300 Degrees Not Raffle-Eligible`

The short list HR keeps of people who can be nominated but cannot win
(salaried, part-time). Rename **Title** to **Name**.

| Create as | Rename to | Type |
|---|---|---|
| `Title` | Name | Single line of text (required) |
| `Reason` | Reason | Single line of text |

Type names the way nominations spell them: first name and last initial with a
period (`Maria G.`). The flow compares them ignoring capitals and spaces at the
ends, nothing fuzzier, so `Maria G` without the period would not match. The
quarter-end check (step 1 of Part 4) catches anything this misses.

### 1c. `300 Degrees Raffle History`

Rename **Title** to **Quarter**.

| Create as | Rename to | Type |
|---|---|---|
| `Title` | Quarter | Single line of text (required), e.g. `2026 Q4` |
| `SlipsPrinted` | Slips printed | Number, 0 decimals |
| `WinningSlip` | Winning slip number | Number, 0 decimals |
| `Winner` | Winner | Single line of text |
| `WinnerReference` | Winner reference | Single line of text (the `REC-` on the slip) |
| `MeetingDate` | Meeting date | Date only |
| `RecordedBy` | Recorded by | Person |
| `Notes` | Notes | Multiple lines of text |

### 1d. Permissions: HR only

For **each** of the three lists: *Settings (gear) > List settings >
Permissions for this list > Stop Inheriting Permissions*, then remove the
site's *Members* and *Visitors* groups and *Grant Permissions* to HR with
*Edit*. Keep yourself (Owners). The flow runs on your SharePoint connection,
so it keeps working after this.

---

## Part 2: the flow

*My flows > New flow > Instant cloud flow > skip >* trigger **When an HTTP
request is received**. Name it **Portal - 300 Degrees Recognition**.

Action names below matter: the expressions refer to them. Rename each action
as you add it (… > *Rename*) **before** writing any expression that points
at it.

Where a value is in `monospace` and starts with a function name, it goes in
the **Expression (fx)** tab, not typed as text. That is the
`Select_attachments` lesson from the maintenance flow: typed as text it
becomes a string with `@{…}` around it.

### Trigger

- *Who can trigger the flow*: **Anyone** (as the other portal flows; the
  shared secret below is the lock).
- *Method*: POST.
- *Request Body JSON Schema*: paste `docs/recognition/trigger-schema.json`.

### 1. `Check_secret` (Condition)

- Left: `triggerOutputs()?['headers']?['X-Portal-Secret']`
- *is equal to*
- Right: the secret you will also set as `RECOGNITION_SECRET` in the Worker.
  Generate a fresh one (any 32+ random characters); do not reuse
  `TIMEOFF_SECRET`.

**False** branch:

- `Respond_unauthorized` (Response): Status `401`, Body
  `{"error": "unauthorized"}`
- `Stop_unauthorized` (Terminate): Status *Succeeded*

True branch: empty. Everything else goes **below** the condition, not
inside it.

### 2. `Get_roster_entry` (SharePoint, Get items)

**Copy this action from the time-off validation flow** (… > *Copy to my
clipboard*, then *+ > My clipboard* here). It already points at the roster
list with the right clock-number column. Then set:

- *Filter Query*: same as in the validation flow, with the value
  `@{triggerBody()?['clockNumber']}`
- *Top Count*: `1`

The Worker only lets digits through `clockNumber`, which is what keeps that
filter safe. (Same note as the validation flow.)

### 3. `Check_on_roster` (Condition)

- Left: `length(body('Get_roster_entry')?['value'])`
- *is equal to*
- Right: `0`

**True** branch (not on the roster):

- `Respond_not_found` (Response): Status `404`, Body `{"found": false}`
- `Stop_not_found` (Terminate): *Succeeded*

The Worker turns that 404 into "That time clock number was not recognized",
so the 404 has to come **before** anything is written.

### 4. Variables and computed values (all at the top level)

| Action | Type | Value (Expression tab) |
|---|---|---|
| `Init_varRef` | Initialize variable, String, name `varRef` | `triggerBody()?['_ref']` |
| `Init_varSubmitter` | Initialize variable, String, name `varSubmitter` | `first(body('Get_roster_entry')?['value'])?['DisplayName']` ← **use the same roster column the validation flow returns as `displayName`** |
| `Local_time` | Compose | `convertTimeZone(triggerBody()?['_submittedAt'], 'UTC', 'Central Standard Time')` |
| `Quarter` | Compose | `concat(formatDateTime(outputs('Local_time'), 'yyyy'), ' Q', string(add(div(sub(int(formatDateTime(outputs('Local_time'), 'MM')), 1), 3), 1)))` |
| `Nominee_names` | Select | From: `triggerBody()?['nominees']`. Switch *Map* to **text mode** (the small T icon), value: `item()?['name']` |

`Central Standard Time` is Windows' name for Central time and handles
daylight saving. A recognition sent at 11:30 PM on 31 December lands in Q4,
not the next year's Q1.

Quick check of the quarter formula: month 01–03 → Q1, 04–06 → Q2, 07–09 →
Q3, 10–12 → Q4.

### 5. `Check_category` (Condition)

Defence in depth behind the Worker's own check.

- Left: `createArray('Going above and beyond', 'Helped with', 'Great Idea', 'Needed help and')`
- *contains*
- Right: `triggerBody()?['category']`

**False** branch:

- `Respond_bad_category` (Response): `400`, `{"error": "invalid category"}`
- `Stop_bad_category` (Terminate): *Succeeded*

### 6. `Check_existing_reference` (SharePoint, Get items)

- List: **300 Degrees Recognitions**
- *Filter Query*: `Reference eq '@{variables('varRef')}'`
- *Top Count*: `1`

### 7. `Check_already_saved` (Condition)

- Left: `length(body('Check_existing_reference')?['value'])`
- *is greater than*
- Right: `0`

**True** branch (a retry of something already saved):

- `Respond_already_saved` (Response): `200`, Body
  `{"referenceId": "@{variables('varRef')}"}`
- `Stop_already_saved` (Terminate): *Succeeded*

The Worker reuses the page's reference when an employee retries after a
timeout, so this is what keeps a double tap from becoming double slips.

### 8. `Respond_accepted` (Response)

- Status `200`
- Headers: `Content-Type` = `application/json`
- Body: `{"referenceId": "@{variables('varRef')}"}`

This answers the employee now. The flow keeps running after a Response, so
the writes below happen after the connection closes, the same split the
maintenance flow uses. The Worker gives up after 30 seconds; this keeps the
answer well inside that.

### 9. `Scope_Save` (Scope)

Inside it, in order:

**9a. `Get_not_eligible`** (SharePoint, Get items): list **300 Degrees Not
Raffle-Eligible**, *Top Count* `500`.

**9b. `For_each_nominee`** (Apply to each), input
`triggerBody()?['nominees']`. *Settings > Concurrency control*: **On,
degree 1**, so a group's rows go in in the order they were typed.

Inside the loop:

- **`Find_not_eligible`** (Data Operation, Filter array)
  - From: `body('Get_not_eligible')?['value']`
  - *Edit in advanced mode*:
    `@equals(toLower(trim(item()?['Title'])), toLower(trim(items('For_each_nominee')?['name'])))`
- **`Create_recognition`** (SharePoint, Create item), list **300 Degrees
  Recognitions**:

| Field | Value (Expression tab) |
|---|---|
| Nominee | `trim(items('For_each_nominee')?['name'])` |
| Reference | `variables('varRef')` |
| Submitted | `triggerBody()?['_submittedAt']` |
| Quarter | `outputs('Quarter')` |
| Category Value | `triggerBody()?['category']` (choose *Enter custom value*) |
| What they did | `triggerBody()?['description']` |
| How it helped | `triggerBody()?['benefit']` |
| Submitted by | `variables('varSubmitter')` |
| Submitter clock number | `triggerBody()?['clockNumber']` |
| Language | `coalesce(triggerBody()?['lang'], 'en')` |
| Source Value | `Portal` (custom value, plain text is fine here) |
| Raffle status Value | `if(empty(body('Find_not_eligible')), 'Eligible', 'Not eligible')` |
| Not eligible reason | `if(empty(body('Find_not_eligible')), '', first(body('Find_not_eligible'))?['Reason'])` |

### 10. `Scope_Save_Failed` (Scope)

Add it **below** `Scope_Save`, then on `Scope_Save_Failed`: … > *Configure run
after* > untick *is successful*, tick **has failed** and **has timed out**.

Inside: **`Email_save_failed`** (Office 365 Outlook, Send an email (V2))

- To: you, and HR's address if they should key it in themselves
- Subject: `300 Degrees recognition NOT saved: @{variables('varRef')}`
- Body:

```
A recognition reached the flow but was not saved to the list.
The employee was already told it was received, so please add it by hand
(Source = Paper is fine).

Reference: @{variables('varRef')}
Submitted by: @{variables('varSubmitter')} (clock @{triggerBody()?['clockNumber']})
Nominees: @{join(body('Nominee_names'), ', ')}
Category: @{triggerBody()?['category']}
What they did: @{triggerBody()?['description']}
How it helped: @{triggerBody()?['benefit']}
Quarter: @{outputs('Quarter')}

Flow run: @{concat('https://make.powerautomate.com/environments/', workflow()?['tags']?['environmentName'], '/flows/', workflow()?['name'], '/runs/', workflow()?['run']?['name'])}
```

If only some of a group saved, the retry check in step 6 will treat the
reference as saved, so add the missing names by hand from this email.

### The finished outline

```
When an HTTP request is received
Check_secret ............ false → 401, stop
Get_roster_entry
Check_on_roster ......... none → 404 {"found": false}, stop
Init_varRef
Init_varSubmitter
Local_time
Quarter
Nominee_names
Check_category .......... false → 400, stop
Check_existing_reference
Check_already_saved ..... yes → 200 same reference, stop
Respond_accepted (200)
Scope_Save
  Get_not_eligible
  For_each_nominee (concurrency 1)
    Find_not_eligible
    Create_recognition
Scope_Save_Failed (runs after Scope_Save failed / timed out)
  Email_save_failed
```

Save. Copy the *HTTP URL* from the trigger.

---

## Part 3: connect and test

### 3a. Test the flow before the Worker knows about it

From any machine with PowerShell (replace the URL and secret):

```powershell
$url = '<HTTP URL from the trigger>'
$h = @{ 'X-Portal-Secret' = '<your secret>' }
$body = @{
  clockNumber = '<a real clock number>'
  nominees = @(@{ name = 'Test P.' }, @{ name = 'Test Q.' })
  category = 'Helped with'
  description = 'Flow test, please delete.'
  benefit = 'Proves the list works.'
  lang = 'en'
  '_ref' = 'REC-900001'
  '_submittedAt' = (Get-Date).ToUniversalTime().ToString('o')
  '_form' = 'recognition'
} | ConvertTo-Json -Depth 4
Invoke-RestMethod -Method Post -Uri $url -Headers $h -ContentType 'application/json' -Body $body
```

Check, in order:

| Test | Expect |
|---|---|
| As above | `{"referenceId":"REC-900001"}` and **two** rows, Test P. and Test Q., same Reference, Quarter `2026 Q4` |
| Run it again unchanged | Same answer, still two rows |
| Wrong secret | 401 |
| `clockNumber = '1'` | 404 |
| `category = 'Other'` | 400 |
| Add `Test P.` to Not Raffle-Eligible, new `_ref` | Test P.'s new row is *Not eligible* with the reason |
| `_submittedAt = '2027-01-01T03:00:00Z'` (9 PM on 31 Dec in Texas) | Quarter `2026 Q4` |

Delete the test rows afterwards.

### 3b. Point the Worker at it

In Cloudflare, Worker **portal-submit-proxy** > *Settings > Variables and
Secrets*, add both (as *Secret*):

- `FLOW_RECOGNITION` = the HTTP URL
- `RECOGNITION_SECRET` = the same secret as in `Check_secret`

Set both or neither: with one missing the route answers 500 instead of
calling the flow. Then send one from `recognition-preview.html` and watch the
row appear.

---

## Part 4: the quarterly paper raffle

1. **After the quarter closes**, open *Not eligible* and *Raffle slips*.
   Anyone who left before the last day of the quarter, or who is salaried or
   part-time and was missed: set their rows to *Not eligible* with a reason.
   (Add salaried / part-time people to the Not Raffle-Eligible list while you
   are at it, so next quarter flags them on arrival.)
2. In *Raffle slips*, check the view filter says the right quarter, then
   *Export > Export to CSV*. Save it somewhere simple, e.g.
   `Raffle 2026 Q4.csv`.
3. Open **`raffle-slips-template.docx`** in Word desktop.
   *Mailings > Start Mail Merge > Letters*, then *Select Recipients > Use an
   Existing List* and pick the CSV. *Preview Results* should show real names.
4. *Finish & Merge > Edit Individual Documents > All*. Word builds one page per
   10 slips, numbered 1, 2, 3… in the order of the view (oldest first). Note
   the last slip number: that is *Slips printed*. It must equal the number of
   rows in the CSV; if it does not (some Word versions number differently),
   select all (Ctrl+A) in the **template**, Shift+F9 to show field codes,
   replace `MERGESEQ` with `MERGEREC`, Shift+F9 again and merge again.
5. Print, cut along the dashed lines, fold, into the bowl.
6. After the GM draws: add a row to **Raffle History** with the quarter, slips
   printed, the winning slip number, the winner's name and the `REC-` reference
   printed on the slip, the meeting date, and who recorded it. Keep the
   merged Word file with the history row (attach it) in case anyone asks.

Then edit the two quarter filters (*This quarter*, *Raffle slips*) to the new
quarter.

**Try the template now** with `sample-raffle-export.csv` (23 fake rows → 3
pages, slips 1–23) so the first real quarter is not the first time.

### Paper certificates

HR keeps keying paper certificates straight into the Recognitions list with
*New*: Source is already *Paper* by default, give each person named their own
row, and use a reference like `PAPER-2026Q4-01` so a group's rows stay
together. They print on the same slips as portal ones.

---

## Things the flow deliberately does not do

- **No emails on success.** Nobody asked for one, and nominees mostly have no
  mailbox. Easy to add later inside `Scope_Save`, after the loop.
- **No random draw.** The GM picks paper; the system only prints and records.
- **No history import.** Only 2026 onward matters; the 2026 rows from HR's
  workbook can be pasted in later with Source = Paper if HR wants them in one
  place. Q4 2026 has to be complete before the first printed raffle, so either
  start the portal at a quarter boundary or key this quarter's paper ones in.
