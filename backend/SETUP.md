# Website enquiries: setup (about 5 minutes)

When someone sends the enquiry form on the website:

1. **You get an email** at prismraystudios@gmail.com with every detail and one-tap **WhatsApp**, **Call** and **Reply** buttons.
2. **They get a confirmation email** from "Ishaan from PrismRay Studios" with links to your work.
3. **A new row appears in a Google Sheet**, so no lead is ever lost.

This runs on Google Apps Script, which is free and lives inside your Google account. If it is ever down, the website automatically falls back to FormSubmit, the old setup. Until you finish this guide, every enquiry goes through FormSubmit, as it does today.

**What you paste where**

| What | Where it goes |
| --- | --- |
| The whole of `backend/enquiry.gs` | The Apps Script editor (step 2) |
| The web app URL ending in `/exec` | `site/index.html` → `SITE_CONFIG.enquiryEndpoint` (step 5) |
| Optional: a secret phrase you make up | `enquiry.gs` → `CONFIG.SHARED_TOKEN` **and** `site/index.html` → `SITE_CONFIG.enquiryToken` (step 3) |

---

## 1. Create the Google Sheet

1. Sign in to Google as **prismraystudios@gmail.com**. Every email is sent from the account that owns the script, so this matters.
2. Go to [sheets.new](https://sheets.new) and name the new sheet **PrismRay Enquiries**.

You don't need to add any columns. The script creates the "Enquiries" tab with a bold, frozen header row the first time it runs.

## 2. Paste the script

1. In the sheet, open **Extensions → Apps Script**.
2. Delete the sample code in `Code.gs` (`function myFunction() {}`).
3. Paste the **entire** contents of `backend/enquiry.gs`.
4. Click **Save** (the disk icon, or Ctrl/Cmd + S). You can rename the project at the top left to "PrismRay Enquiries".
5. Click the **gear icon (Project Settings)** on the left. Set **Time zone** to **(GMT+05:30) India Standard Time**. This keeps the daily reminder at 9 AM your time.

**Optional check before going live:** back in the editor, pick `testEnquiry` in the function dropdown next to **Run**, then click **Run**. Google asks for permission (see the box in step 4). A few seconds later you should have both emails in prismraystudios@gmail.com and a test row in the sheet. Delete that row afterwards.

## 3. (Optional) Set a shared token

This stops random bots that find the script's address from posting to it directly.

1. Make up a phrase, such as three random words joined with dashes.
2. In the script, put it inside the quotes of `SHARED_TOKEN: ""`, then save.
3. Put the **same** phrase in `site/index.html`, inside `enquiryToken: ""` in `SITE_CONFIG`.

Anyone can read the phrase in the website's code, so treat it as a light filter, not a password. If the two values ever differ, the script rejects the enquiry and the website quietly falls back to FormSubmit, so no lead is lost.

## 4. Deploy it as a web app

1. Click **Deploy → New deployment**.
2. Click the gear next to "Select type" and choose **Web app**.
3. Fill in:
   - **Description:** `Website enquiries`
   - **Execute as:** **Me** (prismraystudios@gmail.com)
   - **Who has access:** **Anyone**. Website visitors aren't signed in to Google, so it must be "Anyone".
4. Click **Deploy**, then **Authorize access** and choose prismraystudios@gmail.com.

> **"Google hasn't verified this app"**: this is normal for your own scripts. Click **Advanced → Go to PrismRay Enquiries (unsafe) → Allow**. The script asks to edit only this one spreadsheet and to send email as you.

## 5. Put the web app URL into the website

1. After deploying, copy the **Web app URL**. It looks like `https://script.google.com/macros/s/AKfy…/exec`.
2. Open `site/index.html` and search for `enquiryEndpoint`. It is near the top of the `<script>`, in `SITE_CONFIG`.
3. Paste the URL between the quotes:
   ```js
   enquiryEndpoint: "https://script.google.com/macros/s/AKfy…/exec",
   ```
4. Save, and upload or publish the updated site as you normally do.

## 6. Test it

1. Open the `/exec` URL in your browser. You should see:
   ```json
   {"ok":true,"service":"prismray-enquiry"}
   ```
2. Open the **live** website and send the form with your own details. Use an email address other than prismraystudios@gmail.com, so you see the confirmation exactly as a client would.
3. Check that all three happened:
   - **Your notification** arrives at prismraystudios@gmail.com, with subject `New enquiry: {Name} · {Need} · {Budget}`.
   - **The confirmation** arrives at the address you typed. Check spam the first time.
   - **A new row** appears in the "Enquiries" tab with Status **New**.

The script accepts at most 3 enquiries per email address per hour. If you test more often than that, switch addresses or wait.

## 7. (Optional) Daily follow-up reminder

This sends you one email each morning that lists enquiries still marked **New** more than 24 hours after they arrived. If there are none, it sends nothing.

1. In Apps Script, click the **alarm clock icon (Triggers)** on the left, then **Add Trigger**.
2. Set:
   - **Function:** `dailyDigest`
   - **Event source:** Time-driven
   - **Type:** Day timer
   - **Time:** 9am to 10am
3. Click **Save** and approve the permission prompt if it appears.

Once you've replied to someone, change their **Status** in the sheet to **Contacted** (or Quoted, Won, Lost, Spam), and they stop appearing in the reminder.

## 8. After you edit the script

Saving is not enough: the live web app keeps running the old version until you redeploy.

1. **Deploy → Manage deployments**.
2. Click the **pencil (Edit)** on your deployment.
3. Set **Version** to **New version**, then click **Deploy**.

The URL stays the same, so the website needs no change. Don't use "New deployment" for updates: it creates a **new URL**, which you would then have to paste into the website again.

## 9. Never miss one: Gmail filter and phone alerts

1. In Gmail on a computer, type `subject:"New enquiry:"` in the search bar.
2. Click the **Show search options** icon at the right of the search bar, then **Create filter**.
3. Tick **Never send it to Spam** and **Always mark it as important**. Optionally also **Apply the label** "Enquiries". Then click **Create filter**.
4. On your phone, open the **Gmail app → Settings → prismraystudios@gmail.com → Notifications** and make sure notifications are on for this account. On Android you can also turn on notifications for just the "Enquiries" label under *Manage labels*.

---

## Good to know

- **Email quota.** A free Gmail account can send about **100 emails a day** from Apps Script, and each enquiry uses 2: your notification and the visitor's confirmation. If you ever get close, switch the confirmation off first: set `SEND_AUTOREPLY: false` in the script, then redeploy (step 8). The script also skips the confirmation on its own when 10 or fewer emails are left for the day, so your notifications keep arriving.
- **Spam protection.** The form has a hidden "website" field that only bots fill in. The script also ignores anything sent within 3 seconds of the page loading, and allows 3 enquiries per email address per hour. Messages with lots of links are still saved and emailed to you, but get no confirmation, and the Notes column says "Possible spam".
- **Nothing is lost if an email fails.** The row is written first. If an email can't be sent, the reason is written in the row's **Notes** column.
- **If something looks wrong,** open Apps Script and click **Executions** on the left. Every enquiry is listed with any error message.
- **FormSubmit fallback.** If Apps Script is ever unreachable, the website sends the enquiry through FormSubmit instead. The first time FormSubmit receives an enquiry for prismraystudios@gmail.com, it emails you an **activation link**: click it once, or fallback enquiries won't be delivered. FormSubmit also refuses pages opened as a file on your computer (double-clicked HTML), while Apps Script works from anywhere. If both fail, the visitor is asked to WhatsApp you at +91 86410 32960, and the WhatsApp and email buttons open with their details already typed in.
- **Privacy.** The sheet holds clients' names, emails and phone numbers. Keep it private and don't share edit access widely.
