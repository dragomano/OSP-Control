# Подготовка проекта Yii 3

1. При создании заготовки выберите модуль PHP 8.2–8.5.
2. В OSP Control откройте вкладку **__OVERVIEW__** проекта и нажмите **__INSTALL_BUTTON__**.
3. Composer устанавливает `yiisoft/app` с помощью `__PHP_ENGINE__`. OSP Control копирует `.env.example` в `.env` и сохраняет настройки проекта в `.osp`.
4. Перезапустите OSPanel и откройте сайт проекта. Публичный каталог сайта — `public/`.

Чтобы выполнять консольные команды Yii, активируйте окружение проекта командой `osp project __DOMAIN__`, затем выполните `php yii list`.

[Руководство Yii 3](https://yiisoft.github.io/docs/ru/guide/start/creating-project.html)
