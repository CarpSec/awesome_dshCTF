<p align="center">
  <img src="icon.svg" width="96" height="96" alt="awesome_dshCTF icon">
</p>

<h1 align="center">awesome_dshCTF</h1>

<p align="center">
  <strong>A complete CTF workspace inside DeepSeek Harness — from platform import to solved write-ups.</strong>
</p>

<p align="center">
  <a href="https://github.com/deepseek-ai/deepseek-harness"><img alt="DeepSeek Harness plugin" src="https://img.shields.io/badge/DeepSeek%20Harness-plugin-4f8ff7"></a>
  <img alt="version 1.0.0" src="https://img.shields.io/badge/version-1.0.0-2ea44f">
  <a href="LICENSE"><img alt="MIT license" src="https://img.shields.io/badge/license-MIT-2ea44f"></a>
  <a href="https://github.com/CarpSec/awesome_dshCTF/stargazers"><img alt="GitHub stars" src="https://img.shields.io/github/stars/CarpSec/awesome_dshCTF"></a>
</p>

<p align="center">
  <a href="README.md">English</a> · <a href="README.zh-CN.md">简体中文</a>
  <br>
  <a href="#features">Features</a> · <a href="#install">Install</a> · <a href="#usage">Usage</a> · <a href="#how-it-works">How it works</a> · <a href="#limitations">Limitations</a>
</p>

<p align="center">
  <img src="docs/preview.png" width="464" alt="The awesome_dshCTF file sidebar: a WP index grouped by category above a collapsible directory tree">
</p>

## Features

- **Three workspaces, one sidebar.** `理论题`, `CTF`, and `最终题解wp` each get a workspace under a single CTF root, and the normal sidebar switches to a navigator for those three.
- **Automatic challenge import.** Use **接入平台** in the CTF section: an agent0 session logs in to the platform, reads every practical challenge, downloads attachments into `CTF/导入缓存/<importId>/`, and publishes them with `ctf_challenge_publish` (up to 20 per batch). Every challenge is created exactly like a manual one and gets a solver session immediately, with no concurrency limit.
- **Multi-agent theory flow.** One full-set session and two overlapping segment sessions answer every question; a unanimous answer is adopted automatically only when its minimum confidence is at least 0.9, and disagreements or low-confidence results go straight to the single judge session.
- **Flag workflow you control.** Solver-reported flags stay candidates until you confirm them. Turn on **自动提交（agent0 代为提交）** and agent0 submits on your behalf; candidate and submission state stays attached to each challenge.
- **Re-check for new challenges.** After the first import, **检查新题** wakes the same platform session to fetch only the newly released challenges; already-imported platform IDs are skipped and pending auto-submit work is carried over.
- **File sidebar with WP index and directory tree.** The **▤ 目录** button in the DSH session header opens a file panel. The WP index is grouped by direction; the directory tree shows per-challenge status and wp badges. Both sections, every group and every node collapse, the expansion state is remembered per root, and clicking an entry reveals its folder in your system file manager.
- **Write-ups in three formats.** Upload a competition template in **最终题解wp** and generate `总WP.md`, `总WP.docx`, and `总WP.pdf`; the generator also writes `<方向>-<题目>-wp2.md` into each challenge folder.

## Install

**Requirements:** the DeepSeek Harness desktop app. For write-up export you also need Python 3 with `python-docx` (DOCX) and Chrome or Chromium (PDF).

1. Clone or download this repository, keeping the folder intact:

   ```bash
   git clone https://github.com/CarpSec/awesome_dshCTF.git
   ```

2. In DeepSeek Harness open **Plugins → Add plugin**, choose the folder, and enable the bundle.
3. Click **CTF 模式** in the sidebar footer. On first entry, pick the root directory that will hold `理论题/`, `CTF/`, and `最终题解wp/`.

To update later, `git pull` in the folder and reload the plugin.

## Usage

