# Real-time Quo call log → Google Sheet

Every call on the **Levacy Legal** line, (813) 553-2699, is added to the
**Jo- ALL CALLS TRACKER** tab of the Levacy Legal Lead Tracker 2026 sheet as soon as the call ends. The helper tabs it creates (Quo Contacts, Quo Webhook Log) are hidden; unhide them from the sheet-tab menu only if needed. When Quo
finishes the AI summary, usually a minute or two later, it is added to the
same row. **The newest call is always at the top** (row 2).

Past calls since **June 1, 2026** can be loaded once with the backfill below.

| Column | What it shows |
|---|---|
| Date / Time (ET) | When the call started, in Eastern Time |
| Phone Number | The other person's number |
| Contact Name | Looked up in the **Quo Contacts** tab, then the **Lead Tracker** (Full Name / Phone); if the number isn't saved, taken from the transcript |
| Direction | Inbound / Outbound |
| Answered / Missed | Answered, Missed, Missed (voicemail), or No answer for outbound calls |
| Duration | Talk time, e.g. 2m 10s |
| Handled By | Who actually answered, from how they introduce themselves in the transcript ("This is Taylor speaking"). Falls back to Quo's user when no name is said. |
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
4. Your webhook URL is that URL plus the token:
   `https://script.google.com/macros/s/XXXX/exec?token=YOUR_TOKEN`

### 3. Point Quo at it
1. In Quo: **Settings → Integrations → Webhooks → Create webhook**.
2. URL: the webhook URL from step 2.4.
3. Events: **call.completed**, **call.summary.completed** and **call.transcript.completed**.
4. Phone number: **Levacy Legal (813) 553-2699** (if Quo asks).
5. Save, then make a short test call to the Levacy line. The row should
   appear within a few seconds.

> Call summaries need Quo's call summaries/transcription turned on for the
> line, which requires the Business plan or higher.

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
The script takes the first name the answering person says ("This is ___
speaking", "___ speaking", "my name is ___", "you're speaking with ___").
To show a full name, or to fix a name the transcript keeps mishearing, add it
to `ANSWERER_NAMES` near the top of `Code.gs`, e.g. `taylor: 'Tyra Read',`.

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
  A `rejected` entry means the `?token=` on the URL is missing or wrong.
  If it has entries but no rows, the event came
  from a different line or in a format the script didn't expect. The raw event
  is saved there for checking.
- **Rows out of order** (e.g. after a manual edit): run **sortNewestFirst**.
- **After editing the code**: use **Deploy → Manage deployments → Edit →
  Version: New version** so the existing URL picks up the change.
- Quo may report a failed delivery: Google answers webhooks with a redirect.
  The row is still written, and resent events never create duplicate rows.
