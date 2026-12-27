"""A selected pdfplumber table, in physical page points. No document or file access."""
from bisect import bisect_right
from collections import Counter
from math import hypot, isfinite
from statistics import mean
from unicodedata import normalize

TOLERANCE = 0.01
MAX_SLOTS = 1_000_000
MAX_CELLS = 50_000
MAX_GLYPHS = 200_000
MAX_OBJECTS = 10_000


class GridLimit(Exception):
    pass


def cluster_edges(boxes, axis, tolerance):
    """Lab layout.cluster_edges, with a veto on collapsing either side of a real cell."""
    if not 0 <= tolerance <= TOLERANCE:
        raise ValueError("Invalid tolerance")
    values = set()
    starts = {}
    for box in boxes:
        left, right = box[axis], box[axis + 2]
        values.update((left, right))
        starts[right] = max(left, starts.get(right, left))
    groups = []
    for value in sorted(values):
        # Compare to the first member, not the last: A~B~C does not imply A~C.
        if (not groups or value - groups[-1][0] > tolerance
                or starts.get(value, -float("inf")) >= groups[-1][0]):
            groups.append([])
        groups[-1].append(value)
    return list(map(mean, groups)), {v: i for i, group in enumerate(groups) for v in group}


def rect(item):
    return [item[k] for k in ("x0", "top", "x1", "bottom")]


def contains(outer, inner):
    return (outer[0] <= inner[0] and outer[1] <= inner[1]
            and outer[2] >= inner[2] and outer[3] >= inner[3])


def color(value):
    if isinstance(value, (tuple, list)):
        if value and all(type(v) in (int, float) and isfinite(v) for v in value):
            return list(value)
    elif type(value) in (int, float) and isfinite(value):
        return value
    return None


def measure(value, unit):
    return value * unit if type(value) in (int, float) and isfinite(value) and value >= 0 else None


def objects(page, candidate, physical, unit):
    edges, images = [], []
    l, t, r, b = candidate
    for edge in page.edges:
        box = rect(edge)
        if box[0] <= r and box[1] <= b and box[2] >= l and box[3] >= t:
            if len(edges) >= MAX_OBJECTS:
                raise GridLimit()
            x0, top, x1, bottom = physical(box)
            stroke = edge.get("stroking_color" if edge.get("stroke", True) else "non_stroking_color")
            edges.append(dict(boundingBox=[x0, top, x1, bottom], orientation=edge.get("orientation"),
                              length=hypot(x1 - x0, bottom - top), lineWidth=measure(edge.get("linewidth"), unit),
                              color=color(stroke)))
    for image in page.images:
        box = rect(image)
        if box[0] < r and box[1] < b and box[2] > l and box[3] > t:
            if len(images) >= MAX_OBJECTS:
                raise GridLimit()
            relation = ("inside" if contains(candidate, box) else
                        "contains" if contains(box, candidate) else "intersects")
            x0, top, x1, bottom = physical(box)
            images.append(dict(boundingBox=[x0, top, x1, bottom], width=x1 - x0, height=bottom - top,
                               relation=relation))
    return edges, images


def check_size(width, height):
    if max(width, height, width * height) > MAX_SLOTS:
        raise GridLimit()


