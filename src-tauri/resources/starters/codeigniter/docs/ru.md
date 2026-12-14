# Подготовка проекта CodeIgniter 4

1. Выберите модуль PHP 8.2–8.5 с включёнными расширениями `intl` и `mbstring`.
2. В OSP Control откройте вкладку **__OVERVIEW__** проекта и нажмите **__INSTALL_BUTTON__**.
3. Composer установит `codeigniter4/appstarter` с помощью `__PHP_ENGINE__`. OSP Control создаст `.env` из `env` и запишет адрес проекта в `app.baseURL`.
4. Откройте сайт проекта. OSPanel обслуживает каталог `public/`. PHP нужен доступ на запись в `writable/`.

Чтобы выполнить консольные команды, активируйте окружение проекта командой `osp project __DOMAIN__`, затем выполните `php spark list`.

[Руководство CodeIgniter 4](https://codeigniter4.github.io/userguide/)
