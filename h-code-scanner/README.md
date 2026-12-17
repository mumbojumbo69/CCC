# Chemical Label H-Code Scanner (Offline PWA)

A lightweight mobile web app that photographs chemical labels, reads GHS hazard statement codes (H-codes) on-device using Tesseract.js, imports digital SDS PDFs to extract Section 2 text and H-codes, lets you review and edit detected codes, and exports the list for pasting into the `Chemical_List` sheet of your Excel workbook.

- **100% on-device**: No external APIs, no CDNs, no analytics, and no data leaves the phone.
- **Photo OCR offline-ready**: The app shell, Tesseract.js engine, and English language data are cached for offline photo scanning.
- **PDF import**: Uses PDF.js 3.11.174 from cdnjs to read selectable text in digital PDFs. This version currently requires an internet connection to load the PDF.js library and worker; PDF import is therefore not guaranteed offline. Scanned/image-only PDFs are not supported.
- **Section 2 workflow**: Attempts to find Section 2 (Hazard Identification) and stop before Section 3. If detection fails, select the relevant page range manually. Always verify the extracted text and H-codes against the original SDS.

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


## SDS PDF phrase-to-H-code matching
When a digital SDS PDF is uploaded, the app extracts Section 2 and searches its text for hazard statements in `src/pdf-hazard-phrases.json`. Matching physical and health hazard phrases are mapped to their H-codes and shown for review. Environmental hazards are excluded. The match is a reference aid only: always verify the result against the source SDS. Scanned/image-only PDFs are not supported by the PDF text extractor.
