# إعداد مشروع CodeIgniter 4

1. اختر وحدة PHP 8.2–8.5 مع تفعيل الإضافتين `intl` و`mbstring`.
2. افتح علامة التبويب **__OVERVIEW__** للمشروع في OSP Control واضغط على **__INSTALL_BUTTON__**.
3. يثبّت Composer الحزمة `codeigniter4/appstarter` باستخدام `__PHP_ENGINE__`. ينشئ OSP Control ملف `.env` من `env` ويحفظ عنوان المشروع في `app.baseURL`.
4. افتح موقع المشروع. يقدّم OSPanel محتويات الدليل `public/`، ويحتاج PHP إلى إذن الكتابة في `writable/`.

لتشغيل أوامر وحدة التحكم، فعّل بيئة المشروع باستخدام `osp project __DOMAIN__`، ثم نفّذ `php spark list`.

[دليل CodeIgniter 4](https://codeigniter4.github.io/userguide/)
