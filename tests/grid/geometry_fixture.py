"""Bridge pdfplumber rectangles and source objects supplied by TypeScript via PythonRunner."""
from pathlib import Path
import runpy
from types import SimpleNamespace

from pdfplumber.table import Table

module = runpy.run_path(str(Path(__file__).resolve().parents[2] / "apps/template-agent/python/pdf_grid.py"))


def handle(payload):
    if "grid" in payload:
        return module["validate"](payload["grid"], payload["source"], payload["glyphs"])
    if "tolerance" in payload:
        try:
            axis, _ = module["cluster_edges"](payload["boxes"], 0, payload["tolerance"])
            return {"axis": axis}
        except ValueError:
            return {"error": "invalid_tolerance"}
    page = SimpleNamespace(page_number=2, mediabox=(0, 0), chars=payload.get("chars", []),
                           edges=payload.get("edges", []), images=payload.get("images", []))
    table = Table(page, payload["boxes"])
    try:
        grid, evidence = module["extract_grid"](page, table, 1, "p2-t0")
    except module["GridLimit"]:
        return {"error": "grid_limit"}
    return {"grid": grid, "evidence": evidence}
