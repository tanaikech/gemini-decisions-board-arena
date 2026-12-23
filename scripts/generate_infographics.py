#!/usr/bin/env python3
"""Config-driven infographic generator using the Gemini generateContent API.

Reads a JSON config describing one or more infographics, calls:
  https://generativelanguage.googleapis.com/v1beta/models/<model_id>:generateContent
using GEMINI_API_KEY from the environment (via the `x-goog-api-key` header),
saves decoded images under article/images/, and verifies each output with Pillow.

Security notes:
- Never prints, logs, or writes GEMINI_API_KEY.
- Validates every output image with Pillow Image.verify().
"""

from __future__ import annotations

import argparse
import base64
import io
import json
import os
import sys
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any

from PIL import Image

API_BASE_URL = "https://generativelanguage.googleapis.com/v1beta/models"
DEFAULT_ENV_PROBE_PATH = Path("docs/research/env_probe.json")
DEFAULT_OUTPUT_DIR = Path("article/images")


def discover_model_from_probe(probe_path: Path) -> str | None:
    """Best-effort lookup of a verified image/Nano Banana model ID in env_probe.json."""
    if not probe_path.is_file():
        return None
    try:
        data = json.loads(probe_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return None

    # Check list key used by docs/research/env_probe.json
    nano_list = data.get("nano_banana_models")
    if isinstance(nano_list, list) and nano_list:
        cleaned = [m.strip() for m in nano_list if isinstance(m, str) and m.strip()]
        if "gemini-nano-banana-3" in cleaned:
            return "gemini-nano-banana-3"
        non_preview = [m for m in cleaned if "preview" not in m.lower()]
        if non_preview:
            return non_preview[-1]
        if cleaned:
            return cleaned[0]

    # Check common string keys that env_probe.json might use
    candidate_keys = [
        "nano_banana_model_id",
        "image_model_id",
        "nano_banana_model",
        "selected_image_model",
    ]
    for key in candidate_keys:
        val = data.get(key)
        if isinstance(val, str) and val.strip():
            return val.strip()

    # Check nested dict if present
    for section_key in ("models", "verified_models", "selected_models"):
        section = data.get(section_key)
        if isinstance(section, dict):
            for key in candidate_keys + ["image", "nano_banana", "infographic"]:
                val = section.get(key)
                if isinstance(val, str) and val.strip():
                    return val.strip()

    return None


def resolve_model_id(
    cli_model: str | None,
    item: dict[str, Any],
    config: dict[str, Any],
    probe_path: Path,
) -> str:
    """Resolve model ID with clear precedence: CLI > item > config > env_probe.json."""
    for candidate in (
        cli_model,
        item.get("model_id"),
        config.get("default_model_id"),
        discover_model_from_probe(probe_path),
    ):
        if isinstance(candidate, str) and candidate.strip():
            return candidate.strip()

    raise ValueError(
        "No model ID configured. Pass --model <model_id>, set 'default_model_id' in the config, "
        f"or ensure a verified Nano Banana model ID exists in {probe_path}."
    )


def build_request_body(item: dict[str, Any], config: dict[str, Any]) -> dict[str, Any]:
    """Build the Gemini generateContent JSON request payload."""
    prompt = item.get("prompt", "")
    if not isinstance(prompt, str) or not prompt.strip():
        raise ValueError(f"Item '{item.get('id', '<unknown>')}' is missing a non-empty 'prompt'.")

    style_prefix = config.get("style_prefix", "")
    full_prompt = f"{style_prefix.strip()}\n\n{prompt.strip()}" if style_prefix.strip() else prompt.strip()

    response_modalities = item.get(
        "response_modalities",
        config.get("response_modalities", ["IMAGE"]),
    )

    generation_config: dict[str, Any] = {
        "responseModalities": response_modalities,
    }

    image_config: dict[str, Any] = {}
    aspect_ratio = item.get("aspect_ratio", config.get("aspect_ratio"))
    image_size = item.get("image_size", config.get("image_size"))
    if aspect_ratio:
        image_config["aspectRatio"] = aspect_ratio
    if image_size:
        image_config["imageSize"] = image_size
    if image_config:
        generation_config["imageConfig"] = image_config

    return {
        "contents": [
            {
                "parts": [
                    {"text": full_prompt},
                ]
            }
        ],
        "generationConfig": generation_config,
    }


def extract_image_bytes(response_data: dict[str, Any]) -> tuple[bytes, str]:
    """Extract the first inlineData image payload from a generateContent response."""
    candidates = response_data.get("candidates")
    if not isinstance(candidates, list) or not candidates:
        raise RuntimeError(
            f"API response contained no candidates. Keys: {sorted(response_data.keys())}"
        )

    for candidate in candidates:
        content = candidate.get("content", {})
        parts = content.get("parts", [])
        if not isinstance(parts, list):
            continue
        for part in parts:
            inline_data = part.get("inlineData") or part.get("inline_data")
            if isinstance(inline_data, dict) and inline_data.get("data"):
                mime_type = inline_data.get("mimeType") or inline_data.get("mime_type") or "image/png"
                raw_b64 = inline_data["data"]
                return base64.b64decode(raw_b64), mime_type

    # Helpful diagnostic without dumping large payloads
    finish_reasons = [c.get("finishReason") for c in candidates if isinstance(c, dict)]
    text_snippets = []
    for candidate in candidates:
        for part in candidate.get("content", {}).get("parts", []):
            if isinstance(part, dict) and "text" in part:
                text_snippets.append(str(part["text"])[:200])
    raise RuntimeError(
        f"No inline image data found in response. finishReasons={finish_reasons}, "
        f"text_preview={text_snippets!r}"
    )


def save_image_bytes(img_bytes: bytes, out_path: Path) -> str:
    """Save image bytes, transcoding via Pillow if extension and payload format differ."""
    out_path.parent.mkdir(parents=True, exist_ok=True)
    ext_to_format = {
        ".png": "PNG",
        ".jpg": "JPEG",
        ".jpeg": "JPEG",
        ".webp": "WEBP",
    }
    target_format = ext_to_format.get(out_path.suffix.lower())
    with Image.open(io.BytesIO(img_bytes)) as img:
        source_format = (img.format or "").upper()
        if target_format and source_format != target_format:
            converted = img.convert("RGB") if target_format == "JPEG" and img.mode != "RGB" else img
            converted.save(out_path, format=target_format)
            return target_format
    out_path.write_bytes(img_bytes)
    return source_format or "UNKNOWN"


def verify_image(image_path: Path) -> dict[str, Any]:
    """Verify image integrity with Pillow Image.verify() and return metadata."""
    with Image.open(image_path) as img:
        img.verify()

    with Image.open(image_path) as img:
        width, height = img.size
        img_format = img.format
        mode = img.mode

    return {
        "path": str(image_path),
        "format": img_format,
        "mode": mode,
        "width": width,
        "height": height,
        "bytes": image_path.stat().st_size,
    }


def call_generate_content(
    model_id: str,
    payload: dict[str, Any],
    api_key: str,
    timeout_seconds: int = 180,
) -> dict[str, Any]:
    """Call Gemini generateContent endpoint using x-goog-api-key header."""
    normalized_model = model_id.removeprefix("models/")
    url = f"{API_BASE_URL}/{normalized_model}:generateContent"
    body = json.dumps(payload).encode("utf-8")

    req = urllib.request.Request(
        url=url,
        data=body,
        method="POST",
        headers={
            "Content-Type": "application/json",
            "x-goog-api-key": api_key,
        },
    )

    try:
        with urllib.request.urlopen(req, timeout=timeout_seconds) as resp:
            raw_resp = resp.read().decode("utf-8")
            return json.loads(raw_resp)
    except urllib.error.HTTPError as exc:
        err_body = exc.read().decode("utf-8", errors="replace")
        # Redact API key defensively if it ever appeared in an error echo
        if api_key and api_key in err_body:
            err_body = err_body.replace(api_key, "[REDACTED]")
        raise RuntimeError(
            f"HTTP {exc.code} calling model '{normalized_model}': {err_body[:600]}"
        ) from exc
    except urllib.error.URLError as exc:
        raise RuntimeError(f"Network error calling model '{normalized_model}': {exc.reason}") from exc


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Generate infographics via Gemini generateContent API from a JSON config."
    )
    parser.add_argument(
        "--config",
        type=Path,
        required=True,
        help="Path to infographic JSON configuration file.",
    )
    parser.add_argument(
        "--model",
        type=str,
        default=None,
        help="Override Gemini/Nano Banana model ID.",
    )
    parser.add_argument(
        "--env-probe",
        type=Path,
        default=DEFAULT_ENV_PROBE_PATH,
        help=f"Path to env_probe.json (default: {DEFAULT_ENV_PROBE_PATH}).",
    )
    parser.add_argument(
        "--output-dir",
        type=Path,
        default=None,
        help=f"Override output directory (default from config or {DEFAULT_OUTPUT_DIR}).",
    )
    parser.add_argument(
        "--only",
        action="append",
        default=None,
        help="Generate only the specified item id(s). May be passed multiple times.",
    )
    parser.add_argument(
        "--timeout",
        type=int,
        default=180,
        help="Request timeout in seconds (default: 180).",
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Validate config and print resolved targets without calling the API.",
    )
    args = parser.parse_args(argv)

    if not args.config.is_file():
        print(f"ERROR: Config file not found: {args.config}", file=sys.stderr)
        return 1

    config = json.loads(args.config.read_text(encoding="utf-8"))
    items = config.get("items", [])
    if not isinstance(items, list) or not items:
        print("ERROR: Config must contain a non-empty 'items' list.", file=sys.stderr)
        return 1

    only_set = set(args.only) if args.only else None
    selected = [item for item in items if only_set is None or item.get("id") in only_set]
    if not selected:
        print(f"ERROR: No config items matched --only={sorted(only_set or set())}", file=sys.stderr)
        return 1

    output_dir = Path(args.output_dir or config.get("output_dir") or DEFAULT_OUTPUT_DIR)

    if not args.dry_run:
        api_key = os.environ.get("GEMINI_API_KEY", "").strip()
        if not api_key:
            print("ERROR: GEMINI_API_KEY environment variable is not set.", file=sys.stderr)
            return 1
    else:
        api_key = ""

    results: list[dict[str, Any]] = []
    for item in selected:
        item_id = item.get("id", "<unknown>")
        filename = item.get("filename")
        if not isinstance(filename, str) or not filename.strip():
            print(f"ERROR: Item '{item_id}' is missing 'filename'.", file=sys.stderr)
            return 1

        model_id = resolve_model_id(args.model, item, config, args.env_probe)
        payload = build_request_body(item, config)
        out_path = output_dir / filename

        if args.dry_run:
            print(
                json.dumps(
                    {
                        "id": item_id,
                        "model_id": model_id,
                        "output_path": str(out_path),
                        "response_modalities": payload["generationConfig"]["responseModalities"],
                        "image_config": payload["generationConfig"].get("imageConfig", {}),
                        "prompt_chars": len(payload["contents"][0]["parts"][0]["text"]),
                    },
                    indent=2,
                )
            )
            continue

        print(f"[generate] id={item_id} model={model_id} -> {out_path}")
        response_data = call_generate_content(
            model_id=model_id,
            payload=payload,
            api_key=api_key,
            timeout_seconds=args.timeout,
        )
        img_bytes, mime_type = extract_image_bytes(response_data)

        saved_format = save_image_bytes(img_bytes, out_path)

        meta = verify_image(out_path)
        meta["id"] = item_id
        meta["model_id"] = model_id
        meta["mime_type"] = mime_type
        meta["saved_format"] = saved_format
        if isinstance(response_data.get("usageMetadata"), dict):
            meta["usage_metadata"] = response_data["usageMetadata"]
        results.append(meta)
        print(
            f"[verified] id={item_id} format={meta['format']} size={meta['width']}x{meta['height']} "
            f"bytes={meta['bytes']} path={meta['path']}"
        )

    if not args.dry_run:
        print(json.dumps({"generated": results}, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
