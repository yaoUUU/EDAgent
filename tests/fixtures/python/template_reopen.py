"""Tamper with a local synthetic workbook and exercise its production validator."""
import json
from pathlib import Path
from runpy import run_path

from openpyxl import load_workbook


def handle(payload):
    folder = Path(payload["folder"])
    model = json.loads((folder / "structure.json").read_bytes())
    source = json.loads((folder / "evidence-input.json").read_bytes())
    writer = run_path(payload["writer"])
    if payload.get("checkRanges"):
        ref = next(c["sources"][0] for c in model["table"]["cells"] if c["role"] == "signature")
        # Swallow the first character of the next signer's slice.
        ref["lineRange"][1] += 1
        errors, _ = writer["verify_workbook"](model, folder / "template.xlsx", source["fragments"])
        return {"errors": errors}
    workbook = load_workbook(folder / "template.xlsx")
    try:
        workbook.active["A1"] = "=1+2"
        workbook.active.page_setup.fitToHeight = 1
        workbook.save(folder / "template.xlsx")
    finally:
        workbook.close()
    errors, _ = writer["verify_workbook"](model, folder / "template.xlsx", source["fragments"])
    model["table"]["cells"].append(model["table"]["cells"][0])
    try:
        writer["validate_model"](model)
    except ValueError as exc:
        return {"errors": errors, "overlap": str(exc)}
    return {"errors": errors, "overlap": ""}
