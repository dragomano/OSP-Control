# Yii 3 project setup

1. Select a PHP 8.2–8.5 module when creating the scaffold.
2. Open the project's **__OVERVIEW__** in OSP Control and click **__INSTALL_BUTTON__**.
3. Composer installs `yiisoft/app` with `__PHP_ENGINE__`. OSP Control copies `.env.example` to `.env` and keeps the project's `.osp` settings.
4. Restart OSPanel and open the project's site. The document root is `public/`.

To run Yii console commands, activate the project environment with `osp project __DOMAIN__`, then run `php yii list`.

[Yii 3 guide](https://yiisoft.github.io/docs/guide/start/creating-project.html)
