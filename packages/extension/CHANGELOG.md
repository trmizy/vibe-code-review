# Changelog

## 0.1.6

- Error reports, only if you agree: the first time CodeMap fails in a session it asks whether to send a report to its author (you can read it first). Setting `codemap.errorReports`: `ask` (default), `always`, `never`. Nothing is sent while VS Code telemetry is off. A report holds versions, platform and the error with folders, file names, keys and emails removed; never code or file names.
- Errors in the "Recent changes" view are now caught instead of failing silently.

## 0.1.5

Easier to use with the mouse.

- Zoom buttons in the bottom-right corner of the map: zoom in, zoom out, fit everything, and up one level.
- Double-click a folder or file to zoom into it. Double-click a function, API or table to open its code.
- Clicks land on what you can see: boxes too small to aim at pass the click to their parent.
- **Back to …** at the top of the details panel returns to the box you were looking at before, after jumping to a caller, a callee, a search result or a parent. `Backspace` or `Alt+←` does the same.
- A clickable path above the details (`src / app / routes / …`) jumps up to any parent.
- Clear hover feedback on the map, larger buttons, and the search box and zoom buttons no longer cover the box you are looking at.

## 0.1.4

- Published on Open VSX (listing under review).

## 0.1.3

- English interface, following VS Code's display language or the `codemap.language` setting. Vietnamese is still available.
- Demo GIF and screenshots on the Marketplace page.

## 0.1.2

- Renamed the extension to `codemap-ai-context` (the name `codemap` was taken on the Marketplace).

## 0.1.0

- First release: code map of functions, API routes and DB tables, search in English or Vietnamese, impact of a change, route between two points, review of recent changes since `HEAD`, and extract for AI.
