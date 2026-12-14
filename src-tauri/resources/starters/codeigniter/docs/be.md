# Падрыхтоўка праекта CodeIgniter 4

1. Выберыце модуль PHP 8.2–8.5 з уключанымі пашырэннямі `intl` і `mbstring`.
2. У OSP Control адкрыйце ўкладку **__OVERVIEW__** праекта і націсніце **__INSTALL_BUTTON__**.
3. Composer усталюе `codeigniter4/appstarter` з дапамогай `__PHP_ENGINE__`. OSP Control створыць `.env` з `env` і запіша адрас праекта ў `app.baseURL`.
4. Адкрыйце сайт праекта. OSPanel абслугоўвае каталог `public/`. PHP патрэбны доступ на запіс у `writable/`.

Каб выконваць кансольныя каманды, актывуйце асяроддзе праекта камандай `osp project __DOMAIN__`, затым выканайце `php spark list`.

[Дапаможнік CodeIgniter 4](https://codeigniter4.github.io/userguide/)
