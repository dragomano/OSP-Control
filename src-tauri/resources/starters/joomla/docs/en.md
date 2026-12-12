# Joomla 6 installation

Use PHP 8.3 or later. Check the [Joomla requirements](https://manual.joomla.org/docs/get-started/technical-requirements/) for PHP extensions and compatible versions of MySQL, MariaDB and PostgreSQL.

1. If you selected a database when creating the project, enter the site name and administrator details in **__OVERVIEW__**. Start the selected database module and use an account that can create the database.
2. Click **__INSTALL_BUTTON__**. OSP Control verifies the official ZIP against its SHA-256, extracts it into `public/`, and uses the saved database connection to install Joomla. The original scaffold is backed up under `backups/starters`.
3. If you chose **__CONFIGURE_LATER__**, prepare an empty database and open the site to complete the Joomla wizard. Use **MySQLi** for MySQL or MariaDB or **PostgreSQL (PDO)** for PostgreSQL. Enter the host, the port if it differs from the default, the database name, username and password. Keep the generated table prefix.
4. Open `/administrator/` to sign in. Automatic setup adds the OSP Control interface language when its official pack is available and sets it as the default for the site and admin area. Joomla uses English if the pack cannot be installed. Joomla stores its settings in `public/configuration.php`, which the scaffold excludes from Git.

To enable URL rewriting on Apache, rename `public/htaccess.txt` to `public/.htaccess` before enabling the option in Joomla.

[Official Joomla installation guide](https://guide.joomla.org/user-guide/getting-started/getting-started-installing-joomla)
