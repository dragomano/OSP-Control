# Preparación del proyecto CakePHP 5

1. Selecciona un módulo PHP 8.2 o posterior con las extensiones `mbstring`, `intl`, `pdo` y `simplexml` habilitadas.
2. Abre la pestaña **__OVERVIEW__** del proyecto en OSP Control y pulsa **__INSTALL_BUTTON__**.
3. Composer instala `cakephp/app:~5.4` con `__PHP_ENGINE__`, crea `config/app_local.php` y los directorios `tmp/` y `logs/` con permiso de escritura.
4. Abre el sitio del proyecto. OSPanel sirve `webroot/` y Apache usa `webroot/.htaccess` (`mod_rewrite`) para el enrutamiento.

Si seleccionas una base de datos al crear el proyecto, OSP Control la prepara y escribe la conexión en `config/app_local.php`; para SQLite usa `tmp/<name>.sqlite`. Si eliges «Más tarde», `config/app_local.php` conserva sus valores predeterminados. Habilita la extensión PDO correspondiente, como `pdo_mysql`, `pdo_pgsql` o `pdo_sqlite`.

Para ejecutar comandos de consola, activa el entorno del proyecto con `osp project __DOMAIN__` y luego ejecuta `php bin/cake.php routes`.

[Documentación de CakePHP 5](https://book.cakephp.org/5.x/)