def read_glyphs(page, candidate, boxes, physical, unit):
    """Use Table.extract's midpoint test before rounding or clustering any coordinates.

    Index the unmodified rectangles so we don't scan all characters per row and per
    cell. Unlike Table.rows' x0 dictionary, this also retains duplicate anchors.
    """
    x, xi = cluster_edges(boxes, 0, 0)
    y, yi = cluster_edges(boxes, 1, 0)
    width = len(x) - 1
    check_size(width, len(y) - 1)
    owners = [None] * (width * (len(y) - 1))
    visits = 0
    for index, (l, t, r, b) in enumerate(boxes):
        visits += (yi[b] - yi[t]) * (xi[r] - xi[l])
        if visits > MAX_SLOTS * 2:
            raise GridLimit()
        for row in range(yi[t], yi[b]):
            for column in range(xi[l], xi[r]):
                slot = row * width + column
                previous = owners[slot]
                if previous is None:
                    owners[slot] = index
                elif isinstance(previous, list):
                    previous.append(index)
                else:
                    owners[slot] = [previous, index]
    glyphs, groups = [], [[] for _ in boxes]
    l, t, r, b = candidate
    links = 0
    for char in page.chars:
        box = rect(char)
        mx, my = (box[0] + box[2]) / 2, (box[1] + box[3]) / 2
        if not (l <= mx < r and t <= my < b):
            continue
        if len(glyphs) >= MAX_GLYPHS:
            raise GridLimit()
        col, row = bisect_right(x, mx) - 1, bisect_right(y, my) - 1
        owner = owners[row * width + col] if 0 <= col < width and 0 <= row < len(y) - 1 else None
        # Ambiguous glyphs are not arbitrarily assigned to one overlapping cell.
        # Preserve each original rectangle's text as pdfplumber would extract it.
        if owner is not None:
            for index in owner if isinstance(owner, list) else [owner]:
                links += 1
                if links > MAX_GLYPHS * 2:
                    raise GridLimit()
                groups[index].append(char)
        glyphs.append(dict(boundingBox=physical(box), text=char["text"], fontName=char.get("fontname"),
                           fontSize=measure(char.get("size"), unit), color=color(char.get("non_stroking_color")),
                           colorSpace=char.get("ncs"), cellId=f"c{owner + 1}" if isinstance(owner, int) else None))
    return glyphs, groups


def nonspace(text):
    # Character counts are a loss detector only. Never rewrite the original string.
    return Counter("".join(normalize("NFKC", text).split()))


def validate(grid, source, glyphs):
    """Validate mapped cells against the source and Lab's half-open slot coverage."""
    errors, warnings = [], []
    counts, overflow = Counter(), {}

    def report(target, code, **where):
        counts[code] += 1
        if counts[code] <= 100:
            target.append(dict(code=code, **where))
        else:
            if code not in overflow:
                overflow[code] = dict(code=code, omitted=0)
                target.append(overflow[code])
            overflow[code]["omitted"] += 1

    cells, x, y = grid["cells"], grid["X"], grid["Y"]
    width, height = grid["columnCount"], grid["rowCount"]
    check_size(width, height)
    for axis, size, name in ((x, width, "invalid_x_axis"), (y, height, "invalid_y_axis")):
        if (size < 1 or len(axis) != size + 1 or not all(map(isfinite, axis))
                or any(a >= b for a, b in zip(axis, axis[1:]))):
            report(errors, name)
    if len(source) != len(cells):
        report(errors, "raw_count_mismatch")
    by_id = {cell["cellId"]: cell for cell in cells}
    for index, (box, text) in enumerate(source):
        cell = by_id.get(f"c{index + 1}")
        if not cell or cell["text"] != text or cell["isEmpty"] != (text == ""):
            report(errors, "blank_cell_lost" if text == "" else "cell_text_mismatch", sourceCellIndex=index)
        if cell and (cell["boundingBox"] != box or cell["sourceCellIndex"] != index):
            report(errors, "source_mismatch", sourceCellIndex=index)

    slots = [None] * (width * height)
    seen, visits = set(), 0
    for index, cell in enumerate(cells):
        box = cell["boundingBox"]
        if (len(box) != 4 or not all(map(isfinite, box)) or box[0] >= box[2] or box[1] >= box[3]):
            report(errors, "invalid_cell_box", sourceCellIndex=index)
        elif not contains(grid["boundingBox"], box):
            report(errors, "outside_candidate", sourceCellIndex=index)
        if not all(type(cell[k]) is int for k in ("column", "row", "columnSpan", "rowSpan")):
            report(errors, "invalid_span", sourceCellIndex=index)
            continue
        i, j = cell["column"], cell["row"]
        p, q = i + cell["columnSpan"], j + cell["rowSpan"]
        if not (0 <= i < p <= width and 0 <= j < q <= height):
            report(errors, "invalid_span", sourceCellIndex=index)
            continue
        if (p < len(x) and q < len(y) and len(box) == 4 and
                any(abs(a - b) > TOLERANCE for a, b in zip(box, (x[i], y[j], x[p], y[q])))):
            report(errors, "mapping_mismatch", sourceCellIndex=index)
        if (i, j, p, q) in seen:
            report(warnings, "duplicate_cell", sourceCellIndex=index)
        seen.add((i, j, p, q))
        visits += (p - i) * (q - j)
        if visits > MAX_SLOTS * 2:
            raise GridLimit()
        overlap = False
        for row in range(j, q):
            for column in range(i, p):
                pos = row * width + column
                if slots[pos] is None:
                    slots[pos] = index
                elif not overlap:
                    report(warnings, "overlap", row=row, column=column,
                           sourceCellIndex=index, otherCellIndex=slots[pos])
                    overlap = True

    for row in range(height):
        column = 0
        while column < width:
            if slots[row * width + column] is not None:
                column += 1
                continue
            start = column
            while column < width and slots[row * width + column] is None:
                column += 1
            report(warnings, "missing_slot", row=row, column=start, columnSpan=column - start)

    chars = {}
    for index, glyph in enumerate(glyphs):
        if glyph["cellId"] not in by_id:
            report(warnings, "unassigned_glyph", glyphIndex=index)
        else:
            chars.setdefault(glyph["cellId"], []).append(glyph["text"])
    for cell_id, letters in chars.items():
        cell = by_id[cell_id]
        if nonspace("".join(letters)) - nonspace(cell["text"]):
            report(warnings, "glyph_text_loss", sourceCellIndex=cell["sourceCellIndex"])
    return dict(status="failed" if errors else "needs_review" if warnings else "valid",
                errors=errors, warnings=warnings, rawCellCount=len(source), mappedCellCount=len(cells))


