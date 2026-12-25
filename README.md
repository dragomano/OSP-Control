# OSP Control

![Stack](https://skillicons.dev/icons?i=tauri,rust,react,ts,vite)

![Downloads](https://img.shields.io/github/downloads/dragomano/osp-control/total)

**English** · [Русский](README.ru.md)

OSP Control is an unofficial Windows desktop companion for OSPanel 6. It brings projects, modules, configurations, logs and backups together in one window.

> This project is not affiliated with OSPanel / Open Server Panel. OSPanel is a trademark of its respective owner.

## Getting started

1. Download the portable ZIP for your architecture from [Releases](https://github.com/dragomano/OSP-Control/releases).
2. Extract the entire folder to a writable location and run `osp-control.exe`. The translations, external starter packages and offline documentation are in `locales/`, `starters/` and `docs/` beside it.
3. Select your OSPanel installation in the application settings. Start OSPanel to load current project and module states.

The application requires Windows, OSPanel 6 and the [Microsoft Edge WebView2 Runtime](https://developer.microsoft.com/en-us/microsoft-edge/webview2/). No installer is provided.

## Features

- **Overview and modules:** monitor the environment, start, stop and restart modules, manage profiles, update supported modules and remove modules with backups.
- **PHP settings and extensions** open when you click the profile name next to a PHP version under **Modules**. Edit limits, diagnostics and extension switches for the selected profile, then review the shared draft in the **php.ini editor**. Choose **Open** to view the saved `settings.ini` or `templates/php.ini` in the default Windows app. Saving backs up the profile. Applying it restarts OSPanel after confirmation.
- **Projects:** search, filter and tag projects; create them from editable templates; manage domains, modules, environment variables, menus and scheduled tasks. Project diagnostics help identify configuration and connectivity problems.
- **Starters:** prepare PHP, Laravel, Symfony, CakePHP 5, Yii 3, CodeIgniter 4, HydePHP, WordPress, Joomla, SMF, Flarum, 1C-Bitrix, Node.js and VitePress projects. Supported starters offer guided installation and database configuration. VitePress sites have a live preview and build into `public/` from the project overview.
- **Mail** displays messages captured by Mailpit or smtp4dev. OSP Control labels PHP `mail()` messages automatically when they match a single entry in `mail.log`. For direct SMTP, include a header such as `X-OSP-Project: shop.test` with the project's domain.
- **Configuration and maintenance:** edit configuration files, OSPanel menus and hosts, inspect logs, and create or restore configuration, database, project and menu backups.
- **Personalization:** choose a language, theme, accent, font and scale; use quick search and the system tray.

Some changes require an OSPanel restart. Database profile backups cover local files; data stored outside the profile needs a separate backup.

## Settings, translations and updates

Preferences and project tags are stored in `settings.toml` next to the executable. The directory must be writable. If the file is invalid, the app reports the problem instead of overwriting it; correct it or restore `settings.toml.bak`.

English, Russian, Ukrainian, Belarusian, Spanish and Arabic are included. Arabic uses a right-to-left layout. To add or edit a language, use `locales/en.json` as a template. At the top of the file, set `_meta.code` to the filename code, `_meta.name` to the language's native name and `_meta.dir` to `ltr` or `rtl`. Changes are loaded when the window regains focus or when translations are reloaded in settings. Missing translations fall back to English.

To remove an external interface language or project starter, delete its JSON file in `locales/` or its package folder in `starters/` in File Explorer. After restarting, the app lists the resources still installed. English and the Empty project, Static site, PHP application and Node.js application templates are built into the executable and are always available. To recover a removed file or package, copy it back from the portable archive.

The help button, quick search and daily tips open the offline OSPanel guide in a separate window. The app selects an archive for the detected OSPanel version when applicable and opens `latest` when the version is unknown. The toolbar lets you search and switch the language or version. If the local guide is unavailable, the app opens the official wiki in your default browser. Module and add-on documentation shortcuts use the links in the `[docs]` section of their respective `module.ini` and `addon.ini` files.

Use the update button in the sidebar to check for an application release. Installation requires confirmation and replaces the executable, `locales/` and the bundled `docs/`. It installs or replaces each starter package shipped in the release and keeps packages with other IDs. Settings are preserved. The updater verifies the release and saves the previous resource folders in `.osp-control-backups/`, including custom translations and edits to starter packages. GitHub's checksum is not an independent publisher signature. If an older updater rejects the new archive because it expects flat language metadata or cannot install ZIPs containing `docs/`, download and extract the new ZIP manually.

The installed version runs the updater. Automatic starter updates begin once a version that supports them is installed. To update the starter packages during the first upgrade from an older version, back up `starters/` and copy the package folders from the new portable ZIP, replacing any folders with the same IDs.

If an update is interrupted, close the application and keep `.osp-control-update/` until recovery is complete. The current backup path is recorded in `.osp-control-update/backup-path.txt`. From the same completed backup (marked `complete`), copy the executable under its original name and fully replace the installed resource folders with the saved copies. If the backup contains `no-locales`, `no-docs` or `no-starters`, remove the corresponding installed folder. If the backup contains neither a saved folder nor its marker, skip that folder during recovery.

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
pnpm docs:build      # check for wiki updates and build the docs
pnpm docs:preview    # preview the built docs in a browser
pnpm tauri:build     # portable distribution
```

The demo's address is printed by Vite; open `/demo.html` for theme comparison or `/demo-app.html` for the full application. The portable build is written to `dist-portable/OSP_Control_<version>_<arch>/`; it does not produce an MSI or NSIS installer. See [AGENTS.md](AGENTS.md) for project conventions and required checks.

Each `pnpm tauri:build` checks the current official OSPanel wiki revision with Git. It downloads the wiki only when the revision changes or the required source files are missing from `documentation/.sources/wiki/`. The build log shows the revision and its commit date.

Rspress builds the bilingual site with all documentation versions in `documentation/dist/`. Use `pnpm docs:preview` or `pnpm tauri:dev` to view it after `pnpm docs:build`. The portable build groups pages, scripts and search indexes into Brotli-compressed blocks in `docs/_packed/`. The application reads these blocks on demand, without extracting the site to disk. Keep the entire `docs/` folder beside the executable. The Rspress setup lives in `documentation/`, with the wiki cache and generated content kept out of version control.

## Code signing

Free code signing provided by [SignPath.io](https://signpath.io), certificate by [SignPath Foundation](https://signpath.org). The application is pending and current releases are unsigned; see the [code signing policy](CODE_SIGNING_POLICY.md).

## Resources

- [OSPanel documentation](https://github.com/OSPanel/OpenServerPanel/wiki)
- [Tauri](https://v2.tauri.app/) · [React](https://react.dev/) · [Vite](https://vite.dev/) · [Biome](https://biomejs.dev/)

## License

[MIT](LICENSE)
