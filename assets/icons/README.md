# Official Brand & Icon Specifications (Reference Notes)

This document records verified primary-source references and design guidelines for icons/marks referenced in the Gemini Decisions API Othello & Chess benchmark infographics.

> **Policy:** Only primary-source URLs and verified notes are listed as official. Where primary guideline pages do not publish exact hex codes in plain text, this is noted explicitly instead of inventing values. Do not distort, recolor, or alter official marks; for editorial diagrams, keep third-party marks clean with adequate clear space and high contrast.

---

## 1. Python (Python Software Foundation)

- **Primary Sources:**
  - Logo guidelines & downloads: https://www.python.org/community/logos/
  - PSF Trademark Usage Policy: https://www.python.org/psf/trademarks/
  - Master vector wiki: https://wiki.python.org/psf/marketing/attachments/Python%20Logos/
- **Verified Design Notes:**
  - Official variants include the combined logo (two-snakes device + "Python" wordmark), the standalone two-snakes logo device, and "Python Powered" logos.
  - Official assets are distributed as SVG (generic / Inkscape-compatible) and master vector files.
  - The wordmark uses a proprietary typeface (*Flux Regular*), which is not distributed for external reuse.
  - Trademark guidelines prohibit altering or arbitrarily recoloring the logo without prior permission from the PSF Trademark Working Group (`psf-trademarks@python.org`).
  - Attribution notice recommended where appropriate: *"Python" and the Python Logo are trademarks of the Python Software Foundation.*
- **Color Note:** Primary PSF trademark pages publish the official vector files directly rather than a standalone hex swatch table. In editorial diagrams, reference the official blue/yellow two-snake asset rather than substituting custom colors. (Commonly cited community extractions from the SVG assets list `#306998` blue and `#FFD43B` yellow, secondary reference only.)

---

## 2. Google Gemini

- **Primary Sources:**
  - Google Brand Resource Center: https://about.google/brand-resource-center/
  - Google Design: https://design.google/
- **Verified Design Notes:**
  - The Gemini icon is the proprietary four-pointed **"Gemini spark"** with softly rounded, organic curves.
  - Brand identity rules require keeping the spark and wordmark intact without altering proportions, angles, or colors.
  - Full-color logo variants are intended for clean white or light backgrounds; dark interfaces should use designated light/monochrome reverse variants with proper clear space proportional to the spark icon.
  - Google's wordmark uses proprietary typefaces (*Google Sans* / *Product Sans*).
  - Third-party usage is governed by Google's brand permissions and nominative reference rules.
- **Color Note:** The primary Google Brand Resource Center does not publish public standalone hex tables for the Gemini spark gradient. Current Gemini identity aligns with Google's four-color palette (blue-dominant with red, yellow, and green accents); legacy/developer themes also use a blue-to-indigo/purple gradient.

---

## 3. FastAPI

- **Primary Sources:**
  - Official website & docs: https://fastapi.tiangolo.com/
  - Official GitHub repository: https://github.com/fastapi/fastapi
  - Official PNG logo asset (used in OpenAPI/ReDoc metadata): https://fastapi.tiangolo.com/img/logo-margin/logo-teal.png
- **Verified Design Notes:**
  - The FastAPI mark is a circular teal badge featuring a white stylized lightning bolt.
  - The official documentation hosts `logo-teal.png` directly for use in OpenAPI `x-logo` metadata and documentation contexts.
- **Color Note:** Primary docs host the official teal raster/SVG assets. Secondary vector repositories report the badge teal as `#05998B` (`rgb(5, 153, 139)`). Treat that hex as a secondary extraction unless confirmed directly from the repo SVG source.

---

## 4. GitHub

- **Primary Sources:**
  - GitHub Brand Guidelines: https://brand.github.com/
  - GitHub Logos & Media: https://github.com/logos
- **Verified Design Notes:**
  - GitHub's primary pictogram is the **Invertocat** (negative-space silhouette of the Octocat mascot).
  - Use the standalone Invertocat only where GitHub context is already established; use the **Invertocat + "GitHub" wordmark lockup** for external/editorial contexts.
  - Always write **GitHub** as one word with capital **G** and **H**.
  - Do **not** use the full illustrated mascot character (*Mona*) as a substitute for the official logo mark.
  - Allowed logo colors: **white, black**, or in limited cases **grey or green**, with WCAG-compliant contrast against the background. Arbitrary tinting is prohibited.
  - Maintain clear space around the mark (e.g., 25% scaling buffer for standalone Invertocat; 50% logo-height buffer for the wordmark lockup) and never distort proportions.
  - For UI icons, GitHub maintains the open-source **Octicons** library.
- **Color Note:** Exact hex values for the GitHub brand toolkit are published inside `brand.github.com` rather than reproduced here as unverified constants. In infographics, render the Invertocat in solid dark charcoal/black on light backgrounds or solid white on dark backgrounds.

---

## Editorial Infographic Rules

1. **No hex code leakage:** Never render `#RRGGBB` strings inside generated infographic prompts or visual labels. Describe colors in plain English (e.g., "clean deep slate", "muted teal", "soft white card background").
2. **Accurate labels only:** Only display verified model IDs, metrics, and component names.
3. **Readability & spacing:** Leave generous whitespace around all icons, legends, and text blocks so nothing overlaps.
4. **No secret leakage:** Never place API keys, tokens, or internal paths inside diagram text.