| Workspace | What it does |
| --- | --- |
| **理论题** | Platform theory questions: let agent0 discover the platform, then the host runs the three-way + full-set answering flow and routes final answers back to agent0 for submission. |
| **CTF** | Practical challenges: create them manually or use **接入平台**; each challenge gets its folder, attachments, solver session, status, and flag verification. |
| **最终题解wp** | Final write-ups: upload the competition template and generate the three total report files. |

### 理论题

Enter the platform URL and account/password, then let agent0 discover the platform. The host runs the three-way + full-set answering flow and routes final answers back to agent0 for submission.

Theory solvers read and submit answers in small batches. The three segment sessions overlap so every question gets three independent answers: the full-set answer plus two segment answers. A unanimous answer is adopted automatically only when its minimum confidence is at least 0.9; a disagreement or a low-confidence unanimity goes to the one judge session immediately, without waiting for all 100 questions. The judge has separate bounded search budgets for disagreements and audit reviews, records each decision immediately, and must ask the user before recording a decision with confidence below 0.8. The platform session records submission results in one batch.

### CTF

Create challenges from the composer dock or the sidebar button. Attachments, remote-environment gating, candidate flags, user verification, and solved highlighting are stored under the CTF root.

**Importing from a platform:** the CTF section has an **接入平台** action. Enter the platform URL, account and password; a `challenge-platform` agent0 session logs in adaptively, reads all practical challenges, downloads attachments into `CTF/导入缓存/<importId>/`, and publishes them through `ctf_challenge_publish` in batches of at most 20. The controller creates exactly the same directory as manual creation and starts a solver session for every challenge immediately, with no concurrency limit.

agent0 never submits flags and never starts remote instances. `needsRemote` may be `null` when the platform does not say, and the solver then does local analysis first.

Re-importing the same contest (new challenges released mid-contest) reuses the platform session and carries over any pending auto-submit queue; platform IDs already imported are skipped and only new challenges are added (same-contest repeated imports do not create suffixed duplicates). After the first import, the sidebar keeps a **检查新题** button: one click wakes the same platform agent0 session to re-check the platform, publish only newly released challenges and dispatch solver sessions. After `ctf_challenge_finish_import` the plugin writes `CTF/导入结果.json` (all imported platform challenges of the root) and removes the staging directory.

Flag verification and remote-environment handling remain the manual user flow.

### 最终题解wp

Upload a competition template and generate `总WP.md`, `总WP.docx`, and `总WP.pdf`.

## How it works

- `index.js` wires the plugin's routes, tools, and agent roles.
- `client.js` is the UI: sidebar, file panel, dialogs, and toasts.
- `lib/controller.js` is the host-side state machine and workflow controller; `lib/export.js` and `scripts/export_docx.py` build the write-ups.
- The plugin keeps its authoritative state in `<root>/.ctf/` and never reads state back from Markdown prose. Challenge files stay under `CTF/<方向>/<题目>/`; the report generator writes `最终题解wp/`.

```text
<root>/
├─ .ctf/                    state, settings, sessions (JSON)
├─ 理论题/
├─ CTF/<方向>/<题目>/        attachments, notes, wp.md
└─ 最终题解wp/              总WP.md · 总WP.docx · 总WP.pdf
```

`state.json` records the root path it belongs to. If a `.ctf` directory is moved or copied to a different root, that state is not reused: on the next initialization its state and secrets are moved to `.ctf/stale-<timestamp>/` and a fresh state is created for the new root.

## Limitations

- Platform discovery is performed by the agent0 session using its normal browser/shell/web tools; it is intentionally not a fixed platform adapter.
- Candidate flags are never treated as solved until the user confirms them. The plugin does not contact the challenge platform for that confirmation.
- Word/PDF export uses local converters; PDF is rendered from the merged Markdown rather than from the Word file.
- Word export needs Python with `python-docx`; PDF export needs Chrome or Chromium.
- Automatic workflow callbacks for an in-flight run are process-local. After a Host restart the state, files, and sessions remain, but an interrupted workflow does not automatically resume itself.

## Contributing

Issues and pull requests are welcome. For larger changes, please open an issue first so we can agree on the approach. If this plugin helps with your next contest, a ⭐ is appreciated.

## License

[MIT](LICENSE) © CarpSec
