import json
from pathlib import Path
import re
import statistics
import subprocess
import sys
import tempfile
import unicodedata

import pdfplumber


MAX_PAGES = 8
MAX_OCR_PAGES = 3
DOI = re.compile(
    r"(?:(?:https?://)?(?:dx\.)?doi\.org/|\bdoi\s*[:：]\s*)"
    r"(10\.\d{4,9}/[-a-z0-9._;()/:+]+)", re.I,
)
BARE_DOI = re.compile(r"(10\.\d{4,9}/[-a-z0-9._;()/:+]+)[.,;]?", re.I)
SECTION = re.compile(
    r"\b(?:abstract|introduction|keywords|references|public summary|received|accepted|"
    r"correspondence|university|institute|published online)\b|摘要|关键词|作者单位", re.I,
)
LABEL = re.compile(
    r"^(?:article(?: in press)?|research\s*article|original\s*article|report|review|"
    r"advertisement|supporting information|supplementary (?:material|information)|"
    r"abstract|graphical abstract|introduction|public summary|open access)(?:\s*[:：.]|$)", re.I,
)
AUTHOR = re.compile(
    r"(?:[A-Z][a-zÀ-ÿ]{1,}(?:[ -][A-Z][a-zÀ-ÿ]{1,}){1,3}[^a-z]{0,7}[,·;&†‡]){2}"
)
AUTHOR_LIST = re.compile(r"[,·;，、].*[,·;，、]")


def lines_of(page):
    lines = []
    # Deduplicating overlaid glyphs prevents common double-text extraction.
    for line in page.dedupe_chars().extract_text_lines():
        text = " ".join(unicodedata.normalize("NFC", line["text"]).split())
        sizes = [char["size"] for char in line["chars"] if char["text"].strip()]
        if text and sizes:
            lines.append({**line, "text": text, "size": statistics.median(sizes)})
    return sorted(lines, key=lambda line: line["top"])


def candidates(lines, width, height):
    sizes = [line["size"] for line in lines if len(line["text"]) >= 35]
    if not sizes:
        return []
    body_size = statistics.median(sizes)
    groups = []
    for line in lines:
        text = line["text"]
        if (
            not 0.025 * height <= line["top"] <= 0.53 * height
            or line["size"] < max(12, body_size * 1.23)
            or len(text) < 3
            or "(cid:" in text
            or LABEL.match(text)
            or DOI.search(text)
        ):
            continue
        previous = groups[-1][-1] if groups else None
        if previous and (
            line["top"] - previous["top"] <= previous["size"] * 1.85
            and abs(line["size"] - previous["size"]) <= previous["size"] * 0.14
            and (abs(line["x0"] - previous["x0"]) <= width * 0.10
                 or abs((line["x0"] + line["x1"]) - (previous["x0"] + previous["x1"])) <= width * 0.18)
        ):
            groups[-1].append(line)
        else:
            groups.append([line])

    titles = []
    for group in groups:
        title = re.sub(r"(?<=\w)([-‐‑]) (?=\w)", r"\1", " ".join(line["text"] for line in group))
        first = group[0]
        last = group[-1]
        corrupt = any(
            "(cid:" in line["text"] and first["top"] <= line["top"] <= last["bottom"]
            and line["x1"] >= first["x0"] and line["x0"] <= first["x1"]
            for line in lines
        )
        if len(title) > 450 or corrupt or re.search(r"https?://|www\.|©", title, re.I):
            continue
        if len(re.findall(r"[A-Za-z][A-Za-z-]*", title)) < 4 and len(re.findall(r"[\u3400-\u9fff]", title)) < 8:
            continue
        following = [
            line for line in lines
            if last["bottom"] <= line["top"] <= last["bottom"] + max(110, last["size"] * 5)
            and len(line["text"]) > 4
        ]
        evidence = False
        for line in following:
            if line["size"] >= last["size"] * 0.95 and not LABEL.match(line["text"]):
                break
            text = line["text"]
            if SECTION.search(text) or AUTHOR.search(text) or (
                line["size"] < last["size"] * 0.90 and AUTHOR_LIST.search(text)
                and (re.search(r"\b[A-Z][a-z]+ [A-Z][a-z]+\b", text) or re.search(r"[\u3400-\u9fff]", text))
            ):
                evidence = True
                break
        if evidence:
            titles.append((last["size"] / body_size, title))
    return titles


