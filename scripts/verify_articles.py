#!/usr/bin/env python3
"""Automated Medium / DEV.to & style-guide verifier for EN and JA articles.

Usage:
    python3 scripts/verify_articles.py article/article_en.md article/article_ja.md
    python3 scripts/verify_articles.py --self-test
"""

from __future__ import annotations

import argparse
from dataclasses import dataclass
from pathlib import Path
import re
import sys
import tempfile


@dataclass
class Issue:
    severity: str  # "ERROR" | "WARN"
    rule: str
    line: int
    message: str


BANNED_JA = [
    "100%",
    "完全に",
    "一切",
    "決定的な",
    "絶対に",
    "間違いなく",
    "完璧に",
    "圧倒的な",
    "革命的",
]

BANNED_EN_PATTERNS = [
    (r"\b100%", "100%"),
    (r"\bcompletely\b", "completely"),
    (r"\babsolutely\b", "absolutely"),
    (r"\bguaranteed?\b", "guarantee(d)"),
    (r"\bflawless(ly)?\b", "flawless(ly)"),
    (r"\bdefinitive(ly)?\b", "definitive(ly)"),
    (r"\brevolutionary\b", "revolutionary"),
    (r"\bgame[- ]changing\b", "game-changing"),
    (r"\bunbeatable\b", "unbeatable"),
]

REF_HEADING_RE = re.compile(
    r"^#{1,6}\s+(?:references?|bibliography|sources|further\s+reading|citations|参考文献|出典|参考リンク|リファレンス)\b",
    re.IGNORECASE,
)

IMAGE_RE = re.compile(r"!\[(?P<alt>[^\]]*)\]\((?P<src>[^)\s]+)\)")
INLINE_CODE_LINK_RE = re.compile(r"`\[[^\]]+\]\(https?://[^)]+\)`|\[`[^`]+`\]\(https?://[^)]+\)|\[[^\]]+\]\(`https?://[^`]+`\)")
TABLE_ROW_RE = re.compile(r"^\s*\|.*\|\s*$")
NESTED_BULLET_RE = re.compile(r"^(?:[ \t]{2,}|\t+)(?:[-*+]|\d+\.)\s+")
FIG_NUM_EN_RE = re.compile(r"(?:Figure|Fig\.)\s*(\d+)", re.IGNORECASE)
FIG_NUM_JA_RE = re.compile(r"図\s*(\d+)")
CAPTION_LINE_RE = re.compile(r"^\s*([_*]).+([_*])\s*$")
POLITE_END_RE = re.compile(r"(?:です|ます|でした|ました|ません|ましょう|ください|ございます|あります|なります|します|できます|いません|ありません|でしょう|でしょうか|ですね|ますね|ですよね)[。！？!?…」』）)]*\s*$")
PLAIN_END_RE = re.compile(r"(?:である|だった|ではない|しない|できない|なる|する|ある|いる|った|いた|えた|めた|れた|けた|した|のだ|んだ|だ|か)[。！？!?…」』）)]*\s*$")


def detect_lang(path: Path, text: str) -> str:
    name = path.name.lower()
    if "_ja" in name or name.endswith(".ja.md"):
        return "ja"
    if "_en" in name or name.endswith(".en.md"):
        return "en"
    ja_chars = len(re.findall(r"[\u3040-\u30ff\u4e00-\u9fff]", text))
    return "ja" if ja_chars > 50 else "en"


def strip_frontmatter(lines: list[str]) -> tuple[dict[str, str], int]:
    """Return (frontmatter_dict, body_start_index)."""
    if not lines or lines[0].strip() != "---":
        return {}, 0
    fm: dict[str, str] = {}
    for idx in range(1, len(lines)):
        stripped = lines[idx].strip()
        if stripped == "---":
            return fm, idx + 1
        if ":" in lines[idx]:
            key, val = lines[idx].split(":", 1)
            fm[key.strip().lower()] = val.strip().strip('"').strip("'")
    return {}, 0


