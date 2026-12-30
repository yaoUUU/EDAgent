"""Write and verify the static TemplateDocument workbook representation."""
from math import isfinite
import re

from openpyxl import Workbook, load_workbook
from openpyxl.cell.cell import MergedCell
from openpyxl.styles import Alignment, Border, Font, Side
from openpyxl.utils import get_column_letter
from openpyxl.worksheet.properties import PageSetupProperties
from openpyxl.worksheet.pagebreak import Break

ILLEGAL_EXCEL = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]")


def rectangle(cell):
    return (cell["row"], cell["column"], cell["row"] + cell["rowSpan"],
            cell["column"] + cell["columnSpan"])

def workbook_text(cell):
    if cell.get("placeholderText"):
        return cell["placeholderText"]
    if cell["style"].get("spacedDate"):
        return "　".join("".join(cell["text"].split()))
    padding = cell["style"].get("leadingSpaces", int(cell["style"].get("padLeft", False)))
    if padding and cell["text"]:
        return "\n".join(" " * padding + line if line else line for line in cell["text"].split("\n"))
    return cell["text"] or None


def validate_model(model):
    t = model["table"]
    rows, columns = len(t["rowHeightsPt"]), len(t["columnWidthsPt"])
    if not (0 < rows <= 1048576 and 0 < columns <= 16384 and rows * columns <= 1000000):
        raise ValueError("Invalid Excel worksheet dimensions")
    for dim in t["columnWidthsPt"] + t["rowHeightsPt"]:
        if not isfinite(dim) or dim <= 0:
            raise ValueError("Invalid template row or column dimension")
    occupied = set()
    merges = []
    for cell in t["cells"]:
        r, c, q, p = rectangle(cell)
        if not (1 <= r < q <= rows + 1 and 1 <= c < p <= columns + 1):
            raise ValueError("Cell or merge outside the worksheet")
        if q - r + p - c > 2:
            merges.append([r, c, q, p])
        for i in range(r, q):
            for j in range(c, p):
                if (i, j) in occupied:
                    raise ValueError("Overlapping cells or merged ranges")
                occupied.add((i, j))
        text = cell["text"]
        if not isinstance(text, str) or len(text.encode("utf-16-le")) // 2 > 32767 or ILLEGAL_EXCEL.search(text):
            raise ValueError("Source text cannot be represented as an Excel string")
        if bool(text) != (cell["kind"] == "fixed"):
            raise ValueError("Invalid fixed text or blank cell kind")
        marker = cell.get("placeholderText")
        if marker is not None and (cell["kind"] != "input" or cell["role"] != "placeholder" or
                                   marker not in {"□", "○", "◯", "◇", "▢", "＿", "_"} or
                                   [s.get("glyph") for s in cell["sources"]] != [marker]):
            raise ValueError("Invalid source-bound placeholder glyph")
        color = cell["style"].get("color")
        if color is not None and not re.fullmatch(r"[0-9A-F]{6}", color):
            raise ValueError("Invalid RGB cell text color")
    if sorted(merges) != sorted(t["merges"]):
        raise ValueError("Declared merge ranges differ from cell rectangles")


def column_width(points):
    # Excel uses character units based on the default font.
    return min(255, max(0.2, points * 96 / (72 * 7)))


def write_workbook(model, path):
    validate_model(model)
    t = model["table"]
    workbook = Workbook()
    try:
        sheet = workbook.active
        sheet.title = "工程表模板"
        sheet.sheet_view.showGridLines = False
        for i, width in enumerate(t["columnWidthsPt"], 1):
            sheet.column_dimensions[get_column_letter(i)].width = column_width(width)
        for i, height in enumerate(t["rowHeightsPt"], 1):
            sheet.row_dimensions[i].height = min(409, height)
        for definition in t["cells"]:
            r, c, q, p = rectangle(definition)
            cell = sheet.cell(r, c)
            value = workbook_text(definition)
            if value is not None:
                cell.value = value
                cell.data_type = "s"
            style = definition["style"]
            cell.font = Font(name=style["fontName"], size=style["fontSize"], bold=style["bold"],
                             color="FF" + style["color"] if style.get("color") else None)
            marker = bool(definition.get("placeholderText"))
            cell.alignment = Alignment(horizontal=style["align"], vertical=style.get("vertical", "center"), wrap_text=style["wrap"],
                                       shrink_to_fit=False if marker else None)
            if marker:
                cell.number_format = "@"
            cell.border = Border(**{k: Side(style=v, color="000000") for k, v in definition["borders"].items()})
            if p - c + q - r > 2:
                sheet.merge_cells(start_row=r, start_column=c, end_row=q - 1, end_column=p - 1)
        sheet.print_area = f"A1:{get_column_letter(len(t['columnWidthsPt']))}{len(t['rowHeightsPt'])}"
        sheet.page_setup.paperSize = sheet.PAPERSIZE_A4
        sheet.page_setup.orientation = sheet.ORIENTATION_PORTRAIT
        sheet.page_setup.fitToWidth = 1
        sheet.page_setup.fitToHeight = t.get("fitToHeight", 0)
        sheet.page_margins.top = 0.5
        sheet.page_margins.bottom = 0.5
        sheet.page_margins.header = 0.25
        sheet.page_margins.footer = 0.25
        manual = "printGroup" in t and not sheet.page_setup.fitToHeight
        sheet.sheet_properties.pageSetUpPr = PageSetupProperties(fitToPage=not manual)
        if manual:
            sheet.page_setup.scale = max(10, min(100, int(100 * (595 - 108) / sum(t["columnWidthsPt"]))))
            sheet.row_breaks.append(Break(id=t["printGroup"][0] - 1))
        sheet.print_options.horizontalCentered = True
        with path.open("xb") as out:
            workbook.save(out)
    finally:
        workbook.close()