def page_metadata(lines, width, height):
    titles = candidates(lines, width, height)
    abstract = any(
        line["top"] <= height * 0.60 and re.search(r"\babstract\b|摘要", line["text"], re.I)
        for line in lines
    )
    # Accept isolated header DOIs and publication/rights lines, not links in body prose.
    identifiers = set()
    for line in lines:
        text = line["text"]
        match = DOI.search(text) or BARE_DOI.fullmatch(text)
        if not match:
            continue
        prefix = text[:match.start()].strip()
        header = line["top"] <= height * 0.28 and (
            not prefix or re.search(r"\b(?:published|accepted|citation|received)\b", prefix, re.I)
        )
        footer = (bool(titles) or abstract) and line["top"] >= height * 0.86 and (
            not prefix or re.match(r"^(?:©|copyright\b)", prefix, re.I)
        )
        if header or footer:
            identifiers.add(match.group(1).rstrip(".,;").lower())
    return {
        "doi": next(iter(identifiers)) if len(identifiers) == 1 else None,
        "title": max(titles)[1] if titles else None,
    }


def is_raster_page(page, lines):
    if sum(char.isalnum() for line in lines for char in line["text"]) >= 24:
        return False
    # A large page-filling image plus negligible selectable text indicates a scan.
    width, height = page.width, page.height
    return any(
        min(image["width"], width) * min(image["height"], height) >= width * height * 0.65
        for image in page.images
    )


def ocr_lines(document, page_index, image_path):
    page = document[page_index]
    try:
        width, height = page.get_size()
        scale = min(3, 2300 / max(width, height))
        bitmap = page.render(scale=scale)
        try:
            bitmap.to_pil().save(image_path)
        finally:
            bitmap.close()
    finally:
        page.close()
    script = Path(__file__).with_name("pdf-page-ocr.ps1")
    result = subprocess.run(
        ["powershell.exe", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
         "-File", str(script), "-ImagePath", str(image_path)],
        check=True, capture_output=True, encoding="utf-8", timeout=9,
        creationflags=subprocess.CREATE_NO_WINDOW,
    )
    lines = []
    for line in json.loads(result.stdout):
        lines.append({
            "text": " ".join(line["text"].split()),
            **{key: line[key] / scale for key in ("x0", "x1", "top", "bottom")},
            "size": statistics.median(line["heights"]) / scale * 1.30,
        })
    return sorted(lines, key=lambda line: line["top"]), width, height


def extract(file):
    empty = {"doi": None, "title": None}
    scanned = []
    identifiers = set()
    with pdfplumber.open(file, pages=range(1, MAX_PAGES + 1)) as pdf:
        for page in pdf.pages:
            try:
                lines = lines_of(page)
                metadata = page_metadata(lines, page.width, page.height)
                if metadata["title"]:
                    return metadata
                if metadata["doi"]:
                    identifiers.add(metadata["doi"])
                if is_raster_page(page, lines):
                    scanned.append(page.page_number - 1)
            except (ValueError, KeyError, TypeError):
                continue
            finally:
                page.close()
    if len(identifiers) == 1:
        return {"doi": next(iter(identifiers)), "title": None}
    if not scanned:
        return empty

    import pypdfium2

    folder = Path(file).resolve().parent
    with pypdfium2.PdfDocument(file) as document, tempfile.TemporaryDirectory(prefix="ocr-", dir=folder) as cache:
        image_path = Path(cache) / "page.png"
        for index in scanned[:MAX_OCR_PAGES]:
            try:
                lines, width, height = ocr_lines(document, index, image_path)
                metadata = page_metadata(lines, width, height)
                if metadata["doi"] or metadata["title"]:
                    return metadata
            except (OSError, ValueError, subprocess.SubprocessError, pypdfium2.PdfiumError):
                continue
    return empty


if __name__ == "__main__":
    try:
        print(json.dumps(extract(sys.argv[1]), ensure_ascii=True))
    except Exception:
        print("{}")
