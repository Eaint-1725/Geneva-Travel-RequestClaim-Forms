## Linear
Linear project: HRMS (https://linear.app/myat-noe/project/hrms-1721bf84a076)
Team: Myat Noe (EMIN)

Travel Request / Travel Claim work is tracked as issues in the HRMS project (there is no separate
"Travel" project). Related issues:
- EMIN-59: Auto-fill latest UN exchange rate for Myanmar (Travel Request)
- EMIN-120: UN rate outage handling (logging, stale banner, claim rate warnings, in-memory cache, manual rates)

## Branches and deploy
- main deploys to production. Test changes on a branch with a Vercel Preview first.
- travel-claim is fully merged and retired. Start each new feature on a new branch from the latest local main, test it on a Vercel Preview, then merge to main.
- data/un-rates.json is the production fallback for UN rates. Keep it tracked in git.

## Business rules (do not change without Eaint's approval)
Header
- Submission date is locked to today in both forms (the server sets it again on submit).
- Name, Position and Duty Station are typed manually. Team is a dropdown.
- Notes show, are required, and are printed in the Excel only for MAL, HIV and HSS.
- If an imported Excel has no Notes (older files), the form starts with Notes empty and asks for it.

HIV = HSS
- HSS follows every HIV rule, in both forms and on the server: Notes shown and required, Notes in the Excel, and the HIV signature block.
- One shared rule: followsHivRules() in lib/travel/team-rules.ts. Never compare a team to "HIV" directly.
- The team still shows as "HSS" in the form, Excel, file name and email. Never rewrite it to HIV.
- HIV/HSS Excel signature block (approver column, both forms), exactly:
  ……………………………….
  Medical Officer
  Dr Nabeel Mangadan Konath
- Other teams keep their own blocks: MAL = Dr. Deyer Gopinath / Medical Officer / Malaria Team; EPI = Team Leader (WHO - EPI); all others = Team Leader.
- MAL Travel Claim Excel only: no approver block at all (no dotted line, no Dr. Deyer Gopinath / Medical Officer / Malaria Team), and nothing left in its place. The MAL Travel Request Excel keeps the block. One claim-only exception: getClaimApproverBlock() in lib/travel/approvers.ts returns null for MAL; never edit the MAL block itself for this. The employee and HR signature columns, Notes, totals and print setup are unchanged.

Trip rows
- Travel Request trip dates: today or later. Travel Claim trip dates: on or before the submission date.
- Elsewhere (From or To) makes the matching township required, in both forms.
- Air Ticket Cost and Terminal Allowance show, and are required, only when Mode is Air.
- Terminal Allowance = From + To. Areas containing Mandalay, Heho or Naypyitaw = 25 USD; all others = 10 USD.
- On screen, Total Per-diem includes Terminal Allowance. In Excel they are separate columns.

Exchange rates
- Request uses the latest UN rate (read-only header field).
- Claim uses the UN rate for each row's date (read-only per row).
- Claim only: a row's No of days cannot cross a UN rate change date. The user must split the row.

Request documents
- Approval Attachments are required on Travel Request: at least one file, any file type, multiple files allowed.
- Each file is at most 4 MB.
- Approval Attachments are not imported from Excel; the user uploads them again.

File size limit (both forms)
- The Excel plus all uploaded files must be 20 MB or less. One shared rule: lib/travel/submission-size.ts.
- Each file is at most 4 MB (exactly 4 MB is allowed), in every upload field of both forms (Approval Attachments, Travel Request, Cover, Report, Voucher, optional documents). A file over 4 MB is refused before uploading, with one message per refused file showing its name, its size and the limit; valid files from the same selection still upload. The upload routes and both submit routes check it again.
- The form adds an allowance for the Excel (100 KB + the signature image). Over 20 MB, Submit is disabled and both the documents section and the Submit area show "Your files total X MB. The limit is 20 MB. Please remove, compress or combine some files."
- The server checks again with the real Excel and file sizes before sending. If it's over, it returns that message (HTTP 413), sends no email and deletes no files.
- Every file is a real email attachment. Never send files as links: uploads are private and deleted after sending, so HR could not open them.
- Uploaded files are deleted only after the email is sent successfully. If sending fails, they stay so the user can retry.

Claim documents and scan
- Required: 1 Travel Request PDF, 1 Travel Cover PDF, 1 Travel Report PDF, at least 1 Voucher. All teams, including HIV.
- The scan reads all pages of the Cover and the Report (up to 10 pages each).
- Employee signature on the Report is required for all teams. TU/WR clearance signature is required for EPI only.

Import and submit
- Import Excel reads the hidden __data sheet, never edited cells.
- Request imports TR files only. Claim accepts TR (= new claim) and TC (= updated claim).
- After Import Excel, the submit dialog is locked: Submission type (TR into Request = Updated, TC into Claim = Updated, TR into Claim = New) and the submission number, taken from the imported file name. The number dropdown is disabled, still shows the number, and says "Set from the imported file." The lock stays when the dialog is closed and reopened. Clear unlocks both and empties them; a second import uses the new file's number. Without an import the dialog is unlocked.
- Submissions are emailed to both HR (HR_RECIPIENT) and the traveller, both in To; reply-to is the traveller.
- Updated submissions are sent as a reply to the earlier email (both forms; one shared module, lib/email/submission-email.ts; needs Graph Mail.ReadWrite + Mail.Send). New submissions are unchanged.
  - Search GRAPH_SENDER's Sent Items for the newest email that was sent to the current HR_RECIPIENT (so a Preview never replies to a real HR email), whose Reply-To is the traveller (case ignored), and whose subject, after removing a leading "RE:", the airplane and "[UPDATED]", exactly equals the label "Team - Name - TR|TC - Month Year - Submission N" (Submission 1 never matches 10; TR never matches TC).
  - The reply keeps the earlier subject with "RE: " (never "RE: RE: "), goes To HR_RECIPIENT and the traveller only, Reply-To the traveller, attaches the new Excel and all files. Body: "UPDATED - [date, time] (Myanmar time). Please use this version.", then on the next line "Air travel: Yes ✈️" if any row in any trip is Air (hasAirTravel()), otherwise "Air travel: No", a blank line, then the normal body; the old email text is not included. The Air line is only in replies: the reply keeps the earlier subject, so its airplane may be out of date and this line shows the current status. New and normal [UPDATED] emails have no Air line.
  - No match, or the search or reply draft fails (timeouts: search 5 s, creating and updating the draft 8 s each, each file upload request 10 s): send the normal [UPDATED] email.
  - Total time limit: 20 s for the search, creating the draft and uploading its files together, so at least 40 s of the routes' 60 s (maxDuration) stays for the normal email. When it runs out, any request in progress (including an upload) is stopped and the normal [UPDATED] email is sent. The limit never applies once the reply's send has started.
  - A half-made reply draft is deleted only after the normal email has been sent (cleanup never delays it), with a 3 s timeout; if the delete fails it is logged and the draft stays in Drafts.
  - Each submission logs one "[submission-email:timing]" line: outcome, file count, total MB, and the ms for the search, reply draft, reply upload, reply send and the normal email's draft, upload and send. Never put names, email addresses, subjects or file names in it.
  - Once the reply's send is called, never send anything else. A definite rejection (4xx) deletes the draft and shows the normal error; an unclear outcome (5xx, 408, 429, timeout) shows "We couldn't confirm that your update reached HR. Please check your inbox for the email before submitting again." Files are kept in both cases and deleted only after a successful send.
  - The Excel file name does not change.
- Air travel in the email subject (both forms, new and updated): if any row in any trip has Mode of Travel = Air, the subject starts with the airplane emoji and one space, once, e.g. "✈️ [UPDATED] HSS - TEST - TC - December 2026 - Submission 1". With no Air row the subject is unchanged. The server decides it from the submitted trip rows with hasAirTravel() in lib/travel/submission-naming.ts. Write the emoji in code as "\u2708\uFE0F". Never add it to the Excel file name: Import Excel matches the exact file name.

Logs (personal data)
- No log line, and no logged error, may contain names, email addresses, subjects, file names or blob URLs (file names and URLs can contain the traveller's name). Log file numbers (1-based), sizes and statuses instead.
- Outside error text goes through lib/safe-log.ts: errorSummary() for caught errors (name, redacted message, code location), graphErrorDetail() for Graph errors (code and request id only; Graph's message text is never logged), redact() for anything else.
- The document scan logs only the length of the model's text, never the text itself.
