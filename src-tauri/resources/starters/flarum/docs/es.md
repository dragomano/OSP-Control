# Plantilla del proyecto Flarum

Usa PHP 8.3, 8.4 u 8.5 con las extensiones de la [guía de instalación de Flarum](https://docs.flarum.org/install/). OSPanel sirve `public/`. PHP necesita acceso de escritura en la raíz del proyecto, `storage/` y `public/assets/`.

1. Si elegiste una base de datos, introduce el título del foro y los datos del administrador en OSP Control y pulsa **__INSTALL_BUTTON__** en **__OVERVIEW__**. OSP Control descarga el ZIP oficial, verifica su SHA-256 e instala Flarum con la base elegida. SQLite se guarda en `storage/<name>.sqlite`.
2. Reinicia OSPanel y pulsa **Abrir** para visitar el foro instalado. Flarum usa los ajustes efectivos de TLS y del puerto del proyecto.
3. Si elegiste **Configurar más tarde**, OSP Control extrae el ZIP y, tras reiniciar OSPanel, completas el asistente de Flarum en el navegador. Para una base de servidor, usa una base existente e indica el puerto personalizado como `host:port` si es necesario.

Flarum guarda la configuración de conexión y la URL del foro en `config.php` en la raíz del proyecto. Protege el acceso a este archivo y a la base SQLite cuando compartas el proyecto.
