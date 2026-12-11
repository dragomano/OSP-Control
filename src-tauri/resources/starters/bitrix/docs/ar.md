# الهيكل الأولي لمشروع 1C-Bitrix

1. أعد تشغيل OSPanel ليكتشف __DOMAIN__.
2. فعّل وحدات HTTP وPHP ‏(__PHP_ENGINE__) وMySQL أو MariaDB المحدّدة.
3. نزّل `bitrixsetup.php` للتثبيت الجديد أو `restore.php` لاستعادة أرشيف احتياطي إلى `public/`. احذف الملف المؤقت `public/index.php` عندما يُطلب منك ذلك.
4. افتح `http://__DOMAIN__/bitrixsetup.php` في المتصفح وأدخل إعدادات الاتصال بقاعدة البيانات.

تُضبط إعدادات PHP لـ 1C-Bitrix في `public/.user.ini`. توجد قواعد إعادة كتابة الروابط لخوادم Nginx وApache وCaddy تحت `.osp/` وفي `public/.htaccess`.

من أين تحصل على البرامج النصية؟

- `bitrixsetup.php` برنامج التثبيت الرسمي لـ 1C-Bitrix Site Manager. نزّله من موقع الناشر https://www.1c-bitrix.ru/download/ للنسخة الروسية أو https://www.bitrixsoft.com/ للنسخة الدولية. اختر الرخصة التجريبية أثناء المعالج.
- `restore.php` برنامج النشر الرسمي من أرشيف احتياطي لـ 1C-Bitrix. يتوفر مع النسخة الاحتياطية المُنشأة في لوحة الإدارة، أو من صفحة الناشر نفسها.
