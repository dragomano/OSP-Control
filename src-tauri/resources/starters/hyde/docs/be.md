# Падрыхтоўка праекта HydePHP

1. Выберыце модуль PHP 8.2 або навейшую версію.
2. У OSP Control адкрыйце ўкладку **__OVERVIEW__** праекта і націсніце **__INSTALL_BUTTON__**.
3. Composer усталюе `hyde/hyde` з дапамогай `__PHP_ENGINE__` у каталог `application/`. OSP Control запіша адрас праекта ў `application/.env`, задасць `output_directory` = `public` у `application/config/hyde.php` і збярэ сайт у `application/public/`.
4. Адкрыйце сайт праекта. OSPanel абслугоўвае каталог `application/public/`.

Hyde выдаляе файлы каталога зборкі пры кожнай зборцы, таму захоўвайце зыходнікі ў `application/_pages`, `application/_posts`, `application/_media` і `application/_docs`.

Каб змяніць змест, актывуйце асяроддзе праекта камандай `osp project __DOMAIN__`, перайдзіце ў каталог `application/` і выканайце `php hyde build`, каб перасабраць сайт. Каманда `php hyde serve` у гэтым каталозе запускае папярэдні прагляд на `http://localhost:8080` без дамена праекта.

- `application/_pages/index.blade.php` — галоўная старонка. Стварайце старонкі камандай `php hyde make:page`, а запісы камандай `php hyde make:post` у каталозе `application/`.
- У `application/config/hyde.php` зададзены назва сайта, адрас і каталог зборкі.

[Дакументацыя HydePHP](https://hydephp.com/docs/2.x/)
