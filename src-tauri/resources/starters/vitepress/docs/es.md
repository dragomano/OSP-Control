# Sitio VitePress

1. Selecciona Node.js 22.12 o posterior con npm en la configuración del proyecto.
2. En OSP Control, abre la pestaña **__OVERVIEW__** del proyecto y haz clic en **__VITEPRESS_PREVIEW__**. El sitio se abre en el navegador y se actualiza cuando editas Markdown. Cierra el terminal de la vista previa o pulsa Ctrl+C para detenerla.
3. Haz clic en **__VITEPRESS_BUILD__** para generar el sitio en `public/`. Este directorio es la raíz web de `__DOMAIN__`. Reinicia OSPanel si todavía no ha cargado el dominio nuevo.

La primera vista previa o compilación instala las dependencias de npm y requiere conexión a internet.

- Edita `docs/index.md` para cambiar la página de inicio en inglés.
- Si seleccionaste un segundo idioma, su página de inicio está en `docs/<lang>/index.md`.
- La configuración y los idiomas del sitio se definen en `.vitepress/config.ts`. Guarda en `docs/public/` los archivos estáticos que deban copiarse en cada compilación.

Para hacer lo mismo desde un terminal, activa el entorno de Node.js del proyecto y ejecuta estos comandos desde la raíz del proyecto.

1. `npm install`
2. `npm run dev`
3. `npm run build`

Ejecuta `npm run build` en otro terminal o tras detener el servidor de desarrollo. Después de compilar, `npm run preview` sirve localmente los archivos generados.
