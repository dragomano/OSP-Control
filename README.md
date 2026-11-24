# OSP Control

![Stack](https://skillicons.dev/icons?i=tauri,rust,react,ts,vite)

**English** · [Русский](README.ru.md)

OSP Control is an unofficial Windows desktop companion for OSPanel 6. It brings projects, modules, configurations, logs and backups together in one window.

> This project is not affiliated with OSPanel / Open Server Panel. OSPanel is a trademark of its respective owner.

## Getting started

1. Download the portable ZIP for your architecture from [Releases](https://github.com/dragomano/OSP-Control/releases).
2. Extract the entire folder to a writable location and run `osp-control.exe`. Keep `locales/` and `starters/` alongside it.
3. Select your OSPanel installation in the application settings. Start OSPanel to load current project and module states.

The application requires Windows, OSPanel 6 and the [Microsoft Edge WebView2 Runtime](https://developer.microsoft.com/en-us/microsoft-edge/webview2/). No installer is provided.

## Features

- **Overview and modules:** monitor the environment, start, stop and restart modules, manage profiles, update supported modules and remove modules with backups.
- **Projects:** search, filter and tag projects; create them from editable templates; manage domains, modules, environment variables, menus and scheduled tasks. Project diagnostics help identify configuration and connectivity problems.
- **Starters:** prepare PHP, Laravel, Symfony, WordPress, SMF, 1C-Bitrix and Node.js projects. Supported starters offer guided installation and database configuration.
- **Configuration and maintenance:** edit configuration files, OSPanel menus and hosts, inspect logs, and create or restore configuration, database, project and menu backups.
- **Personalization:** choose a language, theme, accent, font and scale; use quick search and the system tray.

Some changes require an OSPanel restart. Database profile backups cover local files; data stored outside the profile needs a separate backup.

## Settings, translations and updates

Preferences and project tags are stored in `settings.toml` next to the executable. The directory must be writable. If the file is invalid, the app reports the problem instead of overwriting it; correct it or restore `settings.toml.bak`.

English, Russian, Ukrainian, Belarusian and Spanish are included. You can edit the JSON files in `locales/` or add a language there using `en.json` as a template: set `lang.name` and `lang.code` to the language name and filename code. Changes are loaded when the window regains focus or when translations are reloaded in settings. Missing translations fall back to English.

Use the update button in the sidebar to check for an application release. Installation requires confirmation and replaces the executable and the entire `locales/` folder. Custom translations are retained in the update backup, not merged into the new folder. Settings and starter packages are preserved. The updater verifies the release and creates a backup in `.osp-control-backups/`; GitHub's checksum is not an independent publisher signature.

If a power loss interrupts an update, close the application and keep `.osp-control-update/` until recovery is complete. Restore the executable and translations from the same completed backup (marked `complete`): copy its executable under the original name and replace `locales/` with the backup folder. If the backup contains `no-locales`, remove the current `locales/` instead. The current backup path is recorded in `.osp-control-update/backup-path.txt`. Starter folders are not part of this backup.

## Development

CI uses Node.js 24, pnpm 12 and stable Rust. On Windows, install the [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/) as well.

```bash
pnpm install
pnpm tauri:dev       # desktop development
pnpm demo            # browser demo with isolated data
pnpm build           # frontend typecheck and build
pnpm test            # frontend tests
pnpm coverage        # tests with coverage thresholds
pnpm lint            # Biome checks
pnpm tauri:build     # portable distribution
```

The demo's address is printed by Vite; open `/demo.html` for theme comparison or `/demo-app.html` for the full application. The portable build is written to `dist-portable/OSP_Control_<version>_<arch>/`; it does not produce an MSI or NSIS installer. See [AGENTS.md](AGENTS.md) for project conventions and required checks.

## Code signing

Free code signing provided by [SignPath.io](https://signpath.io), certificate by [SignPath Foundation](https://signpath.org). The application is pending and current releases are unsigned; see the [code signing policy](CODE_SIGNING_POLICY.md).

## Resources

- [OSPanel documentation](https://github.com/OSPanel/OpenServerPanel/wiki)
- [Tauri](https://v2.tauri.app/) · [React](https://react.dev/) · [Vite](https://vite.dev/) · [Biome](https://biomejs.dev/)

## License

[MIT](LICENSE)