def verify_workbook(model, path, fragments):
    t = model["table"]
    errors = []
    rows, cols = len(t["rowHeightsPt"]), len(t["columnWidthsPt"])
    counts = dict(fixed=0, input=0, structural_blank=0, unclassified_blank=0, signatures=0, dates=0, notes=0,
                  placeholderGlyphs=0, coloredCells=0,
                  merges=len(t["merges"]), fragments=len(fragments), rows=rows, columns=cols)
    try:
        workbook = load_workbook(path, data_only=False, keep_links=False)
    except (ValueError, OSError, KeyError, TypeError, SyntaxError) as exc:
        return [f"Workbook reopen failed ({type(exc).__name__})"], counts
    try:
        if workbook.sheetnames != ["工程表模板"] or workbook.chartsheets:
            return ["Unexpected worksheet list"], counts
        sheet = workbook.active
        manual = "printGroup" in t and not t.get("fitToHeight")
        if (sheet.max_row, sheet.max_column) != (rows, cols) or sheet.protection.sheet:
            errors.append("Worksheet size differs or editing is restricted")
        if sheet.print_area != f"'工程表模板'!$A$1:${get_column_letter(cols)}${rows}" or (
                str(sheet.page_setup.paperSize) != sheet.PAPERSIZE_A4 or sheet.page_setup.fitToWidth != 1 or
                sheet.page_setup.fitToHeight != t.get("fitToHeight", 0) or
                sheet.sheet_properties.pageSetUpPr.fitToPage != (not manual) or
                [b.id for b in sheet.row_breaks.brk] != ([t["printGroup"][0] - 1] if manual else []) or
                sheet.page_margins.top != 0.5 or sheet.page_margins.bottom != 0.5):
            errors.append("Print area or paper settings differ")
        actual = {(m.min_row, m.min_col, m.max_row + 1, m.max_col + 1) for m in sheet.merged_cells.ranges}
        if actual != {tuple(m) for m in t["merges"]}:
            errors.append("Workbook merge ranges differ")
        occupied = set()
        for r, c, q, p in actual:
            if not 1 <= r < q <= rows + 1 or not 1 <= c < p <= cols + 1:
                errors.append("Workbook merge outside model dimensions")
                continue
            for i in range(r, q):
                for j in range(c, p):
                    if (i, j) in occupied:
                        errors.append("Overlapping workbook merge ranges")
                    occupied.add((i, j))
        expected = {}
        for definition in t["cells"]:
            address = definition["row"], definition["column"]
            cell = sheet.cell(*address)
            value = workbook_text(definition)
            counts[definition["kind"]] += 1
            counts["signatures"] += definition["role"] == "signature"
            counts["dates"] += definition["role"] == "date" or definition.get("containsDate", False)
            counts["notes"] += definition["role"] == "note"
            counts["placeholderGlyphs"] += bool(definition.get("placeholderText"))
            counts["coloredCells"] += bool(definition["style"].get("color"))
            expected[address] = value
            if isinstance(cell, MergedCell) or cell.value != value or (value is not None and cell.data_type != "s"):
                errors.append(f"Wrong value, type or editable anchor at {cell.coordinate}")
                continue
            if any(getattr(getattr(cell.border, side), "style", None) != definition["borders"].get(side)
                   for side in ("left", "top", "right", "bottom")):
                errors.append(f"Wrong cell border at {cell.coordinate}")
            style = definition["style"]
            if (cell.font.name != style["fontName"] or cell.font.sz != style["fontSize"] or
                    cell.font.bold != style["bold"] or cell.alignment.horizontal != style["align"] or
                    cell.alignment.vertical != style.get("vertical", "center") or
                    bool(cell.alignment.wrap_text) != style["wrap"]):
                errors.append(f"Wrong cell style at {cell.coordinate}")
            expected_color = "FF" + style["color"] if style.get("color") else None
            color = cell.font.color
            if (color is None and expected_color is not None or
                    color is not None and (color.type != "rgb" or color.rgb != expected_color)):
                errors.append(f"Wrong cell text color at {cell.coordinate}")
            if definition.get("placeholderText") and (cell.number_format != "@" or cell.alignment.shrink_to_fit):
                errors.append(f"Wrong editable placeholder style at {cell.coordinate}")
        for i, width in enumerate(t["columnWidthsPt"], 1):
            d = sheet.column_dimensions.get(get_column_letter(i))
            if d is None or abs(d.width - column_width(width)) > 0.001:
                errors.append(f"Wrong column width at {i}")
        for i, height in enumerate(t["rowHeightsPt"], 1):
            d = sheet.row_dimensions.get(i)
            if d is None or abs(d.height - min(409, height)) > 0.001:
                errors.append(f"Wrong row height at {i}")
        for row in sheet.iter_rows(min_row=1, max_row=rows, min_col=1, max_col=cols):
            for cell in row:
                if cell.value is not None and cell.value != expected.get((cell.row, cell.column)):
                    errors.append(f"Unexpected text at {cell.coordinate}")
        fixed_sources = {(fragment["fragmentId"], c["cellId"]): (c["text"], c["boundingBox"])
                         for fragment in fragments for c in fragment["grid"]["cells"]}
        expected_lines = {(*key, i) for key, (text, _) in fixed_sources.items()
                          for i in range(len(text.split("\n")))}
        mapped = set()
        slices = {}
        for cell in t["cells"]:
            previous_text = []
            for source in cell["sources"]:
                if "cellId" not in source:
                    continue
                key = source["fragmentId"], source["cellId"]
                if fixed_sources.get(key) != (source["text"], source["boundingBox"]):
                    errors.append(f"Source cell evidence differs {key}")
                    continue
                lines = source["text"].split("\n")
                indices = source.get("textLineIndices", list(range(len(lines))))
                if not indices or sorted(set(indices)) != indices or not all(0 <= i < len(lines) for i in indices):
                    errors.append(f"Invalid source text line mapping {key}")
                    continue
                if "lineRange" in source:
                    start, end = source["lineRange"]
                    i = indices[0]
                    if len(indices) != 1 or not 0 <= start < end <= len(lines[i]):
                        errors.append(f"Invalid source text range {key}")
                        continue
                    slices.setdefault((*key, i), []).append((start, end))
                    text = lines[i][start:end].strip()
                else:
                    for i in indices:
                        if (*key, i) in mapped:
                            errors.append(f"Source cell line mapped twice {key} line {i}")
                        mapped.add((*key, i))
                    text = "\n".join(lines[i] for i in indices)
                if text and (not previous_text or previous_text[-1] != text):
                    previous_text.append(text)
            if any("cellId" in s for s in cell["sources"]) and cell["text"] != "\n".join(previous_text):
                errors.append("Mapped cell text differs from original grid text")
        for line_key, intervals in slices.items():
            length = len(fixed_sources[line_key[:2]][0].split("\n")[line_key[2]])
            intervals.sort()
            if (line_key in mapped or intervals[0][0] != 0 or intervals[-1][1] != length
                    or any(a[1] != b[0] for a, b in zip(intervals, intervals[1:]))):
                errors.append(f"Incomplete or overlapping source text ranges {line_key}")
            mapped.add(line_key)
        if mapped != expected_lines or {f["fragmentId"] for f in t["fragments"]} != {
                f["fragmentId"] for f in fragments}:
            errors.append("Approved fragments or grid cells missing from structure")
        elif set(t["physicalPages"]) != {f["physicalPage"] for f in t["fragments"]} | {
                s["physicalPage"] for c in t["cells"] for s in c["sources"]}:
            errors.append("Source physical page set differs")
        if t["title"] and not any(t["title"] in c["text"] for c in t["cells"]):
            errors.append("Bound source title missing")
        if t["tableNumber"] and not any(t["tableNumber"] in c["text"] for c in t["cells"]):
            errors.append("Bound source table number missing")
        if t["fillingCode"] and not any(t["fillingCode"] in c["text"] for c in t["cells"]):
            errors.append("Bound source filling code missing")
        return errors, counts
    finally:
        workbook.close()
