# Real-time Quo call log → Google Sheet

Every call on the **Levacy Legal** line, (813) 553-2699, is added to the
**Jo- ALL CALLS TRACKER** tab of the Levacy Legal Lead Tracker 2026 sheet as soon as the call ends. The helper tabs it creates (Quo Contacts, Quo Webhook Log) are hidden; unhide them from the sheet-tab menu only if needed. When Quo
finishes the AI summary, usually a minute or two later, it is added to the
same row. Row 2 is left empty as a spacer; **the newest call is always on row 3** and older calls move down.

Past calls since **June 1, 2026** can be loaded once with the backfill below.

| Column | What it shows |
|---|---|
| Date / Time (ET) | When the call started, in Eastern Time |
| Phone Number | The other person's number |
| Contact Name | Looked up in the **Quo Contacts** tab, then the **Lead Tracker** (Full Name / Phone); if the number isn't saved, taken from the transcript |
| Direction | Inbound / Outbound |
| Answered / Missed | Answered, Missed, Missed (voicemail), or No answer for outbound calls |
| Duration | Talk time, e.g. 2m 10s |
| Handled By | Who was really on our side, from the call transcript ("This is Taylor speaking"). Never taken from Bishoy's shared Quo login; **Unknown** when no one is named. |
| Call Summary | Quo's AI summary and next steps |
| Call ID | Quo's call ID, used to avoid duplicate rows |

How it works: Quo sends a webhook to a small Google Apps Script attached to
the sheet (`Code.gs`). Nothing else needs to run.

## One-time setup (about 10 minutes)

### 1. Add the script to the sheet
1. Open the Google Sheet → **Extensions → Apps Script**.
2. Delete what's in `Code.gs`, paste in the contents of this folder's
   `Code.gs`, and click **Save**.
3. Pick **setup** in the function dropdown at the top, click **Run**, and
   approve the permissions Google asks for.
   This adds the headers to **Jo- ALL CALLS TRACKER**, creates a **Quo Contacts** tab and a secret token. It does not change any other tab or the workbook time zone.
   Open **View → Logs** (or the execution log) and copy the token at the end
   of the URL it prints.

### 2. Publish it as a web app
1. Click **Deploy → New deployment** → gear icon → **Web app**.
2. *Execute as*: **Me**. *Who has access*: **Anyone**.
   (Quo has no Google login, so this is required. The secret token in the URL
   is what keeps other people out.)
3. Click **Deploy** and copy the **Web app URL** (ends in `/exec`).
4. Your webhook URL is that URL plus `/` and the token:
   `https://script.google.com/macros/s/XXXX/exec/YOUR_TOKEN`
   (`.../exec?token=YOUR_TOKEN` also works, but some senders drop the `?...`
   part, so the `/TOKEN` form is safer.)

### 3. Point Quo at it
1. In Quo: **Settings → Integrations → Webhooks → Create webhook**.
2. URL: the webhook URL from step 2.4.
3. Events: **call.completed**, **call.summary.completed** and **call.transcript.completed**.
4. Phone number: **Levacy Legal (813) 553-2699** (if Quo asks).
5. Save, then make a short test call to the Levacy line. The row should
   appear within a few seconds.

> Call summaries need Quo's call summaries/transcription turned on for the
> line, which requires the Business plan or higher.

## Backup: check Quo every 5 minutes
If the webhook isn't delivering (or as a safety net), the script can ask Quo
itself. With `QUO_API_KEY` saved (step 1–2 below), select **startAutoSync**
→ **Run** once. Every 5 minutes it adds any call from the last 3 hours that
isn't in the tab yet, and fills in summaries, Handled By and contact names
that weren't ready the first time. It never adds a call twice, so it is safe
to keep on alongside the webhook. **stopAutoSync** turns it off.

## New year, new file (nothing to change)

The script stays in the 2026 file ("Levacy Legal Lead Tracker 2026") and keeps
running from there every year. Each call goes to the file with the same name
but the call's year: 2027 calls into "Levacy Legal Lead Tracker 2027", 2028
calls into "… 2028", and so on. In those files the calls tab is
**"Inbound/Outbound Call Tracker"** (2026 keeps "Jo- ALL CALLS TRACKER"),
newest on row 3.

