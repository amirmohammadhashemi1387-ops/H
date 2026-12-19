export type Language = "fa" | "en" | "ar" | "de" | "fr" | "es" | "ru" | "tr";

export const LANGUAGES: Array<{ code: Language; label: string }> = [
  { code: "fa", label: "🇮🇷 فارسی" },
  { code: "en", label: "🇬🇧 English" },
  { code: "ar", label: "🇸🇦 العربية" },
  { code: "de", label: "🇩🇪 Deutsch" },
  { code: "fr", label: "🇫🇷 Français" },
  { code: "es", label: "🇪🇸 Español" },
  { code: "ru", label: "🇷🇺 Русский" },
  { code: "tr", label: "🇹🇷 Türkçe" }
];

export function languageName(language: Language): string {
  return LANGUAGES.find((item) => item.code === language)?.label ?? "English";
}

export function detectLanguage(languageCode?: string): Language {
  const code = (languageCode ?? "").toLowerCase().split("-")[0];
  return LANGUAGES.some((item) => item.code === code) ? code as Language : "fa";
}

export function languageKeyboard(language: Language) {
  return {
    inline_keyboard: [
      LANGUAGES.slice(0, 2).map((item) => ({ text: item.label, callback_data: "language:set:" + item.code })),
      LANGUAGES.slice(2, 4).map((item) => ({ text: item.label, callback_data: "language:set:" + item.code })),
      LANGUAGES.slice(4, 6).map((item) => ({ text: item.label, callback_data: "language:set:" + item.code })),
      LANGUAGES.slice(6, 8).map((item) => ({ text: item.label, callback_data: "language:set:" + item.code })),
      [{ text: tr(language, "back"), callback_data: "home" }]
    ]
  };
}

const labels: Record<Language, Record<string, string>> = {
  fa: {
    connect: "🔌 اتصال ارائه‌دهنده", keys: "🔐 APIهای من", models: "🧠 مدل‌های من",
    chat: "💬 شروع گفتگو", language: "🌐 تغییر زبان", help: "ℹ️ راهنما",
    admin: "🛠 پنل مدیریت", choose: "یک گزینه انتخاب کن:", welcome: "به API getaway خوش آمدی.",
    provider: "ارائه‌دهنده را انتخاب کن:", changed: "زبان ربات با موفقیت تغییر کرد.",
    chooseLanguage: "زبان موردنظرت را انتخاب کن:", back: "↩️ بازگشت",
    custom: "🌍 ارائه‌دهنده سفارشی", duplicateApi: "⚠️ این API در حال حاضر ذخیره شده است."
  },
  en: {
    connect: "🔌 Connect provider", keys: "🔐 My API keys", models: "🧠 My models",
    chat: "💬 Start chat", language: "🌐 Change language", help: "ℹ️ Help",
    admin: "🛠 Admin panel", choose: "Choose an action:", welcome: "Welcome to API getaway.",
    provider: "Choose a provider:", changed: "Bot language updated successfully.",
    chooseLanguage: "Choose your language:", back: "↩️ Back",
    custom: "🌍 Custom provider", duplicateApi: "⚠️ This API is already saved."
  },
  ar: {
    connect: "🔌 ربط مزوّد", keys: "🔐 مفاتيح API الخاصة بي", models: "🧠 نماذجي",
    chat: "💬 بدء محادثة", language: "🌐 تغيير اللغة", help: "ℹ️ المساعدة",
    admin: "🛠 لوحة الإدارة", choose: "اختر إجراءً:", welcome: "مرحبًا بك في API getaway.",
    provider: "اختر مزوّدًا:", changed: "تم تغيير لغة الروبوت بنجاح.",
    chooseLanguage: "اختر لغتك:", back: "↩️ رجوع",
    custom: "🌍 مزوّد مخصص", duplicateApi: "⚠️ تمت إضافة واجهة API هذه بالفعل."
  },
  de: {
    connect: "🔌 Anbieter verbinden", keys: "🔐 Meine API-Schlüssel", models: "🧠 Meine Modelle",
    chat: "💬 Chat starten", language: "🌐 Sprache ändern", help: "ℹ️ Hilfe",
    admin: "🛠 Admin-Bereich", choose: "Aktion auswählen:", welcome: "Willkommen bei API getaway.",
    provider: "Anbieter auswählen:", changed: "Die Bot-Sprache wurde erfolgreich geändert.",
    chooseLanguage: "Wähle deine Sprache:", back: "↩️ Zurück",
    custom: "🌍 Benutzerdefinierter Anbieter", duplicateApi: "⚠️ Diese API ist bereits gespeichert."
  },
  fr: {
    connect: "🔌 Connecter un fournisseur", keys: "🔐 Mes clés API", models: "🧠 Mes modèles",
    chat: "💬 Démarrer une discussion", language: "🌐 Changer de langue", help: "ℹ️ Aide",
    admin: "🛠 Administration", choose: "Choisissez une action :", welcome: "Bienvenue sur API getaway.",
    provider: "Choisissez un fournisseur :", changed: "La langue du bot a été mise à jour.",
    chooseLanguage: "Choisissez votre langue :", back: "↩️ Retour",
    custom: "🌍 Fournisseur personnalisé", duplicateApi: "⚠️ Cette API est déjà enregistrée."
  },
  es: {
    connect: "🔌 Conectar proveedor", keys: "🔐 Mis claves API", models: "🧠 Mis modelos",
    chat: "💬 Iniciar chat", language: "🌐 Cambiar idioma", help: "ℹ️ Ayuda",
    admin: "🛠 Panel de administración", choose: "Elige una acción:", welcome: "Te damos la bienvenida a API getaway.",
    provider: "Elige un proveedor:", changed: "El idioma del bot se ha actualizado.",
    chooseLanguage: "Elige tu idioma:", back: "↩️ Volver",
    custom: "🌍 Proveedor personalizado", duplicateApi: "⚠️ Esta API ya está guardada."
  },
  ru: {
    connect: "🔌 Подключить провайдера", keys: "🔐 Мои API-ключи", models: "🧠 Мои модели",
    chat: "💬 Начать чат", language: "🌐 Изменить язык", help: "ℹ️ Помощь",
    admin: "🛠 Панель администратора", choose: "Выберите действие:", welcome: "Добро пожаловать в API getaway.",
    provider: "Выберите провайдера:", changed: "Язык бота успешно изменён.",
    chooseLanguage: "Выберите язык:", back: "↩️ Назад",
    custom: "🌍 Другой провайдер", duplicateApi: "⚠️ Этот API уже сохранён."
  },
  tr: {
    connect: "🔌 Sağlayıcı bağla", keys: "🔐 API anahtarlarım", models: "🧠 Modellerim",
    chat: "💬 Sohbeti başlat", language: "🌐 Dili değiştir", help: "ℹ️ Yardım",
    admin: "🛠 Yönetici paneli", choose: "Bir işlem seçin:", welcome: "API getaway uygulamasına hoş geldiniz.",
    provider: "Bir sağlayıcı seçin:", changed: "Bot dili başarıyla güncellendi.",
    chooseLanguage: "Dilinizi seçin:", back: "↩️ Geri",
    custom: "🌍 Özel sağlayıcı", duplicateApi: "⚠️ Bu API zaten kayıtlı."
  }
};

export function tr(language: Language, key: string): string {
  return labels[language][key] ?? labels.en[key] ?? key;
}
