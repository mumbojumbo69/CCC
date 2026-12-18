"""Generate src/hazard-data.json from the source Excel workbook (for_video.xlsx).

Reads:
  - Hazard_Classes (Priority Rank, Hazard Class, Description)
  - H_Code_Lookup (H-Code, Mapped Storage Hazard Class)
  - Settings (optional, Max Hazards)

Usage:
  python build/generate_hazard_data.py [--input path/to/for_video.xlsx] [--output src/hazard-data.json]
"""

import argparse
import json
from pathlib import Path
import openpyxl


def build_hazard_data(xlsx_path: Path) -> dict:
    wb = openpyxl.load_workbook(xlsx_path, data_only=True)

    if "Hazard_Classes" not in wb.sheetnames or "H_Code_Lookup" not in wb.sheetnames:
        raise ValueError("Workbook must contain 'Hazard_Classes' and 'H_Code_Lookup' sheets.")

    # 1. Read Hazard_Classes (Rank 1 = most severe)
    ws_classes = wb["Hazard_Classes"]
    classes_rows = []
    for row in ws_classes.iter_rows(min_row=2, values_only=True):
        if not row or row[0] is None or row[1] is None:
            continue
        rank = int(row[0])
        name = str(row[1]).strip()
        desc = str(row[2]).strip() if len(row) > 2 and row[2] is not None else ""
        classes_rows.append((rank, name, desc))

    classes_rows.sort(key=lambda r: r[0])
    classes = [name for _, name, _ in classes_rows]
    class_index_by_name = {name: idx for idx, name in enumerate(classes)}

    # 2. Read H_Code_Lookup (col A = H-Code, col B = Mapped Storage Hazard Class)
    ws_lookup = wb["H_Code_Lookup"]
    h_codes = {}
    for row in ws_lookup.iter_rows(min_row=2, values_only=True):
        if not row or row[0] is None or row[1] is None:
            continue
        code = str(row[0]).strip()
        cls_name = str(row[1]).strip()
        if cls_name not in class_index_by_name:
            raise ValueError(f"H-code '{code}' maps to unknown class '{cls_name}'.")
        h_codes[code.upper()] = {
            "code": code,
            "classIndex": class_index_by_name[cls_name],
            "className": cls_name,
        }

    # 3. Optional Settings -> Max Hazards
    max_hazards = 20
    if "Settings" in wb.sheetnames:
        ws_settings = wb["Settings"]
        for row in ws_settings.iter_rows(min_row=2, values_only=True):
            if row and row[0] and str(row[0]).strip().lower() == "max hazards" and row[1] is not None:
                max_hazards = int(row[1])
                break

    return {
        "classes": classes,
        "hCodes": h_codes,
        "maxHazards": max_hazards,
    }


def main() -> None:
    root = Path(__file__).resolve().parent.parent
    parser = argparse.ArgumentParser(description="Build src/hazard-data.json from workbook.")
    parser.add_argument("--input", type=Path, default=root / "data" / "for_video.xlsx", help="Path to for_video.xlsx")
    parser.add_argument("--output", type=Path, default=root / "src" / "hazard-data.json", help="Output JSON path")
    args = parser.parse_args()

    data = build_hazard_data(args.input)
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(data, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    print(f"Wrote {len(data['hCodes'])} H-codes and {len(data['classes'])} classes to {args.output}")


if __name__ == "__main__":
    main()
