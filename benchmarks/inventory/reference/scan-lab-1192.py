"""Recover historical fragment coordinates using the EXP-001 PDF geometry method."""

import json
import sys

import pdfplumber

if pdfplumber.__version__ != "0.11.9":
    raise SystemExit("Reference geometry requires pdfplumber 0.11.9")

with pdfplumber.open(sys.argv[1]) as pdf:
    print(json.dumps({
        "total": len(pdf.pages),
        "pages": [
            {"page": page.page_number, "tables": [{"box": table.bbox} for table in page.find_tables()]}
            for page in pdf.pages
        ],
    }))
