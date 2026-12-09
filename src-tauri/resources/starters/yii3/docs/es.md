# Preparación del proyecto Yii 3

1. Selecciona un módulo PHP 8.2–8.5 al crear el proyecto.
2. En OSP Control, abre la pestaña **__OVERVIEW__** del proyecto y pulsa **__INSTALL_BUTTON__**.
3. Composer instala `yiisoft/app` con `__PHP_ENGINE__`. OSP Control copia `.env.example` a `.env` y conserva la configuración del proyecto en `.osp`.
4. Reinicia OSPanel y abre el sitio del proyecto. El directorio público es `public/`.

Para ejecutar comandos de Yii, activa el entorno del proyecto con `osp project __DOMAIN__` y ejecuta `php yii list`.

[Guía de Yii 3](https://yiisoft.github.io/docs/es/guide/start/creating-project.html)