- Keep a file named **"Levacy Legal Lead Tracker - template for next yrs"** in
  the same folder. When a year's first call comes in and that year's file
  doesn't exist, the script copies the template, names the copy for the year,
  and empties its calls tab below the headers.
- No template? It makes a blank file with just the calls tab.
- You can also make next year's file yourself with exactly that name.
- Late summaries for a December 31 call still land in the old year's file.
- Keep the 2026 file and its auto-sync running: it is the engine for every
  year. Don't delete or rename it.
- Run `checkYearFiles` to see the template and which file each year uses.

## Load past calls (since June 1, 2026)
1. In Quo: **Settings → API** → **Generate API key**. Copy it.
2. In Apps Script: **Project Settings** (gear icon) → **Script properties** →
   **Add script property**: name `QUO_API_KEY`, value = your key → Save.
   (The key stays in the script's settings, not in the sheet.)
3. Select **startBackfill** in the function dropdown → **Run**. Approve the new
   permissions it asks for (connecting to Quo and running on a timer).

It first refills the **Quo Contacts** tab from Quo, then loads calls in
batches of about 5 minutes and continues by itself every 5 minutes until
done. With around 3,000 calls, expect about an hour or two. You can close the
sheet meanwhile. Progress lines ("Calls logged so far: …", then "Backfill
finished.") appear in the **Quo Webhook Log** tab. The tab stays sorted newest
first throughout, and live calls keep coming in at the top.

If it hits the same error 3 times in a row it stops and writes the error to
**Quo Webhook Log**; send me that line. Running **continueBackfill** picks up
where it stopped. Running **startBackfill** again is also safe: calls already
in the tab are never added twice.

## Handled By names
Everyone uses Bishoy's Quo login, so Quo's own "handled by" is ignored for
his user (`SHARED_USERS`). Instead the transcript is searched, and the first
of these wins:
- our side naming themselves anywhere in the call: "This is Taylor speaking",
  "It's Carrie from Levacy Legal", "Attorney Bishoy Habib", "Bishoy Habib
  here", or just "Jordan." when asked for a name;
- our side calling themselves the attorney ("as their attorney") →
  `ATTORNEY_NAME`;
- the other side greeting us by name: "Thanks, miss Jordan", "Melanie, I'm
  pretty sure…". Asking for someone ("Is Taylor there?") does not count.

Only names in `ANSWERER_NAMES` count, so a client's name is never taken for
ours (anyone saying "<name> from Levacy Legal" is also accepted). If nobody is
named the cell says **Unknown**. Until the transcript arrives (about a minute
after the call) new rows show Unknown too. Add new staff, full names or
mis-transcriptions to `ANSWERER_NAMES`, e.g. `taylor: 'Taylor Smith',`.

## Contact names
The script looks up each number in the **Quo Contacts** tab (column A phone,
column B name), then in the Lead Tracker's Full Name / Phone columns.
If the number isn't saved anywhere, the name comes from the call transcript
once Quo finishes it (about a minute after the call): what the other side says
("Thank you for calling the City of Perry", "this is Linda with The Property
Group", "Joe speaking") or who we ask for ("Hi, is this Jessica?"). A saved
contact name is never replaced by a transcript name.
The backfill fills Quo Contacts once. To keep it in sync with Quo daily
(optional): **Triggers** (clock icon) → **Add trigger** →
`syncContactsFromQuo`, time-driven, day timer.

Without an API key you can also type names into the Quo Contacts tab by hand,
then run **fillMissingContactNames**.

## Troubleshooting
- **No rows appearing**: open the **Quo Webhook Log** tab. If it is empty, Quo
  isn't reaching the script: use the `https://script.google.com/macros/s/…/exec`
  URL (not the `/a/macros/<domain>/…` one), and check the deployment has access
  set to *Anyone* (not *Anyone within your domain*): Quo can't sign in to Google.
  A `rejected` entry means the token on the end of the URL is missing or wrong.
  If it has entries but no rows, the event came
  from a different line or in a format the script didn't expect. The raw event
  is saved there for checking.
- **Rows out of order** (e.g. after a manual edit): run **sortNewestFirst**.
- **After editing the code**: use **Deploy → Manage deployments → Edit →
  Version: New version** so the existing URL picks up the change.
- Quo may report a failed delivery: Google answers webhooks with a redirect.
  The row is still written, and resent events never create duplicate rows.
