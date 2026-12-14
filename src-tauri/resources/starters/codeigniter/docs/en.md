# CodeIgniter 4 project setup

1. Select a PHP 8.2–8.5 module with `intl` and `mbstring` enabled.
2. Open the project's **__OVERVIEW__** in OSP Control and click **__INSTALL_BUTTON__**.
3. Composer installs `codeigniter4/appstarter` with `__PHP_ENGINE__`. OSP Control creates `.env` from `env` and sets `app.baseURL` to the project URL.
4. Open the project site. OSPanel serves `public/`, and PHP needs write access to `writable/`.

To run console commands, activate the project environment with `osp project __DOMAIN__`, then run `php spark list`.

[CodeIgniter 4 guide](https://codeigniter4.github.io/userguide/)
