# Changelog

## 2.1.0-preview.1

- WP2 Python runtime compiled: `FINSIGHT_ROOT` path contract, unified dispatcher (`finsight-py.exe <script.py> | -m <module>`), Nuitka 4.4.4 Standalone; release ZIP ships **0 `.py` files**.
- Release whitelist v3: runtime-only (`runtime/python` 732 files added; all production Python source excluded); per-file SHA256 manifest; ZIP ~109 MB.
- Real source build of OpenCode WebUI (`webui-app.bin` 2,877 assets, 24.52 MB, `opencode-webui-source` v2.2.0 snapshot, bun 1.4.4).
- Installer adapts to compiled Python runtime (no `.venv`/pip required on user machine).
- Uninstaller: normal vs full uninstall, process stop, double confirmation, uninstall log, residual check; fixes residual empty `runtime/` tree after normal uninstall.
- Installer suite + `requirements.lock` (22 packages, dev/optional).
- Cross-machine test kit: `Test-FinSight.ps1` (MANIFEST SHA256 + environment + compiled runtime + routing smoke, optional research, JSON evidence) and `CROSS-MACHINE-TEST.md` (CM-01..CM-08, evidence template, verdict rules).
- Clean-up: removed 12 unreferenced Python scripts from the production driver tree; rebuilt Nuitka runtime and re-packaged release assets.
- Output layout: release artifacts (ZIP, `SHA256SUMS.txt`, release docs copy, verify report) now live directly under `release/`; package staging moved to `build/package/`; the root `dist/` directory is removed.

## 2.1.0-preview.0

- Initial release pipeline: Node bundle, whitelist ZIP, clean-room package verification, installer scripts.
