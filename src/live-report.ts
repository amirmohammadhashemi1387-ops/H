import type { Language } from "./i18n";

export type ReportStatus = "done" | "running" | "waiting" | "failed" | "skipped";

export function buildLiveReport(
  language: Language,
  save: ReportStatus,
  provider: ReportStatus,
  models: ReportStatus,
  detail: string,
  modelCount?: number
): Record<string, unknown> {
  const fa = language === "fa";
  const labels: Record<ReportStatus, string> = {
    done: fa ? "✅ انجام شد" : "✅ Done",
    running: fa ? "⏳ در حال اجرا" : "⏳ Running",
    waiting: fa ? "در انتظار" : "Waiting",
    failed: fa ? "❌ ناموفق" : "❌ Failed",
    skipped: fa ? "رد شد" : "Skipped"
  };
  const align = fa ? "right" : "left";
  const table = {
    type: "table",
    caption: fa ? "وضعیت مراحل بررسی" : "Verification progress",
    is_bordered: true,
    is_striped: true,
    is_compact: true,
    cells: [
      [
        { text: fa ? "مرحله" : "Step", is_header: true, align, valign: "middle" },
        { text: fa ? "وضعیت" : "Status", is_header: true, align: "center", valign: "middle" }
      ],
      [
        { text: fa ? "ذخیره امن کلید" : "Secure key save", align, valign: "middle" },
        { text: labels[save], align: "center", valign: "middle" }
      ],
      [
        { text: fa ? "بررسی ارائه‌دهنده" : "Provider check", align, valign: "middle" },
        { text: labels[provider], align: "center", valign: "middle" }
      ],
      [
        { text: fa ? "شناسایی مدل‌ها" : "Model discovery", align, valign: "middle" },
        { text: labels[models], align: "center", valign: "middle" }
      ]
    ]
  };
  const blocks: Record<string, unknown>[] = [
    { type: "heading", size: 3, text: fa ? "گزارش زنده اتصال API" : "Live API connection report" },
    table,
    { type: "paragraph", text: detail }
  ];
  if (modelCount !== undefined) {
    blocks.push({
      type: "paragraph",
      text: fa
        ? "تعداد مدل‌های شناسایی‌شده: " + String(modelCount)
        : "Models discovered: " + String(modelCount)
    });
  }
  return { blocks, is_rtl: fa };
}

