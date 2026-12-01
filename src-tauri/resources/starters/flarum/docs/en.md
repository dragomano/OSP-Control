# Flarum project preparation

Use PHP 8.3, 8.4 or 8.5 with the extensions listed in the [Flarum installation guide](https://docs.flarum.org/install/). OSPanel serves `public/`. PHP needs write access to the project root, `storage/` and `public/assets/`.

1. If a database was selected, enter the forum title and administrator details in OSP Control and click **__INSTALL_BUTTON__** in the project’s **__OVERVIEW__** tab. OSP Control downloads the official ZIP, verifies its SHA-256 digest, and installs Flarum using the selected database. SQLite is stored in `storage/<name>.sqlite`.
2. Restart OSPanel and use **Open** to visit the installed forum. Flarum uses the project’s effective TLS and port settings.
3. If you chose **Configure later**, OSP Control extracts the ZIP and you complete the Flarum wizard in your browser after restarting OSPanel. For a server database, use an existing database and enter a custom port as `host:port` if needed.

Flarum writes the connection settings and the forum URL to `config.php` in the project root. Keep this file and the SQLite database private when sharing the project.
