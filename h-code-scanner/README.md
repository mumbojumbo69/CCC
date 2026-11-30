# Chemical Label H-Code Scanner (Offline PWA)

A lightweight, fully offline mobile web app that photographs a chemical label, reads GHS hazard statement codes (H-codes) on-device using Tesseract.js, lets you review and edit the detected codes, and exports the list for pasting into the `Chemical_List` sheet of your Excel workbook.

- **100% on-device**: No external APIs, no CDNs, no analytics, and no data leaves the phone.
- **Offline-ready**: Installs as a Progressive Web App (PWA) and caches the app shell, Tesseract.js engine, and English language data (`tessdata_fast` `eng.traineddata.gz`) for airplane-mode use.

## Project Structure

```text
h-code-scanner/
├── index.html                  # Mobile-first UI & styles
├── app.js                      # Image preprocessing, offline OCR, extraction, review & export
├── manifest.webmanifest        # PWA manifest
├── sw.js                       # Service Worker (offline cache)
├── README.md
├── build/
│   └── generate_hazard_data.py # Builds src/hazard-data.json from for_video.xlsx
├── data/
│   └── for_video.xlsx          # Source workbook (Hazard_Classes, H_Code_Lookup, Settings)
├── icons/
│   ├── icon-192.png
│   └── icon-512.png
├── src/
│   └── hazard-data.json        # Generated lookup & priority order
└── vendor/
    ├── tessdata/
    │   └── eng.traineddata.gz  # Compressed tessdata_fast English model
    └── tesseract/
        ├── tesseract.min.js
        ├── worker.min.js
        └── tesseract-core-lstm.wasm.js
```

## Run Locally

Service workers and camera capture require `http://localhost` (or `https://`). From the `h-code-scanner/` directory:

```bash
python -m http.server 8000
```

Then open `http://localhost:8000` in your browser.

## Rebuild `src/hazard-data.json` from the Workbook

Whenever `for_video.xlsx` (`Hazard_Classes` or `H_Code_Lookup` sheets) is updated, regenerate `src/hazard-data.json`:

```bash
python build/generate_hazard_data.py --input data/for_video.xlsx --output src/hazard-data.json
```

Requires Python 3 with `openpyxl` (`pip install openpyxl`).

## Deploy (HTTPS Required)

Because this is a static site with zero build-time bundling, you can deploy the `h-code-scanner/` directory directly (excluding `tests/` and `data/` if desired):

- **GitHub Pages**: Push the contents of `h-code-scanner/` to a repository (or `docs/` folder), then enable **Settings → Pages → Deploy from a branch**. GitHub Pages serves over HTTPS automatically.
- **Netlify**: Drag and drop the `h-code-scanner/` folder into [Netlify Drop](https://app.netlify.com/drop) or connect your repo with publish directory `h-code-scanner`. Netlify serves over HTTPS automatically.

## Add to a Phone's Home Screen

1. Open the deployed HTTPS URL on your phone once while online so the Service Worker caches the app and OCR engine (~5.85 MB).
2. **iPhone / iPad (Safari)**: Tap the **Share** button → **Add to Home Screen** → **Add**.
3. **Android (Chrome)**: Tap the **⋮** menu → **Install app** (or **Add to Home screen**).
4. Once installed, you can switch on **Airplane Mode** and scan labels offline.

## Tests

Run the automated headless Chrome acceptance tests (requires Chrome and Python `pillow`):

```bash
python tests/run_acceptance_tests.py
```