def check_article(path: Path, lang: str | None = None) -> list[Issue]:
    text = path.read_text(encoding="utf-8")
    lines = text.splitlines()
    detected_lang = lang or detect_lang(path, text)
    issues: list[Issue] = []

    fm, body_start = strip_frontmatter(lines)

    # Subtitle check (EN <= 100 chars)
    if detected_lang == "en":
        subtitle = fm.get("subtitle", "")
        if not subtitle:
            for idx in range(body_start, min(body_start + 10, len(lines))):
                s = lines[idx].strip()
                if s.startswith(">"):
                    subtitle = re.sub(r"^>\s*\*{0,2}|\*{0,2}$", "", s).strip()
                    break
                if re.match(r"^##\s+Subtitle\b", s, re.IGNORECASE) and idx + 1 < len(lines):
                    subtitle = lines[idx + 1].strip()
                    break
        if subtitle and len(subtitle) > 100:
            issues.append(
                Issue("ERROR", "en_subtitle_length", 1, f"EN subtitle is {len(subtitle)} chars (limit: 100).")
            )

    # Abstract check (EN <= 100 words)
    if detected_lang == "en":
        abstract_text = ""
        abstract_line = 0
        for idx in range(body_start, len(lines)):
            s = lines[idx].strip()
            if re.match(r"^#{1,3}\s+Abstract\b", s, re.IGNORECASE):
                abstract_line = idx + 1
                buf: list[str] = []
                for j in range(idx + 1, len(lines)):
                    if re.match(r"^#{1,6}\s+", lines[j]) or lines[j].strip() == "---":
                        break
                    if lines[j].strip():
                        buf.append(lines[j].strip())
                abstract_text = " ".join(buf)
                break
        if abstract_text:
            words = re.findall(r"[A-Za-z0-9'’/-]+", abstract_text)
            if len(words) > 100:
                issues.append(
                    Issue(
                        "ERROR",
                        "en_abstract_length",
                        abstract_line,
                        f"EN Abstract is {len(words)} words (limit: 100).",
                    )
                )

    in_code = False
    fig_numbers: list[tuple[int, int]] = []  # (line_no, number)
    in_ja_para_buf: list[tuple[int, str]] = []

    def flush_ja_para() -> None:
        if not in_ja_para_buf:
            return
        start_line = in_ja_para_buf[0][0]
        para = " ".join(s for _, s in in_ja_para_buf).strip()
        in_ja_para_buf.clear()
        if not para:
            return
        # Skip blockquotes, captions, horizontal rules, HTML, image lines, single labels
        if para.startswith((">", "![", "_", "*", "<", ":::", "|", "-")):
            return
        if len(para) < 12:
            return
        # Only flag if paragraph clearly ends in a Japanese plain form instead of です/ます
        if PLAIN_END_RE.search(para) and not POLITE_END_RE.search(para):
            issues.append(
                Issue(
                    "ERROR",
                    "ja_polite_style",
                    start_line,
                    f"JA paragraph may violate polite (です・ます) style: ...{para[-30:]}",
                )
            )

    for idx in range(body_start, len(lines)):
        line_no = idx + 1
        line = lines[idx]
        stripped = line.strip()

        if stripped.startswith("```"):
            flush_ja_para()
            in_code = not in_code
            continue
        if in_code:
            continue

        # Blank line flushes JA paragraph buffer
        if not stripped:
            flush_ja_para()
            continue

        # Rule: No Markdown tables
        if TABLE_ROW_RE.match(line):
            issues.append(Issue("ERROR", "no_markdown_table", line_no, "Markdown table row detected; banned for Medium/DEV.to."))

        # Rule: 1-level flat bullets only
        if NESTED_BULLET_RE.match(line):
            issues.append(Issue("ERROR", "flat_bullets_only", line_no, "Nested bullet detected; use 1-level flat bullets only."))

        # Rule: No References/Bibliography section
        if REF_HEADING_RE.match(stripped):
            issues.append(
                Issue("ERROR", "no_references_section", line_no, f"References/Bibliography heading banned: '{stripped}'.")
            )

        # Rule: No backticks wrapping inline markdown links
        if INLINE_CODE_LINK_RE.search(line):
            issues.append(
                Issue("ERROR", "no_backtick_links", line_no, "Inline citation link contains backticks around link/URL.")
            )

        # Rule: Ban em-dash pairs in JA
        if detected_lang == "ja" and "——" in line:
            issues.append(Issue("ERROR", "no_ja_em_dash_pair", line_no, "Em-dash pair '——' is banned in JA articles."))

        # Rule: Banned exaggerated/absolute words
        if detected_lang == "ja":
            for word in BANNED_JA:
                if word in line:
                    issues.append(
                        Issue("ERROR", "banned_exaggeration", line_no, f"Banned exaggerated/absolute term found: '{word}'.")
                    )
        else:
            for pattern, label in BANNED_EN_PATTERNS:
                if re.search(pattern, line, re.IGNORECASE):
                    issues.append(
                        Issue("ERROR", "banned_exaggeration", line_no, f"Banned exaggerated/absolute term found: '{label}'.")
                    )

        # Rule: Images -> valid relative path + caption directly below + ascending figure number
        img_match = IMAGE_RE.search(line)
        if img_match:
            flush_ja_para()
            src = img_match.group("src")
            if not re.match(r"^https?://", src):
                resolved = (path.parent / src).resolve()
                if not resolved.exists():
                    issues.append(
                        Issue("ERROR", "missing_image", line_no, f"Relative image path does not exist: '{src}' ({resolved}).")
                    )
            # Caption directly below (skip at most 0 blank lines per strict rule; check next non-empty line, warn if blank)
            caption_line = ""
            if idx + 1 < len(lines) and lines[idx + 1].strip():
                caption_line = lines[idx + 1].strip()
            elif idx + 2 < len(lines) and not lines[idx + 1].strip() and lines[idx + 2].strip():
                caption_line = lines[idx + 2].strip()
                issues.append(
                    Issue("WARN", "caption_spacing", line_no, "Blank line between image and caption; place caption directly below image.")
                )

            if not caption_line or not CAPTION_LINE_RE.match(caption_line):
                issues.append(
                    Issue("ERROR", "missing_caption", line_no, "Image must have an italic caption line directly below it (_Figure N: ..._ / _図N：..._).")
                )
            else:
                num_re = FIG_NUM_JA_RE if detected_lang == "ja" else FIG_NUM_EN_RE
                num_m = num_re.search(caption_line)
                if not num_m:
                    issues.append(
                        Issue("ERROR", "missing_figure_number", line_no, f"Caption missing sequential figure number: '{caption_line}'.")
                    )
                else:
                    fig_numbers.append((line_no, int(num_m.group(1))))
            continue

        # Collect JA prose paragraphs for polite-style check
        if detected_lang == "ja":
            if stripped.startswith(("#", ">", "-", "*", "1.", "2.", "3.", "4.", "5.", "6.", "7.", "8.", "9.", "---", "_", ":::")):
                flush_ja_para()
            else:
                in_ja_para_buf.append((line_no, stripped))

    flush_ja_para()

    # Check ascending figure numbers [1, 2, 3, ...]
    if fig_numbers:
        expected = list(range(1, len(fig_numbers) + 1))
        actual = [n for _, n in fig_numbers]
        if actual != expected:
            issues.append(
                Issue(
                    "ERROR",
                    "figure_numbering_order",
                    fig_numbers[0][0],
                    f"Figure numbers must be strictly ascending {expected}, got {actual}.",
                )
            )

    return issues


