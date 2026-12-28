"""Scan an authorized, seekable PDF. Only bounded metadata goes to stdout."""
import hashlib
import json
import logging
import math
import os
from pathlib import Path
import runpy

# The TypeScript publisher independently enforces these protocol limits.
MAX_PAGES = 5000
MAX_TEXT = 200_000
MAX_TABLES = 1000
MAX_EDGES = 10_000
MAX_EDGE_PAIRS = 100_000
MAX_PAGE_BYTES = 2 * 1024 * 1024
MAX_STREAM_BYTES = 128 * 1024 * 1024
MAX_GRID_BYTES = 64 * 1024 * 1024


def metadata(source, size):
    digest = hashlib.sha256()
    header = source.read(5)
    source.seek(0)
    count = 0
    while chunk := source.read(min(65536, size + 1 - count)):
        count += len(chunk)
        if count > size:
            raise ValueError()
        digest.update(chunk)
    if count != size:
        raise ValueError()
    source.seek(0)
    return dict(sourceSha256=digest.hexdigest(), sizeBytes=count, hasPdfHeader=header == b"%PDF-",
                canOpen=False, pageCount=0, firstPageSize=None, encrypted=None, errorCode=None)


def check_contents(page):
    # In tolerant mode pdfminer may quietly replace a broken Flate stream
    # with empty bytes. Keep its usual layout/font handling after decoding.
    from pdfminer import settings
    from pdfminer.pdftypes import PDFStream, resolve1

    strict = settings.STRICT
    try:
        for ref in page.page_obj.contents:
            stream = resolve1(ref)
            if not isinstance(stream, PDFStream):
                raise ValueError()
            settings.STRICT = True
            stream.get_data()
            settings.STRICT = strict
    finally:
        settings.STRICT = strict


class PageLimit(Exception):
    pass


def find_tables(page):
    if len(page.horizontal_edges) * len(page.vertical_edges) <= MAX_EDGE_PAIRS:
        return page.find_tables()

    # Many short collinear strokes may reduce to a small grid. Apply the
    # bound after pdfplumber's default merging, before building intersections.
    from pdfplumber.table import TableFinder

    class BoundedFinder(TableFinder):
        def get_edges(self):
            edges = super().get_edges()
            vertical = sum(e["orientation"] == "v" for e in edges)
            if vertical * (len(edges) - vertical) > MAX_EDGE_PAIRS:
                raise PageLimit()
            return edges

    return BoundedFinder(page).tables


def candidate(page, unit, index, table):
    left, top = page.mediabox[:2]
    x0, y0, x1, y1 = table.bbox
    bounds = [(x0 - left) * unit, (y0 - top) * unit, (x1 - left) * unit, (y1 - top) * unit]
    number = page.page_number
    return dict(candidateId=f"p{number}-t{index}", candidateIndex=index, physicalPage=number,
                boundingBox=bounds, cellCount=len(table.cells))


def write_grid(page, unit, expected, output, info):
    # Isolated Python (-I) does not search the script's directory. Only load this fixed sibling.
    path = Path(__file__).with_name("pdf_grid.py")
    if not path.is_file() or path.resolve() != path or path.stat().st_nlink != 1:
        raise OSError()
    module = runpy.run_path(str(path))
    try:
        check_contents(page)
        if len(page.edges) > MAX_EDGES:
            return "pdf_limit"
        tables = find_tables(page)
        index = expected["candidateIndex"]
        if not 0 <= index < len(tables) <= MAX_TABLES:
            return "candidate_mismatch"
        table = tables[index]
        if candidate(page, unit, index, table) != expected:
            return "candidate_mismatch"
        grid, evidence = module["extract_grid"](page, table, unit, expected["candidateId"])
        data = json.dumps(dict(grid=grid, evidence=evidence), separators=(",", ":"),
                          allow_nan=False, ensure_ascii=False).encode("utf-8")
        if len(data) > MAX_GRID_BYTES:
            return "pdf_limit"
        if output.write(data) != len(data):
            raise OSError()
        info.update(streamBytes=len(data), streamSha256=hashlib.sha256(data).hexdigest())
    except (PageLimit, module["GridLimit"]):
        return "pdf_limit"
    except OSError:
        raise
    except Exception:
        return "pdf_parse_failed"
    return None


def text_line_boxes(page, unit, text):
    lines = text.split("\n")
    if len(lines) > 4096 or not text.strip():
        return None
    try:
        located = page.extract_text_lines(strip=False, return_chars=False)
        indices = [(i, line) for i, line in enumerate(lines) if line.strip()]
        if len(located) != len(indices) or any(item["text"] != line for item, (_, line) in zip(located, indices)):
            return None
        left, top = page.mediabox[:2]
        boxes = [[i, (item["x0"] - left) * unit, (item["top"] - top) * unit,
                  (item["x1"] - left) * unit, (item["bottom"] - top) * unit]
                 for item, (i, _) in zip(located, indices)]
        if all(all(math.isfinite(v) for v in box[1:]) and box[1] <= box[3] and box[2] <= box[4] for box in boxes):
            return boxes
    except (KeyError, TypeError, ValueError, ArithmeticError):
        # Text and candidates remain usable if the parser cannot map the text to glyph positions.
        return None
    return None


