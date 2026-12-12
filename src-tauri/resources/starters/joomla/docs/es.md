# Instalación de Joomla 6

Usa PHP 8.3 o posterior. Consulta los [requisitos de Joomla](https://manual.joomla.org/docs/get-started/technical-requirements/) para comprobar las extensiones de PHP y las versiones de MySQL, MariaDB o PostgreSQL compatibles.

1. Si elegiste una base de datos al crear el proyecto, indica el nombre del sitio y los datos del administrador en **__OVERVIEW__**. Inicia el módulo de base de datos elegido y usa una cuenta con permiso para crear la base.
2. Pulsa **__INSTALL_BUTTON__**. OSP Control verifica el SHA-256 del ZIP oficial, lo extrae en `public/` e instala Joomla con la conexión guardada. La copia de seguridad de la plantilla se guarda en `backups/starters`.
3. Si elegiste **__CONFIGURE_LATER__**, prepara una base de datos vacía y abre el sitio para completar el asistente de Joomla. Elige **MySQLi** para MySQL o MariaDB, o **PostgreSQL (PDO)** para PostgreSQL. Introduce el servidor, el puerto si no es el predeterminado, el nombre de la base, el usuario y la contraseña. Conserva el prefijo de tablas generado.
4. Accede a `/administrator/` para iniciar sesión. La instalación automática añade el idioma actual de OSP Control y lo establece como predeterminado para el sitio y la administración si el paquete oficial está disponible. Si el paquete no se puede instalar, Joomla usa el inglés. Joomla guarda la configuración en `public/configuration.php`, que la plantilla excluye de Git.

Para activar la reescritura de URL en Apache, cambia el nombre de `public/htaccess.txt` a `public/.htaccess` antes de activar la opción en Joomla.

[Guía oficial de instalación de Joomla](https://guide.joomla.org/user-guide/getting-started/getting-started-installing-joomla)
