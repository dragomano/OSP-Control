# إعداد مشروع HydePHP

1. اختر وحدة PHP 8.2 أو أحدث.
2. افتح تبويب **__OVERVIEW__** في OSP Control واضغط **__INSTALL_BUTTON__**.
3. يثبّت Composer الحزمة `hyde/hyde` باستخدام `__PHP_ENGINE__` في المجلد `application/`. يكتب OSP Control عنوان المشروع في `application/.env`، ويضبط `output_directory` على `public` في `application/config/hyde.php`، ويبني الموقع في `application/public/`.
4. افتح موقع المشروع. يقدّم OSPanel المجلد `application/public/`.

يحذف Hyde ملفات مجلد الإخراج عند كل بناء، لذا احفظ ملفات المصدر في `application/_pages` و`application/_posts` و`application/_media` و`application/_docs`.

لتعديل المحتوى، فعّل بيئة المشروع بالأمر `osp project __DOMAIN__`، ثم انتقل إلى المجلد `application/` ونفّذ `php hyde build` لإعادة بناء الموقع. نفّذ `php hyde serve` من ذلك المجلد لمعاينة الموقع على `http://localhost:8080` بدون نطاق المشروع.

- الملف `application/_pages/index.blade.php` هو الصفحة الرئيسية. أنشئ الصفحات بالأمر `php hyde make:page` والمقالات بالأمر `php hyde make:post` في المجلد `application/`.
- يحتوي `application/config/hyde.php` على اسم الموقع والعنوان ومجلد الإخراج.

[توثيق HydePHP](https://hydephp.com/docs/2.x/)
