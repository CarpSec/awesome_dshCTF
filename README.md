# awesome_dshCTF

A CTF-mode plugin (bundle) for [DeepSeek Harness](https://github.com/deepseek-ai/DeepSeek-Harness).

English | [简体中文](README.zh-CN.md)

This local bundle adds a CTF-mode workspace to the DSH desktop app.

## Use

1. Click **CTF 模式** next to the normal sidebar footer (or use it once to initialize a new CTF root).
2. On first entry, choose the directory that should hold `理论题`, `CTF`, and `最终题解wp`.
3. In CTF mode the normal sidebar is replaced by a navigator that only lists those three workspaces. Press Escape (outside an input or open dialog) or the bottom button to leave CTF mode.
   The bottom **更换 CTF 根目录** action exits the current root and returns to initialization. Files, workspaces, and sessions under the old root are retained.

The **▤ 目录** button in the DSH session header (top-right utilities, next to 自动电脑操作/更多操作) opens a collapsible file sidebar. The WP index is grouped by direction (总题解 first, then each category) and every group is collapsible; clicking a wp.md reveals it in the system file manager. Below it is a collapsible visual directory tree of the root with per-challenge status badges. Both panel sections (WP 索引 / 目录结构) are collapsible too. Section, WP group and tree expansion state is remembered per root. The panel can be collapsed with its 收起 button, the header button again, or Esc.

The navigator includes:

- **理论题**: enter a platform URL and account/password, then let agent0 discover the platform. The host runs the three-way + full-set answering flow and routes final answers back to agent0 for submission.
- **CTF**: create challenges from the composer dock or the sidebar button. Attachments, remote-environment gating, candidate flags, user verification, and solved highlighting are stored under the CTF root.
- **最终题解wp**: upload a competition template and generate `总WP.md`, `总WP.docx`, and `总WP.pdf`.

Theory solvers read and submit answers in small batches. The three segment sessions overlap so every question gets three independent answers: the full-set answer plus two segment answers. A unanimous answer is adopted automatically only when its minimum confidence is at least 0.9; a disagreement or a low-confidence unanimity goes to the one judge session immediately, without waiting for all 100 questions. The judge has separate bounded search budgets for disagreements and audit reviews, records each decision immediately, and must ask the user before recording a decision with confidence below 0.8. The platform session records submission results in one batch.

**CTF challenge import**: the CTF section has an "接入平台" action. The user enters the platform URL, account and password; a `challenge-platform` agent0 session logs in adaptively, reads all practical challenges, downloads attachments into `CTF/导入缓存/<importId>/`, and publishes them through `ctf_challenge_publish` in batches of at most 20. The controller creates exactly the same directory as manual creation and starts a solver session for every challenge immediately, with no concurrency limit. agent0 never submits flags and never starts remote instances; `needsRemote` may be `null` when the platform does not say, and the solver then does local analysis first. Re-importing the same contest (new challenges released mid-contest) reuses the platform session and carries over any pending auto-submit queue; platform IDs already imported are skipped and only new challenges are added (same-contest repeated imports do not create suffixed duplicates). After the first import, the sidebar keeps a 「检查新题」 button: one click wakes the same platform agent0 session to re-check the platform, publish only newly released challenges (already-imported platform IDs are skipped) and dispatch solver sessions. After `ctf_challenge_finish_import` the plugin writes `CTF/导入结果.json` (all imported platform challenges of the root) and removes the staging directory. Flag verification and remote-environment handling remain the manual user flow.

## Files

The plugin keeps its authoritative state in `<root>/.ctf/` and never reads state back from Markdown prose. Challenge files stay under `CTF/<方向>/<题目>/`; the report generator writes `<方向>-<题目>-wp2.md` into each challenge directory and puts the three total report files under `最终题解wp/`.

`state.json` records the root path it belongs to. If a `.ctf` directory is moved or copied to a different root, that state is not reused: on the next initialization its state and secrets are moved to `.ctf/stale-<timestamp>/` and a fresh state is created for the new root.

## Limitations

- Platform discovery is performed by the agent0 session using its normal browser/shell/web tools; it is intentionally not a fixed platform adapter.
- Candidate flags are never treated as solved until the user confirms them. The plugin does not contact the challenge platform for that confirmation.
- Word/PDF export uses local converters; PDF is rendered from the merged Markdown rather than from the Word file.
- Word export needs Python with `python-docx`; PDF export needs Chrome or Chromium. The current DSH runtime and this machine provide both.
- Automatic workflow callbacks for an in-flight run are process-local. After a Host restart the state, files, and sessions remain, but an interrupted workflow does not automatically resume itself.

## Install

Unzip this folder and use **Plugins → Add plugin** in DeepSeek Harness to install the local directory, then enable **CTF 模式** from the sidebar footer.

## License

[MIT](LICENSE) © CarpSec
