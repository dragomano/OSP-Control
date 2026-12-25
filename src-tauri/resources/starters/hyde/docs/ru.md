# Подготовка проекта HydePHP

1. Выберите модуль PHP 8.2 или новее.
2. В OSP Control откройте вкладку **__OVERVIEW__** проекта и нажмите **__INSTALL_BUTTON__**.
3. Composer установит `hyde/hyde` с помощью `__PHP_ENGINE__` в папку `application/`. OSP Control запишет адрес проекта в `application/.env`, задаст `output_directory` = `public` в `application/config/hyde.php` и соберёт сайт в `application/public/`.
4. Откройте сайт проекта. OSPanel обслуживает каталог `application/public/`.

Hyde удаляет файлы каталога сборки при каждой сборке, поэтому храните исходники в `application/_pages`, `application/_posts`, `application/_media` и `application/_docs`.

Чтобы изменить содержимое, активируйте окружение проекта командой `osp project __DOMAIN__`, перейдите в каталог `application/` и выполните `php hyde build`, чтобы пересобрать сайт. Команда `php hyde serve` в этом каталоге запускает предпросмотр на `http://localhost:8080` без домена проекта.

- `application/_pages/index.blade.php` — главная страница. Создавайте страницы командой `php hyde make:page`, а записи командой `php hyde make:post` в каталоге `application/`.
- В `application/config/hyde.php` заданы имя сайта, адрес и каталог сборки.

[Документация HydePHP](https://hydephp.com/docs/2.x/)
