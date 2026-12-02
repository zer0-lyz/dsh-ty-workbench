# Bundled toolbox skills

Source: `AppraisalToolbox` — the evaluation toolbox distribution whose MIT `LICENSE` is adjacent to this file. Copyright (c) 2026 Tianyuan Browser Workbench Contributors.

The bundled `skills/` directory mirrors the toolbox's `skills/` tree (asset-link-restore, appraisal-detail-print-format, appraisal-declaration-print-format, table-format, depreciation-capex-forecast, zj-land-publicity, map-shared, anjuke-property-case-fetcher) plus `extension/src/data/china-regions.js` (the nationwide administrative-region catalog). It is shipped so new users can run the script-based data tools without separately installing the several-hundred-MB toolbox.

Local modifications from the toolbox release tree:
- `asset-link-restore/scripts/restore_links.py` and `verify_formulas.py`: removed a customer-specific default input filename (`浙江省二轻集团有限责任公司-明细表.xlsx`) and made the input/output paths required `argv` arguments.
- `zj-land-publicity/scrape_zj_land.py`: default output path changed from a hardcoded absolute path to a portable `Path.home()`-relative location.

An existing complete external toolbox installation (e.g. `%LOCALAPPDATA%\AppraisalToolbox` or `~/Library/Application Support/AppraisalToolbox`) takes precedence over this bundled copy, so a user's local edits to toolbox scripts are never overwritten.
