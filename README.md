# WME Country Stateless Helper NP

A [Waze Map Editor](https://www.waze.com/editor/) userscript that automatically detects when a Nepali city is assigned to a segment or venue and strips any auto-added state (e.g. Uttar Pradesh). Nepal has not any states configured in WME yet — this script prevents cross-border state/country ID conflicts from occurring.

## Features

- **Automatic State Stripping** — Detects incorrect state assignments on both primary addresses and alternate streets for segments and venues in Nepal, resetting them to the "no-state" default.
- **Real-time & New-Feature Interception** — Fixes addresses on newly created and modified features as soon as WME (or another script) applies a cross-border state, before saving.
- **Lazy Border-Pan Activation** — Activates automatically even if WME is opened on the Indian side of the border and panned into Nepal later in the session.
- **Save-time Cleanup** — Checks and corrects addresses after saves with SDK v2.366+ edit, permission, and save-mode guards.
- **Undo/Redo Safe** — Defers object checks past synchronous undo events and automatically cascades undo past the script's synthetic state fix so a single `Ctrl+Z` cleanly removes a mistakenly added venue or segment without re-triggering state stripping.
- **Future-proof** — Automatically detects if WME enables Nepal's provinces in the future without false positives from overlapping Indian state polygons.
- **Visual Feedback** — Uses [WazeToastr](https://greasyfork.org/scripts/560385) for toast notifications on key actions.

## Installation

### Prerequisites

- [Tampermonkey](https://www.tampermonkey.net/) browser extension (Chrome, Firefox, Edge, etc.)

### Install

1. Install [Tampermonkey](https://www.tampermonkey.net/) for your browser.
2. Click the install link: **[Install Script](https://raw.githubusercontent.com/kid4rm90s/WME-Country-Stateless-Helper-NP/main/WME-Country-Stateless-Helper-NP.user.js)**
3. Tampermonkey will open the installation page — click **Install**.
4. Open the [Waze Map Editor](https://www.waze.com/editor/) and the script will activate automatically.

### Auto-Update

The script uses `@downloadURL` and `@updateURL` pointing to this repository, so Tampermonkey will automatically update when new versions are released.

## Usage

1. Open the [Waze Map Editor](https://www.waze.com/editor/) and center the map on Nepal.
2. The script activates automatically and displays a toast: *"Active — monitoring Nepal (ID X). Stateless mode: stripping auto-added states."*
3. When you assign a Nepali city to a segment or venue, any state automatically applied by WME is immediately stripped and reset to the "no-state" default.
4. Toast notifications inform you when corrections are made or saved.

### Debug Mode

To enable debug console logging, set `debug: true` in the `CONFIG` object inside the script:

```javascript
const CONFIG = {
  debug: true,
};
```

## Why This Exists

India's state geometry polygons in WME overlap across the border into Nepal. As a result, WME can auto-apply neighboring Indian states (such as Uttar Pradesh, Bihar, Uttarakhand, West Bengal, or Sikkim) to segments and venues assigned to Nepali cities. Since Nepal does not have states configured in WME yet (it uses WME's stateless default), this creates cross-border state/country conflicts downstream. This script automatically strips those unintended state assignments.

## Version History

| Version | Date | Changes |
|---------|------|---------|
| 2.3.1 | 2026-12-01 | Fixed undo re-trigger loop (`objects-changed` firing before `wme-after-undo`) and added `Editing.undo()` cascade so a single `Ctrl+Z` removes mistakenly added venues/segments |
| 2.3.0 | 2026-12-01 | Cross-checked with WME SDK Beta (`v2.382`): fixed `address.country?.id`, replaced deprecated `States.getAllWithoutDefault()`, future-proofed `nepalHasOwnStates` against overlapping Indian state polygons, added alternate street cleanup, new-object interception, lazy border-pan activation, SDK v2.366+ edit/permission guards, and targeted undo/redo tracking |
| 2.2.0 | 2026-11-01 | Migrated to WME SDK Async mode (`mode: 'async'`) — all DataModel/Editing/State calls are awaited |
| 2.0.9 | 2026-07-21 | Integrated WazeToastr notifications; moved script update monitor into wme-ready |
| 2.0.8 | 2026-07-21 | Fixed no-state ID resolution |
| 2.0.7 | — | Initial SDK migration, undo/redo safety |

## Dependencies

- [WME SDK](https://www.waze.com/editor/sdk/) — Waze Map Editor SDK (injected by WME at runtime)
- [WazeToastr](https://greasyfork.org/scripts/560385) — Toast notification library (loaded via `@require`)

## Support

- **Issues:** [GitHub Issues](https://github.com/kid4rm90s/WME-Country-Stateless-Helper-NP/issues)

## License

[MIT](LICENSE)
