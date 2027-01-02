"""纪要摘要支持的小标题、段落、表格；页面、长图和 Word 共用同一套分段规则。"""
import html
import re


def _cells(line):
    row = line.removeprefix("|")
    if not row.endswith(r"\|"):
        row = row.removesuffix("|")
    return [s.strip().replace(r"\|", "|") for s in re.split(r"(?<!\\)\|", row)]


def blocks(summary):
    lines = [s.strip() for s in summary.splitlines()]
    i = 0
    while i < len(lines):
        line = lines[i]
        i += 1
        if not line:
            continue
        heading = re.fullmatch(r"#{1,6}\s+(.+)", line)
        if heading:
            yield "heading", heading[1]
            continue
        if "|" in line and i < len(lines):
            header, divider = _cells(line), _cells(lines[i])
            if len(header) == len(divider) and all(re.fullmatch(r":?-{3,}:?", c) for c in divider):
                rows = [header]
                i += 1
                while i < len(lines) and "|" in lines[i] and len(_cells(lines[i])) == len(header):
                    rows.append(_cells(lines[i]))
                    i += 1
                yield "table", rows
                continue
        yield "paragraph", line


def inline(text):
    return re.sub(r"\*\*(.+?)\*\*", r"<mark>\1</mark>", html.escape(text))


def as_html(summary):
    def cells(row, tag):
        return "<tr>" + "".join(f"<{tag}>{inline(c)}</{tag}>" for c in row) + "</tr>"

    parts = []
    for kind, value in blocks(summary):
        if kind == "table":
            parts.append("<div class='summary-table'><table><thead>" + cells(value[0], "th") + "</thead><tbody>"
                         + "".join(cells(row, "td") for row in value[1:]) + "</tbody></table></div>")
        else:
            tag = "h3" if kind == "heading" else "p"
            parts.append(f"<{tag}>{inline(value)}</{tag}>")
    return "".join(parts)


def write_word(doc, summary):
    def fill(paragraph, text):
        for i, chunk in enumerate(re.split(r"\*\*(.+?)\*\*", text)):
            run = paragraph.add_run(chunk)
            if i % 2:
                run.bold = True

    for kind, value in blocks(summary):
        if kind == "table":
            table = doc.add_table(rows=0, cols=len(value[0]))
            table.style = "Table Grid"
            for row in value:
                for cell, text in zip(table.add_row().cells, row):
                    fill(cell.paragraphs[0], text)
        else:
            paragraph = doc.add_heading(level=3) if kind == "heading" else doc.add_paragraph()
            fill(paragraph, value)
