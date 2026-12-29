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
    workbook = load_workbook(folder / "template.xlsx")
    try:
        workbook.active["A1"] = "=1+2"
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
