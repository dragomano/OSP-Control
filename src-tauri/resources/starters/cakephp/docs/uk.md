# Підготовка проєкту CakePHP 5

1. Виберіть модуль PHP 8.2 або новіший із увімкненими розширеннями `mbstring`, `intl`, `pdo` та `simplexml`.
2. У OSP Control відкрийте вкладку **__OVERVIEW__** проєкту й натисніть **__INSTALL_BUTTON__**.
3. Composer встановить `cakephp/app:~5.4` за допомогою `__PHP_ENGINE__`, створить `config/app_local.php` і доступні для запису каталоги `tmp/` та `logs/`.
4. Відкрийте сайт проєкту. OSPanel обслуговує каталог `webroot/`, а Apache використовує `webroot/.htaccess` (`mod_rewrite`) для маршрутизації.

Якщо під час створення проєкту вибрати базу даних, OSP Control підготує її та запише підключення в `config/app_local.php`; для SQLite використовується `tmp/<name>.sqlite`. Якщо вибрати «Пізніше», `config/app_local.php` залишиться з типовими налаштуваннями. Увімкніть відповідне розширення PDO, наприклад `pdo_mysql`, `pdo_pgsql` або `pdo_sqlite`.

Щоб виконувати консольні команди, активуйте середовище проєкту командою `osp project __DOMAIN__`, потім запустіть `php bin/cake.php routes`.

[Документація CakePHP 5](https://book.cakephp.org/5.x/)
