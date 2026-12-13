"""Emit UTF-8 rows with cell addresses, separating sheets by a form feed."""
import csv
import posixpath
import re
import sys
import xml.etree.ElementTree as ET
from datetime import datetime, timedelta
from pathlib import Path
from zipfile import BadZipFile, ZipFile


def clean(value):
    return re.sub(r"[\x00-\x1f]+", " ", value).strip()


def column(n):
    name = ""
    while n:
        n, letter = divmod(n - 1, 26)
        name = chr(65 + letter) + name
    return name


def emit(cells):
    sep = ""
    for ref, value in cells:
        if value:
            sys.stdout.write(f"{sep}{ref}={value}")
            sep = "\t"
    if sep:
        sys.stdout.write("\n")


def delimited(path, sep):
    csv.field_size_limit(4 * 1024 * 1024)
    print("Table")
    with path.open(encoding="utf-8-sig", newline="") as source:
        for n, row in enumerate(csv.reader(source, delimiter=sep, strict=True), 1):
            emit((f"{column(i)}{n}", clean(value)) for i, value in enumerate(row, 1))


class SheetError(ValueError):
    pass


class RowBuilder(ET.TreeBuilder):
    def __init__(self, tags):
        super().__init__()
        self.tags = tags
        self.pending = []
        self.stack = []

    def doctype(self, name, pubid, system):
        raise SheetError("XML document types are not allowed")

    def start(self, tag, attrs):
        if len(self.stack) >= 128:
            raise SheetError("worksheet XML is too deeply nested")
        self.stack.append(super().start(tag, attrs))

    def end(self, tag):
        node = super().end(tag)
        self.stack.pop()
        name = tag.rsplit("}", 1)[-1]
        if isinstance(self.tags[0], tuple):
            name = (self.stack[-1].tag.rsplit("}", 1)[-1] if self.stack else None, name)
        if name in self.tags:
            self.pending.append(node)
            if self.stack:
                self.stack[-1].remove(node)


def records(archive, name, *tags):
    target = RowBuilder(tags)
    parser = ET.XMLParser(target=target)
    with archive.open(name) as stream:
        for block in iter(lambda: stream.read(65536), b""):
            parser.feed(block)
            yield from target.pending
            target.pending.clear()
        parser.close()
        yield from target.pending


def rich(node):
    if node is None:
        return ""
    return clean("".join(t.text or "" for t in node.findall("{*}t") + node.findall("{*}r/{*}t")))


MAX_STYLE_BYTES = 4 * 1024 * 1024
MAX_STYLE_RECORDS = 65536
MAX_FORMAT_CHARS = 128
DATE = "%Y-%m-%d"
CLOCK = "%H:%M"
BUILTIN = {
    **dict.fromkeys(("14", "15", "16", "17"), DATE),
    "18": CLOCK, "19": CLOCK + ":%S", "20": CLOCK, "21": CLOCK + ":%S",
    "22": DATE + " " + CLOCK,
}
DATE_CODE = re.compile(
    r"(?:yy(?:yy)?[-/.]m{1,4}[-/.]d{1,2}|(?:d{1,2}[-/.]m{1,4}|m{1,4}[-/.]d{1,2})[-/.]yy(?:yy)?"
    r"|yy(?:yy)?年m{1,2}月d{1,2}日)"
)


def custom_format(code):
    if len(code) > MAX_FORMAT_CHARS:
        return None
    code = re.sub(r'"([年月日])"', r"\1", code.lower().strip())
    day, _, time = code.partition(" ")
    dated = DATE_CODE.fullmatch(day)
    if dated and not time:
        return DATE
    clock = time if dated else code
    if re.fullmatch(r"h{1,2}:mm(?::ss)?(?: am/pm)?", clock):
        return (DATE + " " if dated else "") + CLOCK + (":%S" if "ss" in clock else "")
    return None


def date_styles(archive, path):
    if archive.getinfo(path).file_size > MAX_STYLE_BYTES:
        return {}
    formats = {}
    styles = []
    nodes = records(archive, path, ("numFmts", "numFmt"), ("cellXfs", "xf"))
    for count, node in enumerate(nodes, 1):
        if count > MAX_STYLE_RECORDS:
            return {}
        key = node.get("numFmtId")
        if node.tag.rsplit("}", 1)[-1] == "numFmt":
            formats[key] = custom_format(node.get("formatCode", "")) if key not in formats else None
        else:
            applied = node.get("applyNumberFormat", "1") in ("1", "true")
            styles.append(key if applied else None)
    return {str(i): formats.get(n, BUILTIN.get(n)) for i, n in enumerate(styles) if n}


