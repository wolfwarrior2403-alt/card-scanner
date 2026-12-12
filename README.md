# Card Scanner (PWA): business cards to Google Sheet

The lawyer takes a photo of another attorney's business card. The app reads the **name, email, country** (plus firm, title and phone), stores the **card photo** in Google Drive and adds a row to a Google Sheet. It runs on **iPhone and Android** as an installable PWA (Progressive Web App), and it keeps working offline: cards captured without signal are uploaded automatically later.

```
pwa/            → the app (host on any HTTPS static host, e.g. GitHub Pages)
apps-script/    → backend (Google Apps Script bound to the Sheet)
```

## How it works

```
Phone (PWA)  ──photo──▶  Apps Script web app  ──▶  Gemini AI (or Drive OCR) reads the card
     ▲                         │
     └──── fields to review ◀──┤
                               ├──▶ Drive folder "Business Card Photos" (the photo)
                               └──▶ Sheet tab "Contacts" (new row with a photo thumbnail)
```

Sheet columns: Timestamp · Name · Email · Company · Title · Phone · Country · Event · Card Photo (thumbnail) · Card Photo Link · Notes

---

## Setup (about 15 minutes, done once)

### 1. Backend: Google Sheet + Apps Script
1. Create a new Google Sheet (for example, "Attorney Contacts").
2. **Extensions → Apps Script**.
3. Replace `Code.gs` with the contents of `apps-script/Code.gs`.
4. Open **Project Settings (⚙︎)**, tick **"Show appsscript.json manifest file"**, then replace `appsscript.json` with the version in this folder. This enables the Drive API service used for OCR. You can change the timezone in it.
5. In the editor, choose the function **`setup`** and click **Run**. Approve the permissions. The **Execution log** then shows the **access code**. Copy it.
6. *(Recommended)* For accurate AI reading: get a free key at https://aistudio.google.com/apikey and add it under **Project Settings → Script properties** as `GEMINI_API_KEY`. Without a key, the app falls back to Google's OCR plus pattern matching, which works but is less accurate.
7. **Deploy → New deployment → type: Web app**
   - Execute as: **Me**
   - Who has access: **Anyone**
   - Click **Deploy** and copy the **Web app URL** (it ends in `/exec`).

> The access code protects the endpoint. Only someone who has the code can write to the Sheet.

### 2. Host the app (free, on GitHub Pages)
1. Create a GitHub repo (for example, `card-scanner`) and upload everything inside `pwa/`.
2. Go to **Settings → Pages → Deploy from branch → main / root**.
3. The app is then live at `https://<username>.github.io/card-scanner/`.

Netlify, Vercel and Cloudflare Pages also work. The only requirement is **HTTPS**, which the camera and install features need.

### 3. Install it on the lawyer's phone
- **iPhone:** open the link in **Safari** → Share → **Add to Home Screen**.
- **Android:** open the link in **Chrome** → menu → **Install app**.
- Open the app → ⚙︎ Settings → paste the **Web app URL** and the **access code** → **Test connection** → Save.

---

## Using it at the meeting
1. Type the event name once (for example, "APA Meeting 2026"). The app remembers it.
2. Tap **Scan business card** and take the photo.
3. The details fill in automatically. Check them, add notes, then tap **Save to Sheet**.
4. If there is no signal, tap Save anyway. The card is stored on the phone and uploads when the phone is back online.

## Notes and options
- **Photo inside the Sheet:** `PUBLIC_PREVIEW: true` in `Code.gs` shows a thumbnail in the Sheet. For this to work, each photo is shared as *"anyone with the link can view"*. Set it to `false` to keep photos private. The Drive link column still works for you.
- **Changing the backend code:** after an edit, use **Deploy → Manage deployments → Edit → New version**. The URL stays the same.
- **Gemini model:** if Google renames the model, update `GEMINI_MODEL` at the top of `Code.gs`.
- **Next steps (later):** connect to the CRM, and add automatic Gmail follow-ups from the Sheet.