def record(page, unit):
    # Adapted from exp-002.4 tools/forms.py pdf_info(scan), including empty cells in counts.
    number = page.page_number
    base = dict(physicalPage=number, width=page.width * unit, height=page.height * unit, rotation=page.rotation)
    failure = dict(**base, status="failed", warnings=["page_parse_failed"], text="", hasText=False,
                   edgeCount=0, candidateTableCount=0, candidateTables=[])
    try:
        check_contents(page)
        text = page.extract_text() or ""
        edges = len(page.edges)
        if len(text) > MAX_TEXT or edges > MAX_EDGES:
            raise PageLimit()
        tables = []
        for index, table in enumerate(find_tables(page)):
            if index >= MAX_TABLES:
                raise PageLimit()
            tables.append(candidate(page, unit, index, table))
        warnings = []
        if not text.strip():
            warnings.append("no_text")
        if not edges:
            warnings.append("no_edges")
        result = dict(**base, status="completed", warnings=warnings, text=text, hasText=bool(text.strip()),
                      edgeCount=edges, candidateTableCount=len(tables), candidateTables=tables)
        boxes = text_line_boxes(page, unit, text)
        if boxes is not None:
            result["textLineBoxes"] = boxes
        return result
    except PageLimit:
        return {**failure, "warnings": ["page_limit"]}
    except Exception:
        # Discard partial evidence. Never put exception strings or PDF data in diagnostics.
        return failure


def parse(pdf, output, payload, info):
    from pdfminer.pdfpage import PDFPage
    from pdfminer.pdftypes import resolve1
    from pdfplumber.page import Page

    start, end = payload.get("startPage", 1), payload.get("endPage")
    grid = payload.get("candidate")
    byte_count = 0
    digest = hashlib.sha256()
    info["encrypted"] = pdf.doc.encryption is not None
    tree = resolve1(pdf.doc.catalog.get("Pages"))
    declared = resolve1(tree.get("Count")) if isinstance(tree, dict) else None
    if type(declared) is not int or declared < 1:
        return "pdf_invalid"
    if declared > MAX_PAGES:
        return "pdf_limit"
    if start > declared or (end is not None and end > declared):
        return "invalid_arguments"
    # PDF.pages builds a list and PDF.close() rebuilds it. We own the external
    # stream and release each page directly, without materializing that list.
    pdf.doc.caching = False
    total = 0
    for number, raw in enumerate(PDFPage.create_pages(pdf.doc), 1):
        if number > MAX_PAGES:
            return "pdf_limit"
        if grid and number not in (1, grid["physicalPage"]):
            continue
        page = Page(pdf, raw, page_number=number)
        try:
            unit = resolve1(raw.attrs.get("UserUnit", 1))
            if type(unit) not in (int, float) or not 0 < unit <= 75000:
                return "pdf_invalid"
            dimensions = [page.width * unit, page.height * unit]
            if page.rotation % 90 or not all(math.isfinite(n) and n > 0 for n in dimensions):
                return "pdf_invalid"
            if number == 1:
                info["firstPageSize"] = dimensions
            if grid:
                if number != grid["physicalPage"]:
                    continue
                error = write_grid(page, unit, grid, output, info)
                if not error:
                    info.update(canOpen=True, pageCount=declared)
                return error
            total = number
            if output is None or number < start or (end is not None and number > end):
                continue
            data = record(page, unit)
            line = (json.dumps(data, separators=(",", ":"), allow_nan=False,
                               ensure_ascii=False) + "\n").encode("utf-8")
            byte_count += len(line)
            if byte_count > MAX_STREAM_BYTES or len(line) > MAX_PAGE_BYTES:
                return "pdf_limit"
            if output.write(line) != len(line):
                raise OSError()
            digest.update(line)
        finally:
            page.close()
    if total != declared:
        return "pdf_invalid"
    info.update(canOpen=True, pageCount=total)
    if output is not None:
        info.update(streamBytes=byte_count, streamSha256=digest.hexdigest())
    return None


def handle(payload):
    try:
        import pdfplumber
        from pdfminer.pdfdocument import PDFPasswordIncorrect
        if pdfplumber.__version__ != "0.11.9":
            return {"errorCode": "pdf_dependency_missing"}
    except (ImportError, OSError):
        return {"errorCode": "pdf_dependency_missing"}

    logging.disable(logging.WARNING)
    with os.fdopen(3, "rb") as source:
        info = metadata(source, payload["size"])
        info.update(parserName="pdfplumber", parserVersion=pdfplumber.__version__)
        if "candidate" in payload and info["sourceSha256"] != payload["sourceSha256"]:
            return {**info, "errorCode": "stale_reference"}
        if not info["sizeBytes"]:
            return {**info, "errorCode": "pdf_empty"}
        try:
            pdf = pdfplumber.open(source)
            if payload["scan"]:
                with os.fdopen(4, "wb", buffering=0) as output:
                    info["errorCode"] = parse(pdf, output, payload, info)
            else:
                info["errorCode"] = parse(pdf, None, payload, info)
        except OSError:
            raise
        except Exception as error:
            if isinstance(error, PDFPasswordIncorrect) or isinstance(error.__context__, PDFPasswordIncorrect):
                info.update(errorCode="pdf_password_required", encrypted=True)
            else:
                info.update(errorCode="pdf_invalid")
        return info
