# CakePHP 5 project setup

1. Select a PHP 8.2 or newer module with `mbstring`, `intl`, `pdo` and `simplexml` enabled.
2. Open the project's **__OVERVIEW__** in OSP Control and click **__INSTALL_BUTTON__**.
3. Composer installs `cakephp/app:~5.4` with `__PHP_ENGINE__`, creates `config/app_local.php` and the writable `tmp/` and `logs/` directories.
4. Open the project site. OSPanel serves `webroot/`, and Apache uses `webroot/.htaccess` (`mod_rewrite`) for routing.

If you select a database when creating the project, OSP Control prepares it and writes the connection to `config/app_local.php`; for SQLite it uses `tmp/<name>.sqlite`. If you choose "later", `config/app_local.php` keeps its defaults. Enable the matching PDO extension such as `pdo_mysql`, `pdo_pgsql` or `pdo_sqlite`.

To run console commands, activate the project environment with `osp project __DOMAIN__`, then run `php bin/cake.php routes`.

[CakePHP 5 documentation](https://book.cakephp.org/5.x/)
