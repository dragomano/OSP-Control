# Підготовка проєкту CodeIgniter 4

1. Виберіть модуль PHP 8.2–8.5 з увімкненими розширеннями `intl` і `mbstring`.
2. У OSP Control відкрийте вкладку **__OVERVIEW__** проєкту й натисніть **__INSTALL_BUTTON__**.
3. Composer встановить `codeigniter4/appstarter` за допомогою `__PHP_ENGINE__`. OSP Control створить `.env` з `env` і запише адресу проєкту в `app.baseURL`.
4. Відкрийте сайт проєкту. OSPanel обслуговує каталог `public/`. PHP потрібен доступ на запис до `writable/`.

Щоб виконувати консольні команди, активуйте середовище проєкту командою `osp project __DOMAIN__`, а потім виконайте `php spark list`.

[Посібник CodeIgniter 4](https://codeigniter4.github.io/userguide/)
