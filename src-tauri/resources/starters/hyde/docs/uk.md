# Підготовка проєкту HydePHP

1. Виберіть модуль PHP 8.2 або новішу версію.
2. В OSP Control відкрийте вкладку **__OVERVIEW__** проєкту й натисніть **__INSTALL_BUTTON__**.
3. Composer встановить `hyde/hyde` за допомогою `__PHP_ENGINE__` у каталог `application/`. OSP Control запише адресу проєкту в `application/.env`, задасть `output_directory` = `public` у `application/config/hyde.php` і збере сайт у `application/public/`.
4. Відкрийте сайт проєкту. OSPanel обслуговує каталог `application/public/`.

Hyde видаляє файли каталогу збірки під час кожної збірки, тому зберігайте джерела в `application/_pages`, `application/_posts`, `application/_media` і `application/_docs`.

Щоб змінити вміст, активуйте середовище проєкту командою `osp project __DOMAIN__`, перейдіть до каталогу `application/` і виконайте `php hyde build`, щоб перезібрати сайт. Команда `php hyde serve` у цьому каталозі запускає попередній перегляд на `http://localhost:8080` без домену проєкту.

- `application/_pages/index.blade.php` — головна сторінка. Створюйте сторінки командою `php hyde make:page`, а записи командою `php hyde make:post` у каталозі `application/`.
- У `application/config/hyde.php` задано назву сайту, адресу та каталог збірки.

[Документація HydePHP](https://hydephp.com/docs/2.x/)
