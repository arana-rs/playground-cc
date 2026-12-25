#!/usr/bin/env python3
"""Check the spec (design/README.md and the other design/*.md): links and error codes.

Usage: python3 design/check_links.py   (from any directory)

- Links: every relative link points to an existing file and heading anchor.
- Diagnostic codes: every code written in the spec (`area.reason`, as in
  `limit.steps`) is listed in design/errors.md, and every code listed there
  is used somewhere else. Skipped while design/errors.md does not exist.

Exits 1 and lists each problem when any is found.
"""

import re
import sys
from pathlib import Path

DESIGN = Path(__file__).resolve().parent
INDEX = DESIGN / "README.md"
ERRORS = DESIGN / "errors.md"
LINK = re.compile(r"\]\(([^)\s]+)\)")
HEADING = re.compile(r"^#+\s+(.*)$", re.M)
CATALOG_ROW = re.compile(r"^\| `([a-z]+\.[a-z_]+)` \|", re.M)
CODE = re.compile(r"`([a-z]+\.[a-z_]+)`")
# Backticked `area.reason` tokens that are not error codes (event names, file names).
NOT_CODES: set[str] = {"name.c", "name.in", "name.out", "name.status", "name.json"}


def slug(heading: str) -> str:
    """GitHub-style anchor: lower-case, punctuation dropped, spaces to hyphens."""
    text = re.sub(r"[^\w\- ]", "", heading.strip().lower())
    return text.replace(" ", "-")


def check_links(files: list[Path]) -> list[str]:
    anchors = {f.resolve(): {slug(h) for h in HEADING.findall(f.read_text())} for f in files}
    broken = []
    for f in files:
        for target in LINK.findall(f.read_text()):
            if target.startswith(("http://", "https://", "mailto:")):
                continue
            path, _, anchor = target.partition("#")
            dest = (f.parent / path).resolve() if path else f.resolve()
            if dest not in anchors:
                if not dest.exists():
                    broken.append(f"missing file: {f.relative_to(DESIGN)} -> {target}")
                continue
            if anchor and anchor not in anchors[dest]:
                broken.append(f"missing anchor: {f.relative_to(DESIGN)} -> {target}")
    return broken


def check_codes(files: list[Path]) -> list[str]:
    if not ERRORS.exists():
        return []
    catalog = set(CATALOG_ROW.findall(ERRORS.read_text()))
    areas = {code.split(".")[0] for code in catalog}
    problems, used = [], set()
    for f in files:
        if f.resolve() == ERRORS.resolve():
            continue
        for code in CODE.findall(f.read_text()):
            if code.split(".")[0] not in areas or code in NOT_CODES:
                continue
            used.add(code)
            if code not in catalog:
                problems.append(f"unknown error code: {f.relative_to(DESIGN)} -> {code}")
    for code in sorted(catalog - used):
        problems.append(f"unused error code: errors.md -> {code}")
    return problems


def main() -> int:
    files = [INDEX, *sorted(f for f in DESIGN.glob("*.md") if f != INDEX)]
    broken = check_links(files)
    codes = check_codes(files)
    for line in broken + codes:
        print(line)
    print(f"{len(broken)} broken link(s)")
    print(f"{len(codes)} error code problem(s)")
    return 1 if broken or codes else 0


if __name__ == "__main__":
    sys.exit(main())
