# Підготовка проєкту Yii 3

1. Під час створення заготовки виберіть модуль PHP 8.2–8.5.
2. В OSP Control відкрийте вкладку **__OVERVIEW__** проєкту й натисніть **__INSTALL_BUTTON__**.
3. Composer встановлює `yiisoft/app` за допомогою `__PHP_ENGINE__`. OSP Control копіює `.env.example` у `.env` і зберігає налаштування проєкту в `.osp`.
4. Перезапустіть OSPanel і відкрийте сайт проєкту. Публічний каталог сайту — `public/`.

Щоб виконувати консольні команди Yii, активуйте середовище проєкту командою `osp project __DOMAIN__`, а потім виконайте `php yii list`.

[Посібник Yii 3](https://yiisoft.github.io/docs/guide/start/creating-project.html)
