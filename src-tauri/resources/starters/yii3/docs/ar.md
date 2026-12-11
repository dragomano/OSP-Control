# إعداد مشروع Yii 3

1. اختر وحدة PHP من الإصدارات 8.2 إلى 8.5 عند إنشاء الهيكل الأولي.
2. افتح **__OVERVIEW__** في OSP Control واضغط **__INSTALL_BUTTON__**.
3. يثبّت Composer حزمة `yiisoft/app` باستخدام `__PHP_ENGINE__`. ينسخ OSP Control الملف `.env.example` إلى `.env` ويحفظ إعدادات `.osp` الخاصة بالمشروع.
4. أعد تشغيل OSPanel وافتح موقع المشروع. جذر الويب هو `public/`.

لتشغيل أوامر Yii، فعّل بيئة المشروع باستخدام `osp project __DOMAIN__` ثم شغّل `php yii list`.

[دليل Yii 3](https://yiisoft.github.io/docs/guide/start/creating-project.html)