def run_self_test() -> int:
    print("Running verify_articles.py self-test...")
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        img_dir = root / "images"
        img_dir.mkdir()
        (img_dir / "fig1.png").write_bytes(b"PNG")
        (img_dir / "fig2.png").write_bytes(b"PNG")

        good_en = root / "good_en.md"
        good_en.write_text(
            "---\n"
            'title: "Benchmarking Gemini Decisions API on Othello and Chess"\n'
            'subtitle: "Comparing single-forward-pass move selection against token generation across paired games"\n'
            "---\n\n"
            "## Abstract\n\n"
            "This study compares Gemini Decisions API models against standard token-generating Gemini models on Othello and Chess using paired color-swapped games.\n\n"
            "![Architecture](images/fig1.png)\n"
            "_Figure 1: Benchmark architecture separating deterministic game rules from API calls._\n\n"
            "- Flat bullet one citing [Gemini API Docs](https://ai.google.dev/gemini-api/docs/pricing).\n"
            "- Flat bullet two.\n\n"
            "![Results](images/fig2.png)\n"
            "_Figure 2: Normalized latency comparison across opening, midgame, and endgame._\n",
            encoding="utf-8",
        )
        en_issues = [i for i in check_article(good_en) if i.severity == "ERROR"]
        assert not en_issues, f"Expected good_en to pass, got: {en_issues}"

        good_ja = root / "good_ja.md"
        good_ja.write_text(
            "---\n"
            'title: "オセロとチェスで比較する Gemini Decisions API"\n'
            "---\n\n"
            "本記事では、出力トークンを使わない判定 API と従来の生成モデルを比較します。\n\n"
            "![アーキテクチャ](images/fig1.png)\n"
            "_図1：決定論的なゲームエンジンと API 呼び出しを分離した構成です。_\n\n"
            "- 1階層の箇条書き項目です。詳細は [公式ドキュメント](https://ai.google.dev/gemini-api/docs/pricing) を参照してください。\n",
            encoding="utf-8",
        )
        ja_issues = [i for i in check_article(good_ja) if i.severity == "ERROR"]
        assert not ja_issues, f"Expected good_ja to pass, got: {ja_issues}"

        bad_ja = root / "bad_ja.md"
        bad_ja.write_text(
            "これはだめな文章である。100% 完全に動作する —— 本当か。\n\n"
            "| A | B |\n"
            "|---|---|\n"
            "| 1 | 2 |\n\n"
            "- parent\n"
            "  - nested\n\n"
            "詳細は `[Ref](https://example.com)` を確認してください。\n\n"
            "![Missing](images/nope.png)\n"
            "_図2：番号が飛んでいます。_\n\n"
            "## References\n",
            encoding="utf-8",
        )
        bad_rules = {i.rule for i in check_article(bad_ja)}
        expected_rules = {
            "ja_polite_style",
            "banned_exaggeration",
            "no_ja_em_dash_pair",
            "no_markdown_table",
            "flat_bullets_only",
            "no_backtick_links",
            "missing_image",
            "figure_numbering_order",
            "no_references_section",
        }
        missing = expected_rules - bad_rules
        assert not missing, f"Self-test missed expected rules: {missing} (got {bad_rules})"

    print("SELF-TEST PASS: good_en (0 errors), good_ja (0 errors), bad_ja (all 9 rule families caught).")
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description="Verify Medium / DEV.to formatting & style rules for articles.")
    parser.add_argument("files", nargs="*", type=Path, help="Markdown article files to check.")
    parser.add_argument("--lang", choices=["en", "ja"], default=None, help="Force language instead of auto-detecting.")
    parser.add_argument("--self-test", action="store_true", help="Run built-in unit self-test.")
    args = parser.parse_args()

    if args.self_test:
        return run_self_test()

    if not args.files:
        parser.error("Provide at least one article path or --self-test.")

    total_errors = 0
    for fpath in args.files:
        if not fpath.exists():
            print(f"[ERROR] File not found: {fpath}", file=sys.stderr)
            total_errors += 1
            continue
        issues = check_article(fpath, lang=args.lang)
        errors = [i for i in issues if i.severity == "ERROR"]
        warns = [i for i in issues if i.severity == "WARN"]
        print(f"=== {fpath} ({len(errors)} error(s), {len(warns)} warning(s)) ===")
        for issue in issues:
            print(f"  [{issue.severity}] L{issue.line} ({issue.rule}): {issue.message}")
        total_errors += len(errors)

    return 1 if total_errors > 0 else 0


if __name__ == "__main__":
    raise SystemExit(main())
