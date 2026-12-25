# Preparación del proyecto HydePHP

1. Selecciona un módulo PHP 8.2 o posterior.
2. En OSP Control, abre la pestaña **__OVERVIEW__** del proyecto y pulsa **__INSTALL_BUTTON__**.
3. Composer instala `hyde/hyde` con `__PHP_ENGINE__` en `application/`. OSP Control escribe la URL del proyecto en `application/.env`, define `output_directory` como `public` en `application/config/hyde.php` y compila el sitio en `application/public/`.
4. Abre el sitio del proyecto. OSPanel sirve el directorio `application/public/`.

Hyde borra los archivos del directorio de salida en cada compilación, así que guarda tus archivos de origen en `application/_pages`, `application/_posts`, `application/_media` y `application/_docs`.

Para editar el contenido, activa el entorno del proyecto con `osp project __DOMAIN__`, cambia al directorio `application/` y ejecuta `php hyde build` para recompilar el sitio. Ejecuta `php hyde serve` en ese directorio para previsualizar el sitio en `http://localhost:8080` sin el dominio del proyecto.

- `application/_pages/index.blade.php` es la página de inicio. Crea páginas con `php hyde make:page` y entradas con `php hyde make:post` en `application/`.
- En `application/config/hyde.php` se definen el nombre del sitio, la URL y el directorio de salida.

[Documentación de HydePHP](https://hydephp.com/docs/2.x/)
