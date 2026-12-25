# Подготовка проекта CakePHP 5

1. Выберите модуль PHP 8.2 или новее с включёнными расширениями `mbstring`, `intl`, `pdo` и `simplexml`.
2. В OSP Control откройте вкладку **__OVERVIEW__** проекта и нажмите **__INSTALL_BUTTON__**.
3. Composer установит `cakephp/app:~5.4` с помощью `__PHP_ENGINE__`, создаст `config/app_local.php` и доступные для записи каталоги `tmp/` и `logs/`.
4. Откройте сайт проекта. OSPanel обслуживает каталог `webroot/`, а Apache использует `webroot/.htaccess` (`mod_rewrite`) для маршрутизации.

Если при создании проекта выбрать базу данных, OSP Control подготовит её и запишет подключение в `config/app_local.php`; для SQLite используется `tmp/<name>.sqlite`. Если выбрать «Позже», `config/app_local.php` останется с настройками по умолчанию. Включите соответствующее расширение PDO, например `pdo_mysql`, `pdo_pgsql` или `pdo_sqlite`.

Чтобы выполнять консольные команды, активируйте окружение проекта командой `osp project __DOMAIN__`, затем запустите `php bin/cake.php routes`.

[Документация CakePHP 5](https://book.cakephp.org/5.x/)
