# إعداد مشروع CakePHP 5

1. اختر وحدة PHP 8.2 أو أحدث مع تفعيل الإضافات `mbstring` و`intl` و`pdo` و`simplexml`.
2. افتح علامة التبويب **__OVERVIEW__** للمشروع في OSP Control واضغط على **__INSTALL_BUTTON__**.
3. يثبّت Composer الحزمة `cakephp/app:~5.4` باستخدام `__PHP_ENGINE__`، وينشئ الملف `config/app_local.php` والمجلدين `tmp/` و`logs/` القابلين للكتابة.
4. افتح موقع المشروع. يقدّم OSPanel الدليل `webroot/`، ويستخدم Apache الملف `webroot/.htaccess` (`mod_rewrite`) للتوجيه.

إذا اخترت قاعدة بيانات عند إنشاء المشروع، يجهّزها OSP Control ويكتب الاتصال في `config/app_local.php`؛ ويستخدم SQLite الملف `tmp/<name>.sqlite`. إذا اخترت «لاحقًا»، يحتفظ `config/app_local.php` بقيمه الافتراضية. فعّل إضافة PDO المناسبة مثل `pdo_mysql` أو `pdo_pgsql` أو `pdo_sqlite`.

لتشغيل أوامر وحدة التحكم، فعّل بيئة المشروع باستخدام `osp project __DOMAIN__`، ثم نفّذ `php bin/cake.php routes`.

[توثيق CakePHP 5](https://book.cakephp.org/5.x/)
