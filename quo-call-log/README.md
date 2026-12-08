# Real-time Quo call log → Google Sheet

Every call on the **Levacy Legal** line, (813) 553-2699, is added to the
**Jo- ALL CALLS TRACKER** tab of the Levacy Legal Lead Tracker 2026 sheet as soon as the call ends. When Quo
finishes the AI summary, usually a minute or two later, it is added to the
same row.

| Column | What it shows |
|---|---|
| Date / Time (ET) | When the call started, in Eastern Time |
| Phone Number | The other person's number |
| Contact Name | Looked up in the **Quo Contacts** tab, then the **Lead Tracker** (Full Name / Phone) |
| Direction | Inbound / Outbound |
| Answered / Missed | Answered, Missed, Missed (voicemail), or No answer for outbound calls |
| Duration | Talk time in minutes and seconds |
| Handled By | The team member who answered or placed the call |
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
3. Events: **call.completed** and **call.summary.completed**.
4. Phone number: **Levacy Legal (813) 553-2699** (if Quo asks).
5. Save, then make a short test call to the Levacy line. The row should
   appear within a few seconds.

> Call summaries need Quo's call summaries/transcription turned on for the
> line, which requires the Business plan or higher.

## Contact names
The script looks up each number in the **Quo Contacts** tab (column A phone,
column B name), then in the Lead Tracker. To keep it in sync with Quo automatically (optional):

1. In Quo: **Settings → API** → create an API key.
2. In Apps Script: **Project Settings → Script properties → Add**:
   `QUO_API_KEY` = your key.
3. Run **syncContactsFromQuo** once. It refills the Quo Contacts tab and fills in
   any blank names in the log.
4. **Triggers** (clock icon) → **Add trigger** → `syncContactsFromQuo`,
   time-driven, day timer.

Without an API key you can also type names into the Quo Contacts tab by hand,
then run **fillMissingContactNames**.

## Troubleshooting
- **No rows appearing**: open the **Quo Webhook Log** tab. If it is empty, Quo
  isn't reaching the script: check the URL and token, and that the deployment
  has access set to *Anyone*. If it has entries but no rows, the event came
  from a different line or in a format the script didn't expect. The raw event
  is saved there for checking.
- **After editing the code**: use **Deploy → Manage deployments → Edit →
  Version: New version** so the existing URL picks up the change.
- Quo may report a failed delivery: Google answers webhooks with a redirect.
  The row is still written, and resent events never create duplicate rows.
