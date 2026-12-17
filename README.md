# Regs Library – private offline search

A small web app that searches every page of the building regulations library, on an Android phone, with no signal needed.

This repository holds **only the app** (the search screen and its code). It contains no documents and no index. The documents and the search index are imported on the phone and stay in the app's private storage there. Never commit the library, the index or any zip to this repository.

## Put the app on GitHub Pages (once, from the PC)

1. Sign in to GitHub and choose **New repository**. Give it a name nobody would guess, e.g. `rl-7k3q`. Leave it **Public** (free GitHub Pages needs that – the repo only holds the empty app).
2. On the new repository page choose **Add file → Upload files**. Drag in **everything in this folder**, including the `lib` folder. Commit.
3. Go to **Settings → Pages**. Under **Build and deployment** choose **Deploy from a branch**, branch **main**, folder **/ (root)**. Save.
4. After a minute or two the page shows the address, e.g. `https://yourname.github.io/rl-7k3q/`.

## Install on the phone

1. Open that address in **Chrome** on the phone.
2. Chrome menu (⋮) → **Add to Home screen** → **Install**.
3. Open **Regs Library** from the home screen.

## Load the library (once, then for each update)

1. Tap **⚙︎** if setup is not already showing.
2. **Import index** → choose `library_index.zip` from Downloads. Takes about a minute.
3. **Import library zips** → select all the `Building_Regs_Library…zip` files in Downloads (tap and hold to select several). This unpacks the documents into the app. Keep the screen on; the large combined zip takes several minutes.
4. Tap **Protect storage** so Chrome does not clear it when the phone is short of space.
5. When it says *Library imported* you can delete the zips from Downloads.

Updates: import the new `library_index.zip`, then just the new add-on zip. Documents already in the app are skipped.

## Searching

- Results list **every held source** that matches, grouped in this order: **ICW Technical Manual**, **Approved Documents**, **standards and guidance** (BS, BRE, TRADA, STA and other guides), then **warranty manuals** (secondary) and **superseded** documents. Within each group the best match comes first. Each document shows its best passage and a chip for every matching page; *Jump to* links skip between groups.

- Plain questions work: `how far apart should weep holes be`. The app drops filler words and knows common building terms, so weep hole also finds weep vent and open perpend, DPC finds damp-proof course, 1.2 m finds 1200 mm. The line *Searched for:* shows how it read your question. **Exact words only** turns this off.
- **Meaning search**: plain questions are also matched by meaning, using a small language model that runs on the phone (no signal needed). Results found only by meaning are tagged *matched by meaning*. The first search after opening the app takes a few seconds while the model loads. **Exact words only** switches back to pure key-word search.
- If few pages contain every word, it shows the best matches for most of them. Standards and Approved Documents rank above warranty manuals.

- Words: `weep vent 1200` finds pages with all three words. Word endings are matched (vent, vents), and 1200 also finds “1 200”; 150mm also finds “150 mm”.
- Exact phrase: `"cavity tray"`
- Either word: `soakaway OR infiltration`
- Close together: `weep NEAR/10 1200` or `"cavity tray" NEAR/5 lintel`
- Word beginnings: `ventilat*`
- Filters: folder chips, **Hide NHBC/warranty** (secondary sources), **Hide superseded**.
- Tap a result to open the PDF at that page with your words highlighted. **Text** shows the page's extracted text. **⇪** opens or shares the PDF in another app.
- **By document** lists how many pages match in each document; tap one to search only that document.

## Privacy

The documents include CIS-licensed British Standards. They are for your own reference only: keep them on your own devices and do not share the phone storage, the index file or the zips.

Libraries used: SQLite WASM (public domain), pdf.js (Apache 2.0), zip.js (BSD-3-Clause), ONNX Runtime Web (MIT). Language model: BAAI bge-small-en-v1.5 (MIT), split into two parts in `model/` so each file fits GitHub's 25 MB upload limit. Licence notes are in `lib/` and `model/`.

Superseded documents (folder 07) and warranty manuals are searchable by key words but are not included in meaning search.
