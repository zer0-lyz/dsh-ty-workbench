# Bundled print scripts

Source: `tianyuan-browser-workbench`, commit `d762e55499869da9f502cee678c52b6239183341`; see the adjacent MIT `LICENSE`.

Local modifications: removed a customer-specific default input filename from `restore_links.py`; added `--skip-fill` to the declaration formatter so callers can avoid its row insertion/deletion step. The bundled formatters are not identical to every pre-existing installation. An existing complete external script tree takes precedence over this fallback.