def extract_grid(page, table, unit, candidate_id):
    """Adapt exp-002.4 forms.pdf_info(grid --details) and layout.fragment."""
    from pdfplumber.utils import extract_text

    left, top = page.mediabox[:2]

    def physical(box):
        l, t, r, b = box
        return [(l - left) * unit, (t - top) * unit, (r - left) * unit, (b - top) * unit]

    if len(table.cells) > MAX_CELLS:
        raise GridLimit()
    # Lab's row-major order, skipping only the None merge placeholders. Use
    # pdfplumber's own cell text function, without trimming, reflowing or OCR.
    raw = sorted(table.cells, key=lambda box: (box[1], box[0]))
    glyphs, groups = read_glyphs(page, table.bbox, raw, physical, unit)
    edges, images = objects(page, table.bbox, physical, unit)
    boxes = list(map(physical, raw))
    source = [(box, extract_text(chars)) for box, chars in zip(boxes, groups, strict=True)]
    x, xi = cluster_edges(boxes, 0, TOLERANCE)
    y, yi = cluster_edges(boxes, 1, TOLERANCE)
    cells = []
    for index, (box, text) in enumerate(source):
        l, t, r, b = box
        i, j, p, q = xi[l], yi[t], xi[r], yi[b]
        cells.append(dict(cellId=f"c{index + 1}", sourceCellIndex=index, physicalPage=page.page_number,
                          candidateId=candidate_id, boundingBox=box, row=j, column=i, rowSpan=q - j,
                          columnSpan=p - i, text=text, isEmpty=text == ""))
    grid = dict(boundingBox=physical(table.bbox), X=x, Y=y, rowCount=len(y) - 1, columnCount=len(x) - 1,
                cells=cells, tolerance=TOLERANCE)
    validation = validate(grid, source, glyphs)
    codes = {issue["code"] for issue in validation["errors"] + validation["warnings"]}
    grid.update(validation=validation, warnings=sorted(codes))
    return grid, dict(glyphs=glyphs, edges=edges, images=images)
