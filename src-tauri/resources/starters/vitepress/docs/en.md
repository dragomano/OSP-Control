# VitePress site

1. Choose Node.js 22.12 or newer with npm in the project settings.
2. In OSP Control, open the project's **__OVERVIEW__** and click **__VITEPRESS_PREVIEW__**. The site opens in your browser and updates as you edit Markdown. Close the preview terminal or press Ctrl+C to stop it.
3. Click **__VITEPRESS_BUILD__** to generate the site in `public/`. This is the document root for `__DOMAIN__`. Restart OSPanel if it has not loaded the new domain yet.

The first preview or build installs npm dependencies and requires an internet connection.

- Edit `docs/index.md` for the English home page.
- If you selected a second language, its home page is in `docs/<lang>/index.md`.
- The site configuration and languages are in `.vitepress/config.ts`. Put static assets that should be copied into every build in `docs/public/`.

To run the same steps in a terminal, activate the project's Node.js environment and run these commands from the project root.

1. `npm install`
2. `npm run dev`
3. `npm run build`

Run `npm run build` in a separate terminal or after stopping the dev server. After a build, `npm run preview` serves the generated files locally.
