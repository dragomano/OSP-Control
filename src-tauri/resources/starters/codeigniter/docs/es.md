# Preparación del proyecto CodeIgniter 4

1. Selecciona un módulo PHP 8.2–8.5 con `intl` y `mbstring` habilitadas.
2. Abre la pestaña **__OVERVIEW__** del proyecto en OSP Control y pulsa **__INSTALL_BUTTON__**.
3. Composer instala `codeigniter4/appstarter` con `__PHP_ENGINE__`. OSP Control crea `.env` a partir de `env` y guarda la URL del proyecto en `app.baseURL`.
4. Abre el sitio del proyecto. OSPanel sirve el directorio `public/`. PHP necesita acceso de escritura a `writable/`.

Para ejecutar comandos de consola, activa el entorno del proyecto con `osp project __DOMAIN__` y ejecuta `php spark list`.

[Guía de CodeIgniter 4](https://codeigniter4.github.io/userguide/)