def dated_value(value, style, epoch1904):
    if not style or len(value) > 32 or not re.fullmatch(r"[0-9]+(?:\.[0-9]+)?(?:[eE][+-]?[0-9]{1,3})?", value):
        return value
    serial = float(value)
    if not 0 <= serial < 3000000:
        return value
    day = int(serial)
    seconds = min(round((serial - day) * 86400), 86399)
    if not epoch1904 and style.startswith(DATE):
        if day in (0, 60):
            return value
        day -= int(day > 60)
    try:
        origin = datetime(1904, 1, 1) if epoch1904 else datetime(1899, 12, 31)
        stamp = origin + timedelta(days=day, seconds=seconds)
    except OverflowError:
        return value
    return f"{value} [{stamp.strftime(style)}]"


def cell_value(cell, strings, styles, epoch1904):
    kind = cell.get("t", "n")
    value = clean(cell.findtext("{*}v") or "")
    if kind == "inlineStr":
        value = rich(cell.find("{*}is"))
    elif kind == "s":
        if not value.isdecimal():
            raise SheetError("invalid shared string reference")
        value = strings[int(value)]
    elif kind == "b" and value:
        value = "TRUE" if value == "1" else "FALSE"
    elif kind == "n" and styles:
        value = dated_value(value, styles.get(cell.get("s")), epoch1904)
    formula = clean(cell.findtext("{*}f") or "")
    if formula:
        return f"{value} [={formula}]" if value else f"[={formula}]"
    return value


def row_cells(row, number, strings, styles, epoch1904):
    next_column = 1
    for cell in row.findall("{*}c"):
        ref = cell.get("r") or f"{column(next_column)}{number}"
        address = re.fullmatch(r"([A-Z]{1,3})[1-9][0-9]{0,6}", ref)
        if not address:
            raise SheetError("invalid cell reference")
        index = 0
        for letter in address[1]:
            index = index * 26 + ord(letter) - 64
        next_column = index + 1
        yield ref, cell_value(cell, strings, styles, epoch1904)


def workbook(archive):
    if sum(part.file_size for part in archive.infolist()) > 128 * 1024 * 1024:
        raise SheetError("expanded workbook exceeds 128 MiB")
    targets = {}
    strings = None
    styles = None
    for rel in records(archive, "xl/_rels/workbook.xml.rels", "Relationship"):
        if rel.get("TargetMode") == "External":
            continue
        kind = rel.attrib["Type"].rsplit("/", 1)[-1]
        target = posixpath.normpath(posixpath.join("/xl", rel.attrib["Target"])).lstrip("/")
        if kind == "worksheet":
            targets[rel.attrib["Id"]] = target
        elif kind == "styles":
            if styles is not None:
                raise SheetError("duplicate workbook styles")
            styles = date_styles(archive, target)
        elif kind == "sharedStrings":
            if strings is not None:
                raise SheetError("duplicate shared strings")
            strings = [rich(item) for item in records(archive, target, "si")]
    seen = set()
    epoch1904 = False
    for sheet in records(archive, "xl/workbook.xml", "workbookPr", "sheet"):
        if sheet.tag.rsplit("}", 1)[-1] == "workbookPr":
            epoch = sheet.get("date1904", "0")
            if epoch not in ("0", "false", "1", "true"):
                styles = None
            epoch1904 = epoch in ("1", "true")
            continue
        key = next(v for k, v in sheet.attrib.items() if k.endswith("}id"))
        if key not in targets:
            continue
        target = targets[key]
        if target in seen:
            raise SheetError("duplicate worksheet")
        if seen:
            sys.stdout.write("\f")
        seen.add(target)
        print(clean(sheet.attrib["name"]))
        n = 0
        for row in records(archive, target, "row"):
            n = int(row.get("r", n + 1))
            if not 1 <= n <= 1048576:
                raise SheetError("invalid row number")
            emit(row_cells(row, n, strings or (), styles, epoch1904))
    if not seen:
        raise SheetError("no worksheets found")


if __name__ == "__main__":
    try:
        path = Path(sys.argv[1])
        sep = {".csv": ",", ".tsv": "\t"}.get(path.suffix.lower())
        if sep:
            delimited(path, sep)
        else:
            with ZipFile(path) as archive:
                workbook(archive)
    except SheetError as error:
        sys.exit(f"Cannot read spreadsheet ({error})")
    except UnicodeDecodeError:
        sys.exit("Cannot read spreadsheet (expected UTF-8)")
    except (BadZipFile, ET.ParseError, KeyError, IndexError, ValueError, StopIteration):
        sys.exit("Cannot read spreadsheet (invalid workbook)")
    except Exception as error:
        sys.exit(f"Cannot read spreadsheet ({type(error).__name__})")
