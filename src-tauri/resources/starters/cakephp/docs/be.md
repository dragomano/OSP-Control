# Падрыхтоўка праекта CakePHP 5

1. Выберыце модуль PHP 8.2 або навейшы з уключанымі пашырэннямі `mbstring`, `intl`, `pdo` і `simplexml`.
2. У OSP Control адкрыйце ўкладку **__OVERVIEW__** праекта і націсніце **__INSTALL_BUTTON__**.
3. Composer усталюе `cakephp/app:~5.4` з дапамогай `__PHP_ENGINE__`, створыць `config/app_local.php` і даступныя для запісу каталогі `tmp/` і `logs/`.
4. Адкрыйце сайт праекта. OSPanel абслугоўвае каталог `webroot/`, а Apache выкарыстоўвае `webroot/.htaccess` (`mod_rewrite`) для маршрутызацыі.

Калі пры стварэнні праекта выбраць базу даных, OSP Control падрыхтуе яе і запіша падключэнне ў `config/app_local.php`; для SQLite выкарыстоўваецца `tmp/<name>.sqlite`. Калі выбраць «Пазней», `config/app_local.php` застанецца з наладамі па змаўчанні. Уключыце адпаведнае пашырэнне PDO, напрыклад `pdo_mysql`, `pdo_pgsql` або `pdo_sqlite`.

Каб выконваць кансольныя каманды, актывуйце асяроддзе праекта камандай `osp project __DOMAIN__`, потым запусціце `php bin/cake.php routes`.

[Дакументацыя CakePHP 5](https://book.cakephp.org/5.x/)
