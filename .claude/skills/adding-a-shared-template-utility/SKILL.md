---
name: adding-a-shared-template-utility
description: Use when adding, editing, or vendoring a helper in fused_render/templates/shared/ — a module both built-in templates AND arbitrary user .py files need one copy of (env facts, a stdlib API client). Covers the stdlib-only constraint, why it must never import fused_render, the sibling-import-by-path rule, the two path-seeding sites that have to change together, and why export.py never ships it.
---

# Adding a Shared Template Utility

`tests/test_shared_template_modules.py` enforces the import rules for `fused_render/templates/shared/`: stdlib only, never `fused_render`, siblings loaded by file path, and both engines append the folder to a user module's `sys.path`. What it cannot check:

- A helper moves here only once a second, independent consumer (another template, or arbitrary user `.py` files) needs it; a helper one template uses lives beside that template.
- `export.py` never copies this folder, so nothing an exported page needs can live here.
- A fact about the running app reaches a shared module only through `appenv.py`, which reads the `FUSED_RENDER_*` env vars on each call.
