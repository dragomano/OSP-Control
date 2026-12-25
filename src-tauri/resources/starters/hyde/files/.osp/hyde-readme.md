# HydePHP project setup

1. Select a PHP 8.2 or newer module.
2. Open the project's **__OVERVIEW__** in OSP Control and click **__INSTALL_BUTTON__**.
3. Composer installs `hyde/hyde` with `__PHP_ENGINE__` into `application/`. OSP Control writes the project URL to `application/.env`, sets `output_directory` to `public` in `application/config/hyde.php` and builds the site into `application/public/`.
4. Open the project site. OSPanel serves `application/public/`.

Hyde deletes the files in the output directory on each build, so keep your source files in `application/_pages`, `application/_posts`, `application/_media` and `application/_docs`.

To edit content, activate the project environment with `osp project __DOMAIN__`, switch to `application/` and run `php hyde build` to rebuild the site. Run `php hyde serve` in that directory to preview the site at `http://localhost:8080` without the project domain.

- `application/_pages/index.blade.php` is the home page. Create pages with `php hyde make:page` and posts with `php hyde make:post` in `application/`.
- `application/config/hyde.php` contains the site name, URL and output directory.

[HydePHP documentation](https://hydephp.com/docs/2.x/)
