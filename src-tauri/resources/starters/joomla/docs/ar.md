# تثبيت Joomla 6

استخدم PHP 8.3 أو أحدث. راجع [متطلبات Joomla](https://manual.joomla.org/docs/get-started/technical-requirements/) لمعرفة امتدادات PHP وإصدارات MySQL وMariaDB وPostgreSQL المتوافقة.

1. إذا اخترت قاعدة بيانات عند إنشاء المشروع، فأدخل اسم الموقع وبيانات المسؤول في **__OVERVIEW__**. شغّل وحدة قاعدة البيانات المختارة واستخدم حسابًا لديه صلاحية إنشاء القاعدة.
2. اضغط **__INSTALL_BUTTON__**. يتحقق OSP Control من بصمة SHA-256 لملف ZIP الرسمي ويفكّه في `public/` ويثبّت Joomla باستخدام اتصال قاعدة البيانات المحفوظ. تُحفظ نسخة احتياطية من الهيكل الأولي في `backups/starters`.
3. إذا اخترت **__CONFIGURE_LATER__**، فجهّز قاعدة بيانات فارغة وافتح الموقع لإكمال معالج Joomla. اختر **MySQLi** لخادم MySQL أو MariaDB أو **PostgreSQL (PDO)** لخادم PostgreSQL. أدخل عنوان الخادم والمنفذ إذا اختلف عن الافتراضي واسم القاعدة واسم المستخدم وكلمة المرور. احتفظ ببادئة الجداول المقترحة.
4. سجّل الدخول عبر `/administrator/`. يضيف التثبيت التلقائي لغة واجهة OSP Control الحالية ويعيّنها لغة افتراضية للموقع ولوحة الإدارة إذا توفّرت الحزمة الرسمية. تستخدم Joomla الإنجليزية إذا تعذّر تثبيت الحزمة. يحفظ Joomla إعداداته في `public/configuration.php` الذي يستبعده الهيكل الأولي من Git.

لتفعيل إعادة كتابة العناوين في Apache، غيّر اسم `public/htaccess.txt` إلى `public/.htaccess` قبل تفعيل الخيار في Joomla.

[دليل تثبيت Joomla الرسمي](https://guide.joomla.org/user-guide/getting-started/getting-started-installing-joomla)
