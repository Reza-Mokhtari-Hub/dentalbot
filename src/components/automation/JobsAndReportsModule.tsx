import React from "react";
import {
  Activity,
  AlertTriangle,
  Award,
  BookOpen,
  CheckCircle2,
  Coins,
  ExternalLink,
  Eye,
  FileSearch,
  Image as ImageIcon,
  Key,
  ListChecks,
  LogOut,
  Pause,
  RefreshCw,
  RotateCcw,
  ScrollText,
  Search,
  Shield,
  ShieldCheck,
  Sparkles,
  UserCog,
  Wifi,
  X,
  Trash2,
} from "lucide-react";
import type { BotUser } from "../BotLoginView";
import { EmptyState } from "../ui/UiPrimitives";
import { ARTICLE_FORMAT_OPTIONS, ARTICLE_LENGTH_OPTIONS } from "./EditorialStrategyModule";
import {
  autoApi,
  JOB_STATUS_LABELS,
  retryJobExpansion,
  retryJobFeaturedImage,
  STEP_EXECUTION_STATE_META,
  STEP_EXECUTION_TYPE_LABELS,
  SUBMISSION_VERIFICATION_LABELS,
  type AutomationSubTab,
} from "./automationApi";

export interface JobsAndReportsModuleProps {
  mode:
    | "generate"
    | "articles"
    | "duplicates"
    | "quality"
    | "research"
    | "queue"
    | "monitoring"
    | "security";
  settings: any;
  currentUser: BotUser;
  onUserUpdated: (user: BotUser) => void;
  onLogout: () => Promise<void>;
  onRefreshOverview: () => Promise<void>;
  onNavigateTab: (tab: AutomationSubTab) => void;
  showToast: (text: string, type?: "success" | "error" | "info") => void;
}

const QUALITY_DIMENSION_FALLBACK_ORDER: Array<{ key: string; labelFa: string; defaultWeight: number }> = [
  { key: "scientificAccuracy", labelFa: "دقت علمی و استناد بالینی", defaultWeight: 25 },
  { key: "practicalUsefulness", labelFa: "کاربرد بالینی و عملی", defaultWeight: 20 },
  { key: "originality", labelFa: "اصالت و زاویه تحلیلی", defaultWeight: 15 },
  { key: "completeness", labelFa: "جامعیت پوشش موضوع", defaultWeight: 10 },
  { key: "educationalClarity", labelFa: "وضوح آموزشی و انتقال مفاهیم", defaultWeight: 10 },
  { key: "logicalStructure", labelFa: "ساختار منطقی و انسجام", defaultWeight: 10 },
  { key: "persianQuality", labelFa: "کیفیت نگارش فارسی تخصصی", defaultWeight: 5 },
  { key: "seoQuality", labelFa: "کیفیت سئو و ساختار جستجو", defaultWeight: 5 },
];

function safeJsonParse<T>(raw: unknown, fallback: T): T {
  if (!raw) return fallback;
  if (typeof raw !== "string") return raw as T;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function QualityBreakdownPanel({ qr, compact = false }: { qr: any; compact?: boolean }) {
  const [expanded, setExpanded] = React.useState(!compact);
  const rawDims = safeJsonParse<Record<string, number>>(qr?.dimensions_json, {});
  const storedBreakdown = safeJsonParse<Array<any>>(qr?.dimension_breakdown_json, []);
  const categorizedIssues = safeJsonParse<Array<any>>(qr?.categorized_issues_json, []);
  const gateFailureReasons = safeJsonParse<Array<string>>(qr?.gate_failure_reasons_json, []);
  const normalization = safeJsonParse<Record<string, any>>(qr?.normalization_json, {});
  const legacyNotes = safeJsonParse<Array<string>>(qr?.revision_notes_json, []);
  const safetyFlags = safeJsonParse<Array<string>>(qr?.safety_flags_json, []);

  const rows =
    storedBreakdown.length > 0
      ? storedBreakdown
      : QUALITY_DIMENSION_FALLBACK_ORDER.map((meta) => {
          const val = typeof rawDims[meta.key] === "number" ? rawDims[meta.key] : 0;
          const contribution = Number(((val * meta.defaultWeight) / 100).toFixed(2));
          return {
            dimension: meta.key,
            labelFa: meta.labelFa,
            maxScore: 100,
            actualScore: val,
            weight: meta.defaultWeight,
            weightedContribution: contribution,
            explanation: "گزارش تاریخی ثبت‌شده با نسخه پیشین ارزیاب (فاقد شرح تفصیلی بُعد).",
            evidence: "",
            recommendation: "",
            penaltiesApplied: [],
          };
        });

  const computedSum = Number(
    rows.reduce((sum, item) => sum + Number(item?.weightedContribution || 0), 0).toFixed(1)
  );
  const criticalOrSerious = categorizedIssues.filter(
    (c) => c.severity === "critical" || c.severity === "serious"
  );
  const moderateOrMinor = categorizedIssues.filter(
    (c) => c.severity === "moderate" || c.severity === "minor"
  );

  const scaleLabels: Record<string, string> = {
    percentage_0_100: "مقیاس مستقیم ۰ تا ۱۰۰",
    scale_0_10: "نرمال‌سازی خودکار از مقیاس ۰ تا ۱۰",
    fractional_0_1: "نرمال‌سازی خودکار از مقیاس اعشاری ۰ تا ۱",
    weighted_share: "نرمال‌سازی خودکار از سهم وزنی",
    mixed_or_malformed: "اصلاح‌شده از مقیاس نامتعارف",
    deterministic_fallback: "ارزیابی قطعی ساختاری (بدون نمره مدل)",
  };

  return (
    <div className="space-y-3 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-slate-200 dark:border-slate-800">
        <div className="space-y-0.5">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-black text-slate-900 dark:text-white">
              {qr.jobTitle ? qr.jobTitle : "نتیجه ارزیابی ۸ بعدی کیفیت"}
            </span>
            <span className="text-[11px] text-slate-500 tabular-nums">
              حد نصاب: {qr.threshold_used}/۱۰۰ · منابع تاییدشده: {qr.verified_references_count ?? 0}
              {Number(qr.unverified_references_count || 0) > 0
                ? ` · منابع نامعتبر: ${qr.unverified_references_count}`
                : ""}
            </span>
          </div>
          {qr.reviewer_summary && (
            <p className="text-[11px] text-slate-600 dark:text-slate-300 leading-relaxed">
              {qr.reviewer_summary}
            </p>
          )}
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <span
            className={`px-2.5 py-1 rounded-lg font-black tabular-nums ${
              qr.passed
                ? "bg-emerald-50 text-emerald-700 border border-emerald-200 dark:bg-emerald-950/40 dark:text-emerald-300 dark:border-emerald-900"
                : "bg-rose-50 text-rose-700 border border-rose-200 dark:bg-rose-950/40 dark:text-rose-300 dark:border-rose-900"
            }`}
          >
            {qr.overall_score} / ۱۰۰ ({qr.passed ? "قبول" : "مسدود زیر حد نصاب"})
          </span>
          {compact && (
            <button
              type="button"
              onClick={() => setExpanded((prev) => !prev)}
              className="px-2.5 py-1 border border-slate-200 dark:border-slate-700 rounded-lg text-[11px] font-bold cursor-pointer"
            >
              {expanded ? "بستن جدول ۸ بعدی" : "نمایش جزئیات ۸ بعدی"}
            </button>
          )}
        </div>
      </div>

      {gateFailureReasons.length > 0 && (
        <div className="p-3 rounded-lg bg-rose-50/80 dark:bg-rose-950/30 border border-rose-200 dark:border-rose-900 space-y-1">
          <p className="font-black text-rose-800 dark:text-rose-200">
            علت‌های مسدودسازی گیت کیفیت:
          </p>
          <ul className="list-disc pr-4 space-y-0.5 text-[11px] text-rose-700 dark:text-rose-300">
            {gateFailureReasons.map((reason, idx) => (
              <li key={idx}>{reason}</li>
            ))}
          </ul>
        </div>
      )}

      {expanded && (
        <>
          <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-500 dark:text-slate-400">
            <span>
              مجموع سهم وزنی ابعاد:{" "}
              <strong className="text-slate-800 dark:text-slate-200 tabular-nums">
                {computedSum} / ۱۰۰
              </strong>{" "}
              (نمره نهایی ثبت‌شده:{" "}
              <strong className="text-slate-800 dark:text-slate-200 tabular-nums">
                {qr.overall_score}
              </strong>
              )
            </span>
            <span className="tabular-nums">
              {normalization?.detectedScale
                ? scaleLabels[String(normalization.detectedScale)] || String(normalization.detectedScale)
                : "مقیاس استاندارد ۰-۱۰۰"}
              {qr.word_count ? ` · ${Number(qr.word_count).toLocaleString("fa-IR")} کلمه` : ""}
              {typeof qr.persian_ratio === "number" && qr.persian_ratio > 0
                ? ` · ${Math.round(qr.persian_ratio * 100)}٪ فارسی`
                : ""}
            </span>
          </div>

          <div className="overflow-x-auto border border-slate-200 dark:border-slate-800 rounded-xl">
            <table className="w-full text-right border-collapse text-[11px]">
              <thead className="bg-slate-50 dark:bg-slate-800/70 text-slate-600 dark:text-slate-300 border-b border-slate-200 dark:border-slate-800">
                <tr>
                  <th className="py-2 px-3 font-black">بُعد ارزیابی</th>
                  <th className="py-2 px-2 font-black text-center">نمره / ۱۰۰</th>
                  <th className="py-2 px-2 font-black text-center">وزن</th>
                  <th className="py-2 px-2 font-black text-center">سهم وزنی</th>
                  <th className="py-2 px-3 font-black">توضیح، شواهد و پیشنهاد اصلاحی</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800/80">
                {rows.map((dim) => {
                  const penalties: Array<any> = Array.isArray(dim.penaltiesApplied) ? dim.penaltiesApplied : [];
                  return (
                    <tr key={dim.dimension} className="align-top">
                      <td className="py-2.5 px-3 font-bold text-slate-900 dark:text-slate-100 whitespace-nowrap">
                        {dim.labelFa}
                      </td>
                      <td className="py-2.5 px-2 text-center font-black tabular-nums">
                        <span
                          className={
                            Number(dim.actualScore) >= 75
                              ? "text-emerald-700 dark:text-emerald-300"
                              : Number(dim.actualScore) >= 50
                              ? "text-amber-700 dark:text-amber-300"
                              : "text-rose-700 dark:text-rose-300"
                          }
                        >
                          {dim.actualScore}
                        </span>
                        <span className="text-slate-400 font-normal">/{dim.maxScore || 100}</span>
                      </td>
                      <td className="py-2.5 px-2 text-center text-slate-600 dark:text-slate-400 tabular-nums">
                        {dim.weight}٪
                      </td>
                      <td className="py-2.5 px-2 text-center font-bold text-indigo-700 dark:text-indigo-300 tabular-nums">
                        {dim.weightedContribution}
                      </td>
                      <td className="py-2.5 px-3 space-y-1 text-slate-600 dark:text-slate-300 leading-relaxed">
                        {dim.explanation && <p>{dim.explanation}</p>}
                        {dim.evidence && (
                          <p className="text-[10px] text-slate-500 dark:text-slate-400">
                            شواهد: {dim.evidence}
                          </p>
                        )}
                        {dim.recommendation && (
                          <p className="text-[10px] text-indigo-700 dark:text-indigo-300">
                            پیشنهاد: {dim.recommendation}
                          </p>
                        )}
                        {penalties.length > 0 && (
                          <p className="text-[10px] text-rose-600 dark:text-rose-400">
                            کسورات اعمال‌شده:{" "}
                            {penalties
                              .map((p) => `${p.reason} (-${p.pointsDeducted})`)
                              .join(" | ")}
                          </p>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          {(criticalOrSerious.length > 0 || moderateOrMinor.length > 0 || legacyNotes.length > 0) && (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              {(criticalOrSerious.length > 0 || safetyFlags.length > 0) && (
                <div className="p-3 rounded-lg bg-rose-50/60 dark:bg-rose-950/20 border border-rose-200 dark:border-rose-900 space-y-1">
                  <p className="font-bold text-rose-800 dark:text-rose-200">
                    ایرادات اساسی و هشدارهای علمی ({criticalOrSerious.length + safetyFlags.length})
                  </p>
                  <ul className="list-disc pr-4 space-y-0.5 text-[11px] text-rose-700 dark:text-rose-300">
                    {criticalOrSerious.map((issue, idx) => (
                      <li key={`cs-${idx}`}>
                        {issue.message} (-{issue.pointsDeducted})
                      </li>
                    ))}
                    {safetyFlags.map((flag, idx) => (
                      <li key={`sf-${idx}`}>{flag}</li>
                    ))}
                  </ul>
                </div>
              )}

              {(moderateOrMinor.length > 0 || (categorizedIssues.length === 0 && legacyNotes.length > 0)) && (
                <div className="p-3 rounded-lg bg-amber-50/60 dark:bg-amber-950/20 border border-amber-200 dark:border-amber-900 space-y-1">
                  <p className="font-bold text-amber-900 dark:text-amber-200">
                    نکات ویرایشی و بهبود جزئی (اثر محدود بر نمره)
                  </p>
                  <ul className="list-disc pr-4 space-y-0.5 text-[11px] text-amber-800 dark:text-amber-300">
                    {(moderateOrMinor.length > 0
                      ? moderateOrMinor.map((m) => `${m.message}${m.pointsDeducted ? ` (-${m.pointsDeducted})` : ""}`)
                      : legacyNotes
                    ).map((txt, idx) => (
                      <li key={`mm-${idx}`}>{txt}</li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          )}
        </>
      )}
    </div>
  );
}

export function JobsAndReportsModule({
  mode,
  settings,
  currentUser,
  onUserUpdated,
  onLogout,
  onRefreshOverview,
  onNavigateTab,
  showToast,
}: JobsAndReportsModuleProps) {
  const [busy, setBusy] = React.useState("");

  // Section 9: Generate form state
  const [categories, setCategories] = React.useState<any[]>([]);
  const [genCat, setGenCat] = React.useState("");
  const [genTopic, setGenTopic] = React.useState("");
  const [genFormat, setGenFormat] = React.useState("comprehensive_guide");
  const [genDepth, setGenDepth] = React.useState("deep");
  const [genWordCount, setGenWordCount] = React.useState(3500);
  const [genAudience, setGenAudience] = React.useState("دانشجویان دندانپزشکی و دندانپزشکان عمومی");
  const [genInstructions, setGenInstructions] = React.useState("");
  const [genEnableImages, setGenEnableImages] = React.useState(true);
  const [genStatus, setGenStatus] = React.useState<"pending" | "draft" | "published">("pending");

  // Section 10: Articles state
  const [articles, setArticles] = React.useState<any[]>([]);
  const [previewArticle, setPreviewArticle] = React.useState<any>(null);

  // Section 11: Duplicates state
  const [articleIndex, setArticleIndex] = React.useState<any[]>([]);
  const [dupTestTitle, setDupTestTitle] = React.useState("");
  const [dupTestSummary, setDupTestSummary] = React.useState("");
  const [dupTestResult, setDupTestResult] = React.useState<any>(null);

  // Section 12: Quality reports
  const [qualityReports, setQualityReports] = React.useState<any[]>([]);

  // Section 13: Research & Citation verification
  const [researchQuery, setResearchQuery] = React.useState("dental pulp capping MTA biodentine");
  const [researchData, setResearchData] = React.useState<any>(null);
  const [verifyDoi, setVerifyDoi] = React.useState("");
  const [verifyPmid, setVerifyPmid] = React.useState("");
  const [verifyIdResult, setVerifyIdResult] = React.useState<any>(null);

  // Section 14: Queue & Failed Jobs
  const [jobs, setJobs] = React.useState<any[]>([]);
  const [queueFilter, setQueueFilter] = React.useState<"all" | "failed" | "active" | "completed">("all");
  const [selectedJobDetail, setSelectedJobDetail] = React.useState<any>(null);

  // Section 15: Monitoring, Usage, Failover & Logs
  const [usageData, setUsageData] = React.useState<any>(null);
  const [failoverEvents, setFailoverEvents] = React.useState<any[]>([]);
  const [logs, setLogs] = React.useState<any[]>([]);
  const [auditEvents, setAuditEvents] = React.useState<any[]>([]);
  const [logLevelFilter, setLogLevelFilter] = React.useState("");

  // Section 16: Security & Credentials
  const [sessions, setSessions] = React.useState<any[]>([]);
  const [credDisplayName, setCredDisplayName] = React.useState(currentUser.displayName || "");
  const [credUsername, setCredUsername] = React.useState(currentUser.username || "");
  const [credCurrentPassword, setCredCurrentPassword] = React.useState("");
  const [credNewPassword, setCredNewPassword] = React.useState("");
  const [dentalfyVerifyReport, setDentalfyVerifyReport] = React.useState<any>(null);

  const loadData = React.useCallback(async () => {
    if (mode === "generate") {
      const catRes = await autoApi("/categories");
      if (catRes.ok) setCategories(catRes.data?.report?.categories || []);
    } else if (mode === "articles") {
      const res = await autoApi("/articles");
      if (res.ok) setArticles(res.data?.articles || []);
    } else if (mode === "duplicates") {
      const res = await autoApi("/duplicates/index");
      if (res.ok) setArticleIndex(res.data?.articles || []);
    } else if (mode === "quality") {
      const res = await autoApi("/quality-reports");
      if (res.ok) setQualityReports(res.data?.reports || []);
    } else if (mode === "queue") {
      const res = await autoApi("/jobs");
      if (res.ok) setJobs(res.data?.jobs || []);
    } else if (mode === "monitoring") {
      const q = logLevelFilter ? `?level=${encodeURIComponent(logLevelFilter)}` : "";
      const [uRes, fRes, lRes] = await Promise.all([
        autoApi("/usage"),
        autoApi("/failover-events"),
        autoApi(`/logs${q}`),
      ]);
      if (uRes.ok) setUsageData(uRes.data?.usage || null);
      if (fRes.ok) setFailoverEvents(fRes.data?.events || []);
      if (lRes.ok) {
        setLogs(lRes.data?.logs || []);
        setAuditEvents(lRes.data?.auditEvents || []);
      }
    } else if (mode === "security") {
      const res = await autoApi("/auth/sessions");
      if (res.ok) setSessions(res.data?.sessions || []);
    }
  }, [mode, logLevelFilter]);

  React.useEffect(() => {
    void loadData();
  }, [loadData]);

  React.useEffect(() => {
    if (settings) {
      if (settings.generationDefaults) {
        setGenFormat(settings.generationDefaults.defaultFormat || "comprehensive_guide");
        setGenDepth(settings.generationDefaults.defaultDepth || "deep");
        setGenWordCount(Number(settings.generationDefaults.defaultWordCount || 3500));
        setGenAudience(settings.generationDefaults.defaultAudience || "دانشجویان دندانپزشکی و دندانپزشکان عمومی");
        setGenEnableImages(settings.generationDefaults.enableImages !== false);
      }
      const allowPub =
        Boolean(settings.autoPublishEnabled) &&
        settings.activeAuthMode === "author_session" &&
        Boolean(settings.authorConnection?.canPublishDirectly);
      setGenStatus(
        settings.default_submission_status === "draft"
          ? "draft"
          : settings.default_submission_status === "published" && allowPub
          ? "published"
          : "pending"
      );
    }
  }, [settings]);

  React.useEffect(() => {
    setCredDisplayName(currentUser.displayName);
    setCredUsername(currentUser.username);
  }, [currentUser]);

  const openJobInspector = React.useCallback(async (jobId: string) => {
    const res = await autoApi(`/jobs/${encodeURIComponent(jobId)}`);
    if (res.ok) setSelectedJobDetail(res.data);
  }, []);

  const handleRetryFeaturedImage = React.useCallback(
    async (jobId: string, opts?: { forceNew?: boolean }) => {
      const busyKey = `retry-img-${jobId}`;
      setBusy(busyKey);
      try {
        const res = await retryJobFeaturedImage(jobId, opts);
        if (res.ok && res.data?.success) {
          showToast(res.data?.message || "تصویر شاخص با موفقیت آپلود و روی مقاله ثبت شد.", "success");
        } else {
          showToast(res.data?.error || res.error || "خطا در تهیه یا ثبت تصویر شاخص مقاله", "error");
        }
        await loadData();
        if (selectedJobDetail?.job?.id === jobId) {
          await openJobInspector(jobId);
        }
        if (previewArticle?.id === jobId) {
          setPreviewArticle((prev: any) =>
            prev
              ? {
                  ...prev,
                  coverImage: res.ok && res.data?.coverImage ? res.data.coverImage : prev.coverImage,
                  inlineImagesCount:
                    typeof res.data?.inlineImagesCount === "number"
                      ? res.data.inlineImagesCount
                      : prev.inlineImagesCount,
                  imageStatus: res.ok && res.data?.coverImage ? "uploaded" : prev.imageStatus,
                  imageError: res.ok ? null : res.data?.error || res.error || prev.imageError,
                  mediaPreflight: res.data?.preflight || prev.mediaPreflight,
                  imageDiagnostics: res.data?.imageDiagnostics || prev.imageDiagnostics,
                  payload:
                    res.ok && res.data?.coverImage && prev.payload
                      ? { ...prev.payload, coverImage: res.data.coverImage, coverImageAlt: res.data.coverImageAlt }
                      : prev.payload,
                }
              : prev
          );
        }
      } finally {
        setBusy("");
      }
    },
    [loadData, openJobInspector, previewArticle, selectedJobDetail, showToast]
  );

  const handleRetryExpansion = React.useCallback(
    async (jobId: string) => {
      const busyKey = `retry-exp-${jobId}`;
      setBusy(busyKey);
      try {
        const res = await retryJobExpansion(jobId, { waitForCompletion: false });
        if (res.ok && res.data?.success) {
          showToast(
            `تلاش مجدد با بسط محتوا و بخش‌های ذخیره (#${Number(res.data?.expansionRetryCount || 1).toLocaleString("fa-IR")}) در صف قرار گرفت.`,
            "info"
          );
        } else {
          showToast(res.data?.error || res.error || "امکان شروع تلاش مجدد بسط محتوا وجود نداشت.", "error");
        }
        await loadData();
        if (selectedJobDetail?.job?.id === jobId) {
          await openJobInspector(jobId);
        }
      } finally {
        setBusy("");
      }
    },
    [loadData, openJobInspector, selectedJobDetail, showToast]
  );

  React.useEffect(() => {
    if (mode !== "queue") return;
    const hasActiveJob = jobs.some(
      (j) =>
        ![
          "completed",
          "submitted",
          "cancelled",
          "failed",
          "needs_review",
          "failed_quality_threshold",
          "submission_verification_failed",
          "submission_failed",
          "paused",
        ].includes(j.status)
    );
    const openDetailId = selectedJobDetail?.job?.id;
    const openDetailActive =
      openDetailId &&
      ![
        "completed",
        "submitted",
        "cancelled",
        "failed",
        "needs_review",
        "failed_quality_threshold",
        "submission_verification_failed",
        "submission_failed",
      ].includes(selectedJobDetail?.job?.status || "");
    if (!hasActiveJob && !openDetailActive) return;

    const timer = setInterval(() => {
      void loadData();
      if (openDetailActive && openDetailId) {
        void openJobInspector(openDetailId);
      }
    }, 5000);
    return () => clearInterval(timer);
  }, [mode, jobs, selectedJobDetail, loadData, openJobInspector]);

  // =========================================================================
  // SECTION 9: MANUAL ARTICLE GENERATION
  // =========================================================================
  if (mode === "generate") {
    return (
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy("generate");
          const res = await autoApi("/jobs/generate", {
            method: "POST",
            body: {
              categoryName: genCat || undefined,
              requestedTopic: genTopic.trim() || undefined,
              articleFormat: genFormat,
              contentDepth: genDepth,
              targetWordCount: genWordCount,
              targetAudience: genAudience,
              additionalInstructions: genInstructions,
              enableImages: genEnableImages,
              requestedSubmissionStatus: genStatus,
              waitForCompletion: false,
            },
          });
          setBusy("");
          if (res.ok) {
            showToast(`فرآیند تولید مقاله آغاز شد (شناسه: ${res.data?.jobId})`, "success");
            await onRefreshOverview();
            onNavigateTab("queue");
          } else {
            showToast(res.error || "خطا در شروع تولید مقاله", "error");
          }
        }}
        className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-6 space-y-5"
      >
        <div>
          <h2 className="text-base font-black text-slate-900 dark:text-white flex items-center gap-2">
            <Sparkles className="w-5 h-5 text-indigo-600 dark:text-indigo-400" />
            تولید دستی و فوری مقاله علمی
          </h2>
          <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
            مقاله از پایپلاین ۱۱ مرحله‌ای (همگام‌سازی، بررسی تکراری ۱۰ لایه، پژوهش واقعی PubMed/Crossref/OpenAlex، نگارش، ارزیابی ۸ بعدی کیفیت و ارسال به صف بازبینی dentalfy.ir) عبور می‌کند.
          </p>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div className="space-y-1">
            <label htmlFor="man-cat" className="text-xs font-bold block">
              دسته‌بندی (اختیاری — خالی = انتخاب خودکار متعادل)
            </label>
            <select
              id="man-cat"
              value={genCat}
              onChange={(e) => setGenCat(e.target.value)}
              className="w-full px-3 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs"
            >
              <option value="">انتخاب هوشمند بر اساس کمبود دسته‌بندی‌ها</option>
              {categories.map((c) => (
                <option key={c.id} value={c.dentalfyName}>
                  {c.dentalfyName} (سهم فعلی {c.actualSharePercent}%)
                </option>
              ))}
            </select>
          </div>

          <div className="space-y-1">
            <label htmlFor="man-topic" className="text-xs font-bold block">
              موضوع پیشنهادی (اختیاری — خالی = طراحی خودکار موضوع)
            </label>
            <input
              id="man-topic"
              type="text"
              value={genTopic}
              onChange={(e) => setGenTopic(e.target.value)}
              placeholder="مثلاً مدیریت پوسیدگی عمیق عاج با پوشش مستقیم پالپ..."
              className="w-full px-3 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs"
            />
          </div>

          <div className="space-y-1">
            <label htmlFor="man-format" className="text-xs font-bold block">
              قالب مقاله
            </label>
            <select
              id="man-format"
              value={genFormat}
              onChange={(e) => setGenFormat(e.target.value)}
              className="w-full px-3 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs"
            >
              {ARTICLE_FORMAT_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
          </div>

          <div className="space-y-1">
            <label htmlFor="man-depth" className="text-xs font-bold block">
              عمق علمی و تعداد کلمات هدف
            </label>
            <div className="grid grid-cols-2 gap-2">
              <select
                id="man-depth"
                value={genDepth}
                onChange={(e) => setGenDepth(e.target.value)}
                className="px-3 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs"
              >
                {ARTICLE_LENGTH_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
              <input
                type="number"
                aria-label="تعداد کلمات هدف"
                min={600}
                max={6000}
                value={genWordCount}
                onChange={(e) => setGenWordCount(Number(e.target.value))}
                className="px-3 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs tabular-nums"
              />
            </div>
          </div>

          <div className="space-y-1">
            <label htmlFor="man-aud" className="text-xs font-bold block">
              مخاطب هدف
            </label>
            <input
              id="man-aud"
              type="text"
              value={genAudience}
              onChange={(e) => setGenAudience(e.target.value)}
              className="w-full px-3 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs"
            />
          </div>

          <div className="space-y-1">
            <label htmlFor="man-status" className="text-xs font-bold block">
              وضعیت ارسال به دنتالفای
            </label>
            <select
              id="man-status"
              value={genStatus}
              onChange={(e) => {
                const v = e.target.value;
                const allowPub =
                  Boolean(settings?.autoPublishEnabled) &&
                  settings?.activeAuthMode === "author_session" &&
                  Boolean(settings?.authorConnection?.canPublishDirectly);
                setGenStatus(v === "draft" ? "draft" : v === "published" && allowPub ? "published" : "pending");
              }}
              className="w-full px-3 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs"
            >
              <option value="pending">در صف بازبینی (pending — توصیه‌شده)</option>
              <option value="draft">پیش‌نویس (draft)</option>
              {Boolean(settings?.autoPublishEnabled) &&
                settings?.activeAuthMode === "author_session" &&
                Boolean(settings?.authorConnection?.canPublishDirectly) && (
                  <option value="published">انتشار مستقیم (published — حساب نویسنده)</option>
                )}
            </select>
            {genStatus === "published" && (
              <p className="text-[11px] text-amber-700 dark:text-amber-300">
                هشدار: این مقاله مستقیماً با حساب نویسنده منتشر خواهد شد.
              </p>
            )}
          </div>
        </div>

        <div className="space-y-1">
          <label htmlFor="man-inst" className="text-xs font-bold block">
            دستورالعمل اختصاصی این مقاله (لایه ۴)
          </label>
          <textarea
            id="man-inst"
            rows={3}
            value={genInstructions}
            onChange={(e) => setGenInstructions(e.target.value)}
            placeholder="نکات بالینی، مقایسه مواد خاص یا تاکیدهای موردنظر سردبیر..."
            className="w-full px-3 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs"
          />
        </div>

        <div className="flex flex-wrap items-center justify-between gap-4 pt-2">
          <label className="flex items-center gap-2 text-xs font-bold cursor-pointer">
            <input
              type="checkbox"
              checked={genEnableImages}
              onChange={(e) => setGenEnableImages(e.target.checked)}
              className="accent-indigo-600"
            />
            برنامه‌ریزی هوشمند تصویر در ساختار مقاله
          </label>
          <button
            type="submit"
            disabled={busy === "generate"}
            className="px-6 py-2.5 bg-indigo-600 hover:bg-indigo-700 text-white rounded-xl text-xs font-extrabold flex items-center gap-2 cursor-pointer"
          >
            <Sparkles className="w-4 h-4" />
            {busy === "generate" ? "در حال ارسال به صف..." : "شروع تولید فوری مقاله"}
          </button>
        </div>
      </form>
    );
  }

  // =========================================================================
  // SECTION 10: ARTICLE HISTORY
  // =========================================================================
  if (mode === "articles") {
    return (
      <div className="space-y-5">
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-5 flex items-center justify-between gap-3">
          <div>
            <h2 className="text-base font-black">
              تاریخچه مقالات تولیدشده و ارسال‌شده به دنتالفای ({articles.length.toLocaleString("fa-IR")})
            </h2>
            <p className="text-xs text-slate-500 mt-0.5">
              تمامی مقالات فقط در وضعیت <span dir="ltr" className="font-mono">pending</span> یا{" "}
              <span dir="ltr" className="font-mono">draft</span> با کلید یکتا (Idempotency-Key) به پنل دنتالفای ارسال می‌شوند.
            </p>
          </div>
          <button
            type="button"
            onClick={loadData}
            className="px-3.5 py-2 border border-slate-200 dark:border-slate-700 rounded-xl text-xs font-bold cursor-pointer whitespace-nowrap"
          >
            بروزرسانی
          </button>
        </div>

        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl divide-y divide-slate-100 dark:divide-slate-800">
          {articles.length === 0 ? (
            <div className="p-8">
              <EmptyState
                icon={ListChecks}
                title="هنوز مقاله‌ای تولید نشده است"
                description="پس از تکمیل اولین کار در بخش «تولید دستی مقاله» یا اجرای زمان‌بندی، پیش‌نمایش و شناسه دنتالفای اینجا ثبت می‌شود."
              />
            </div>
          ) : (
            articles.map((art) => {
              let parsedPayload: any = null;
              try {
                parsedPayload = art.articlePayloadJson ? JSON.parse(art.articlePayloadJson) : null;
              } catch {
                parsedPayload = null;
              }
              const coverImg = String(art.coverImage || parsedPayload?.coverImage || "").trim();
              const hasCoverImage = Boolean(coverImg);
              const inlineCount = Number(
                art.inlineImagesCount ??
                  (Array.isArray(parsedPayload?.content)
                    ? parsedPayload.content.filter((b: any) => b?.type === "image").length
                    : 0)
              );
              const isRetryingImg = busy === `retry-img-${art.id}`;
              return (
                <div key={art.id} className="p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs">
                  <div className="space-y-1 min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <p className="font-black text-slate-900 dark:text-white">{art.title}</p>
                      <span
                        className={`px-2 py-0.5 rounded text-[10px] font-bold inline-flex items-center gap-1 ${
                          hasCoverImage
                            ? "bg-emerald-50 text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-300"
                            : "bg-amber-100 text-amber-900 dark:bg-amber-950/50 dark:text-amber-300 border border-amber-200 dark:border-amber-800"
                        }`}
                      >
                        {!hasCoverImage && <AlertTriangle className="w-3 h-3" />}
                        {hasCoverImage ? "دارای تصویر شاخص" : "هشدار: بدون تصویر شاخص"}
                      </span>
                      {inlineCount > 0 && (
                        <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-indigo-50 text-indigo-700 dark:bg-indigo-950/40 dark:text-indigo-300 tabular-nums">
                          {inlineCount.toLocaleString("fa-IR")} تصویر داخلی
                        </span>
                      )}
                    </div>
                    <p className="text-[11px] text-slate-500 tabular-nums">
                      دسته: {art.categoryName} · وضعیت ارسالی: {art.submissionStatus} · کیفیت:{" "}
                      {art.qualityScore ?? "—"}
                      {art.wordCount ? ` · ${Number(art.wordCount).toLocaleString("fa-IR")} کلمه` : ""} · شناسه دنتالفای:{" "}
                      {art.dentalfyPostId || "—"}
                    </p>
                    {!hasCoverImage && (art.imageError || (art.mediaPreflight && !art.mediaPreflight.canUpload)) && (
                      <p className="text-[11px] text-amber-700 dark:text-amber-300">
                        {art.imageError || art.mediaPreflight?.message}
                      </p>
                    )}
                  </div>
                  <div className="flex flex-wrap items-center gap-2 shrink-0">
                    {!hasCoverImage && (
                      <button
                        type="button"
                        disabled={isRetryingImg}
                        onClick={() => handleRetryFeaturedImage(art.id)}
                        className="px-3 py-1.5 bg-amber-600 hover:bg-amber-700 disabled:opacity-60 text-white rounded-lg font-bold flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
                      >
                        <ImageIcon className="w-3.5 h-3.5" />
                        {isRetryingImg ? "در حال اصلاح تصویر..." : "تلاش مجدد تصویر"}
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => setPreviewArticle({ ...art, coverImage: coverImg, payload: parsedPayload })}
                      className="px-3.5 py-1.5 bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 rounded-lg font-bold cursor-pointer whitespace-nowrap"
                    >
                      پیش‌نمایش ساختار و منابع
                    </button>
                  </div>
                </div>
              );
            })
          )}
        </div>

        {previewArticle && (
          <div className="fixed inset-0 z-50 bg-slate-950/60 backdrop-blur-xs flex items-center justify-center p-4">
            <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl max-w-3xl w-full max-h-[85vh] overflow-y-auto p-6 space-y-4">
              <div className="flex items-start justify-between gap-3">
                <div>
                  <h3 className="text-base font-black">{previewArticle.title}</h3>
                  <p className="text-xs text-slate-500 mt-1">{previewArticle.payload?.summary}</p>
                </div>
                <button
                  type="button"
                  aria-label="بستن پیش‌نمایش"
                  onClick={() => setPreviewArticle(null)}
                  className="p-1 cursor-pointer"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>
              {(() => {
                const modalCover = String(previewArticle.coverImage || previewArticle.payload?.coverImage || "").trim();
                const isRetryingModalImg = busy === `retry-img-${previewArticle.id}`;
                if (modalCover) {
                  return (
                    <div className="p-3 rounded-xl bg-emerald-50/70 dark:bg-emerald-950/20 border border-emerald-200 dark:border-emerald-900 text-xs flex flex-wrap items-center justify-between gap-2">
                      <div className="min-w-0 space-y-0.5">
                        <p className="font-bold text-emerald-800 dark:text-emerald-200">تصویر شاخص متصل‌شده:</p>
                        <p dir="ltr" className="font-mono text-[11px] text-emerald-700 dark:text-emerald-300 truncate">
                          {modalCover}
                        </p>
                      </div>
                      <button
                        type="button"
                        disabled={isRetryingModalImg}
                        onClick={() => handleRetryFeaturedImage(previewArticle.id, { forceNew: true })}
                        className="px-2.5 py-1 border border-emerald-300 dark:border-emerald-800 rounded-lg text-[11px] font-bold cursor-pointer shrink-0"
                      >
                        {isRetryingModalImg ? "در حال تغییر..." : "جایگزینی تصویر"}
                      </button>
                    </div>
                  );
                }
                return (
                  <div className="p-3 rounded-xl bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-900 text-xs flex flex-wrap items-center justify-between gap-3">
                    <div className="space-y-0.5">
                      <p className="font-black text-amber-900 dark:text-amber-200 flex items-center gap-1.5">
                        <AlertTriangle className="w-4 h-4 text-amber-600" />
                        این مقاله هنوز تصویر شاخص ندارد
                      </p>
                      {(previewArticle.imageError || previewArticle.mediaPreflight?.message) && (
                        <p className="text-[11px] text-amber-800 dark:text-amber-300">
                          {previewArticle.imageError || previewArticle.mediaPreflight?.message}
                        </p>
                      )}
                    </div>
                    <button
                      type="button"
                      disabled={isRetryingModalImg}
                      onClick={() => handleRetryFeaturedImage(previewArticle.id)}
                      className="px-3 py-1.5 bg-amber-600 hover:bg-amber-700 disabled:opacity-60 text-white rounded-lg text-[11px] font-bold flex items-center gap-1.5 cursor-pointer shrink-0"
                    >
                      <ImageIcon className="w-3.5 h-3.5" />
                      {isRetryingModalImg ? "در حال اصلاح تصویر..." : "تلاش مجدد تصویر"}
                    </button>
                  </div>
                );
              })()}
              {Array.isArray(previewArticle.sectionWordCounts) && previewArticle.sectionWordCounts.length > 0 && (
                <div className="p-3 rounded-xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700 space-y-2 text-[11px]">
                  <p className="font-black text-slate-800 dark:text-slate-100">تعداد کلمات به تفکیک بخش‌های مقاله:</p>
                  <div className="flex flex-wrap gap-1.5">
                    {previewArticle.sectionWordCounts.map((sec: any, sIdx: number) => (
                      <span
                        key={sIdx}
                        className={`px-2 py-0.5 rounded-lg border tabular-nums ${
                          sec.isThin
                            ? "bg-amber-50 border-amber-200 text-amber-800 dark:bg-amber-950/30 dark:border-amber-800 dark:text-amber-300"
                            : "bg-white border-slate-200 text-slate-700 dark:bg-slate-900 dark:border-slate-700 dark:text-slate-300"
                        }`}
                      >
                        {sec.heading}: <strong>{Number(sec.wordCount || 0).toLocaleString("fa-IR")}</strong> کلمه
                      </span>
                    ))}
                  </div>
                </div>
              )}
              <div className="space-y-3 border-t border-slate-100 dark:border-slate-800 pt-4 text-xs">
                {(previewArticle.payload?.content || []).map((b: any, idx: number) => (
                  <div key={idx} className="leading-relaxed">
                    {b.type === "heading" ? (
                      <h4 className="text-sm font-black text-indigo-700 dark:text-indigo-300 mt-2">
                        {typeof b.value === "string" ? b.value : b.value?.text}
                      </h4>
                    ) : b.type === "image" ? (
                      <figure className="my-2 rounded-xl overflow-hidden border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-800/40 p-2 space-y-1.5">
                        {(() => {
                          const imgUrl = typeof b.value === "string" ? b.value : b.value?.url || "";
                          const imgAlt = typeof b.value === "object" ? b.value?.alt || previewArticle.title : previewArticle.title;
                          const imgCaption = typeof b.value === "object" ? b.value?.caption || "" : "";
                          return (
                            <>
                              {imgUrl && (
                                <img
                                  src={imgUrl}
                                  alt={imgAlt}
                                  className="w-full max-h-72 object-cover rounded-lg"
                                  loading="lazy"
                                />
                              )}
                              {(imgCaption || imgAlt) && (
                                <figcaption className="text-[11px] text-slate-500 dark:text-slate-400 px-1">
                                  {imgCaption || imgAlt}
                                </figcaption>
                              )}
                            </>
                          );
                        })()}
                      </figure>
                    ) : b.type === "list" ? (
                      <ul className="list-disc list-inside space-y-1">
                        {(b.value?.items || []).map((it: string, k: number) => (
                          <li key={k}>{it}</li>
                        ))}
                      </ul>
                    ) : b.type === "callout" || b.type === "quote" ? (
                      <blockquote className="p-3 rounded-xl bg-indigo-50/60 dark:bg-indigo-950/30 border-r-4 border-indigo-500 text-slate-700 dark:text-slate-200">
                        {typeof b.value === "string" ? b.value : b.value?.text || JSON.stringify(b.value)}
                      </blockquote>
                    ) : (
                      <p className="text-slate-700 dark:text-slate-300">
                        {typeof b.value === "string" ? b.value : b.value?.text || JSON.stringify(b.value)}
                      </p>
                    )}
                  </div>
                ))}
              </div>
              {(previewArticle.payload?.references || []).length > 0 && (
                <div className="border-t border-slate-100 dark:border-slate-800 pt-3 space-y-1.5 text-[11px]">
                  <p className="font-black">منابع علمی تاییدشده:</p>
                  {previewArticle.payload.references.map((r: any, idx: number) => (
                    <p key={idx} className="text-slate-600 dark:text-slate-400">
                      {idx + 1}. {r.title} ({r.source} {r.year}) {r.doi ? `DOI: ${r.doi}` : ""}
                    </p>
                  ))}
                </div>
              )}
            </div>
          </div>
        )}
      </div>
    );
  }

  // =========================================================================
  // SECTION 11: DUPLICATE DETECTION
  // =========================================================================
  if (mode === "duplicates") {
    return (
      <div className="space-y-6">
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-5 space-y-4">
          <h2 className="text-base font-black flex items-center gap-2">
            <FileSearch className="w-5 h-5 text-indigo-600 dark:text-indigo-400" />
            موتور تشخیص تکراری و هم‌پوشانی ۱۰ لایه (Fail-Closed Dedupe)
          </h2>
          <p className="text-xs text-slate-500">
            پیش از تولید، عنوان نرمال‌سازی‌شده، اسلاگ، اثرانگشت چندکلمه‌ای (Shingles)، کلیدواژه‌ها، شباهت کسینوسی، خلاصه، تیترها و زاویه مقاله با کل ایندکس همگام‌شده از dentalfy.ir مقایسه می‌شود.
          </p>
          <form
            onSubmit={async (e) => {
              e.preventDefault();
              const res = await autoApi("/duplicates/check", {
                method: "POST",
                body: { title: dupTestTitle, summary: dupTestSummary },
              });
              if (res.ok) setDupTestResult(res.data?.result);
              else showToast(res.error || "خطا در بررسی تشابه", "error");
            }}
            className="space-y-3"
          >
            <input
              type="text"
              required
              aria-label="عنوان آزمایشی بررسی تشابه"
              value={dupTestTitle}
              onChange={(e) => setDupTestTitle(e.target.value)}
              placeholder="عنوان مقاله آزمایشی را برای بررسی تشابه وارد کنید..."
              className="w-full px-3 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs"
            />
            <textarea
              rows={2}
              aria-label="خلاصه آزمایشی بررسی تشابه"
              value={dupTestSummary}
              onChange={(e) => setDupTestSummary(e.target.value)}
              placeholder="خلاصه یا زاویه پیشنهادی (اختیاری)..."
              className="w-full px-3 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs"
            />
            <button
              type="submit"
              className="px-4 py-2 bg-indigo-600 hover:bg-indigo-700 text-white rounded-xl text-xs font-bold cursor-pointer"
            >
              اجرای تست تشابه ۱۰ لایه
            </button>
          </form>

          {dupTestResult && (
            <div
              className={`p-4 rounded-xl border text-xs space-y-2 ${
                dupTestResult.passed
                  ? "bg-emerald-50/70 border-emerald-200 dark:bg-emerald-950/30 dark:border-emerald-800"
                  : "bg-rose-50/70 border-rose-200 dark:bg-rose-950/30 dark:border-rose-800"
              }`}
            >
              <p className="font-black">
                نتیجه: {dupTestResult.classification} (بالاترین تشابه:{" "}
                {Math.round(Number(dupTestResult.highestScore || 0) * 100)}%)
              </p>
              <p>{dupTestResult.reason}</p>
              {(dupTestResult.matches || []).slice(0, 3).map((m: any, i: number) => (
                <p key={i} className="text-[11px] opacity-85">
                  تطابق با: «{m.matchedTitle}» — امتیاز {Math.round(m.overallScore * 100)}%
                </p>
              ))}
            </div>
          )}
        </div>

        <section className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-5 space-y-3">
          <h3 className="text-sm font-black">فهرست مقالات ایندکس‌شده از دنتالفای ({articleIndex.length.toLocaleString("fa-IR")})</h3>
          {articleIndex.length === 0 ? (
            <p className="text-xs text-slate-500">
              ایندکس محلی خالی است. در بخش «نمای کلی» یا «موضوعات و دسته‌ها» گزینه همگام‌سازی با dentalfy.ir را بزنید.
            </p>
          ) : (
            <div className="divide-y divide-slate-100 dark:divide-slate-800 max-h-80 overflow-y-auto">
              {articleIndex.map((a) => (
                <div key={a.post_id} className="py-2.5 flex items-center justify-between gap-2 text-xs">
                  <span className="font-bold">{a.title}</span>
                  <span className="text-[11px] text-slate-400 shrink-0">
                    {a.category || "عمومی"} · {a.status}
                  </span>
                </div>
              ))}
            </div>
          )}
        </section>
      </div>
    );
  }

  // =========================================================================
  // SECTION 12: QUALITY CONTROL
  // =========================================================================
  if (mode === "quality") {
    return (
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-5 space-y-4">
        <div className="flex items-center justify-between gap-3">
          <div>
            <h2 className="text-base font-black flex items-center gap-2">
              <Award className="w-5 h-5 text-indigo-600 dark:text-indigo-400" />
              گزارش‌های کنترل و ارزیابی کیفیت ۸ بعدی ({qualityReports.length.toLocaleString("fa-IR")})
            </h2>
            <p className="text-xs text-slate-500 mt-0.5">
              مقالات زیر حد نصاب ({settings?.quality_threshold || 85}/۱۰۰) توسط گیت کیفیت مسدود شده و بدون ارتقای امتیاز به دنتالفای ارسال نمی‌شوند.
            </p>
          </div>
          <button
            type="button"
            onClick={loadData}
            className="px-3.5 py-2 border border-slate-200 dark:border-slate-700 rounded-xl text-xs font-bold cursor-pointer"
          >
            بروزرسانی
          </button>
        </div>

        {qualityReports.length === 0 ? (
          <EmptyState
            icon={Award}
            title="هنوز گزارش کیفیتی ثبت نشده است"
            description="پس از ارزیابی اولین مقاله در پایپلاین ۱۱ مرحله‌ای، نمرات ۸گانه دقت علمی و سئو اینجا نمایش داده می‌شود."
          />
        ) : (
          <div className="space-y-4">
            {qualityReports.map((qr) => (
              <div
                key={qr.id}
                className="p-4 border border-slate-200 dark:border-slate-800 rounded-xl bg-slate-50/40 dark:bg-slate-900/60"
              >
                <QualityBreakdownPanel qr={qr} />
              </div>
            ))}
          </div>
        )}
      </div>
    );
  }

  // =========================================================================
  // SECTION 13: RESEARCH & REFERENCES CONSOLE
  // =========================================================================
  if (mode === "research") {
    return (
      <div className="space-y-6">
        {/* Multi-source Medical Literature Search */}
        <section className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-5 space-y-4">
          <div>
            <h2 className="text-base font-black text-slate-900 dark:text-white flex items-center gap-2">
              <BookOpen className="w-5 h-5 text-indigo-600 dark:text-indigo-400" />
              موتور پژوهش علمی و رتبه‌بندی شواهد (PubMed · Europe PMC · Crossref · OpenAlex)
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
              منابع علمی به‌صورت زنده از پایگاه‌های معتبر پزشکی دریافت و بر اساس سطح شواهد بالینی رتبه‌بندی می‌شوند (متون خارجی از فیلتر ضد Prompt-Injection عبور می‌کنند).
            </p>
          </div>

          <form
            onSubmit={async (e) => {
              e.preventDefault();
              setBusy("search-research");
              const res = await autoApi("/research/search", {
                method: "POST",
                body: { query: researchQuery },
              });
              setBusy("");
              if (res.ok) {
                setResearchData(res.data?.research || null);
              } else {
                showToast(res.error || "خطا در جستجوی علمی", "error");
              }
            }}
            className="flex flex-col sm:flex-row gap-2.5"
          >
            <input
              type="text"
              dir="ltr"
              required
              aria-label="عبارت جستجوی انگلیسی پزشکی"
              value={researchQuery}
              onChange={(e) => setResearchQuery(e.target.value)}
              placeholder="e.g. ceramic veneer bonding protocol dentin"
              className="flex-1 px-3.5 py-2.5 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs font-mono"
            />
            <button
              type="submit"
              disabled={busy === "search-research"}
              className="px-5 py-2.5 bg-indigo-600 hover:bg-indigo-700 text-white rounded-xl text-xs font-bold flex items-center justify-center gap-1.5 cursor-pointer whitespace-nowrap"
            >
              <Search className="w-4 h-4" />
              {busy === "search-research" ? "در حال جستجو..." : "جستجو در ۴ پایگاه علمی"}
            </button>
          </form>

          {researchData && (
            <div className="space-y-3 pt-2">
              <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-500">
                <span>
                  پایگاه‌های بررسی‌شده: {(researchData.sourcesQueried || []).join(" · ")}
                  {(researchData.sourcesUnavailable || []).length > 0
                    ? ` (ناموفق: ${researchData.sourcesUnavailable.join(", ")})`
                    : ""}
                </span>
                <span className="font-bold text-slate-700 dark:text-slate-300 tabular-nums">
                  {(researchData.references || []).length.toLocaleString("fa-IR")} منبع تاییدشده
                </span>
              </div>

              {researchData.hasConflictingEvidence && (
                <div className="p-3 rounded-xl bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800 text-xs text-amber-800 dark:text-amber-300">
                  <AlertTriangle className="w-4 h-4 inline ml-1" />
                  {researchData.conflictSummary}
                </div>
              )}

              {(researchData.references || []).length === 0 ? (
                <p className="text-xs text-slate-500 py-4 text-center">منبع مرتبطی یافت نشد.</p>
              ) : (
                <div className="divide-y divide-slate-100 dark:divide-slate-800">
                  {researchData.references.map((ref: any, idx: number) => (
                    <div key={idx} className="py-3 space-y-1 text-xs">
                      <div className="flex items-start justify-between gap-3">
                        <p dir="ltr" className="font-bold text-slate-900 dark:text-white text-left">
                          {ref.title}
                        </p>
                        <span className="px-2 py-0.5 rounded bg-indigo-50 dark:bg-indigo-950/50 text-indigo-700 dark:text-indigo-300 text-[10px] font-black tabular-nums shrink-0">
                          Evidence {ref.evidenceRank}/100
                        </span>
                      </div>
                      <p dir="ltr" className="text-[11px] text-slate-500 text-left">
                        {ref.authors} · {ref.journal} ({ref.year || "n.d."}) · {ref.studyType} · [{ref.sourceProvider}]
                      </p>
                      {ref.abstractSnippet && (
                        <p dir="ltr" className="text-[11px] text-slate-600 dark:text-slate-400 text-left leading-relaxed">
                          {ref.abstractSnippet}
                        </p>
                      )}
                      <div className="flex flex-wrap gap-3 text-[11px]" dir="ltr">
                        {ref.doi && <span className="font-mono text-slate-500">DOI: {ref.doi}</span>}
                        {ref.pmid && <span className="font-mono text-slate-500">PMID: {ref.pmid}</span>}
                        <a
                          href={ref.url}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="text-indigo-600 dark:text-indigo-400 hover:underline inline-flex items-center gap-1"
                        >
                          Open Source <ExternalLink className="w-3 h-3" />
                        </a>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </section>

        {/* Citation DOI/PMID Verifier */}
        <section className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-5 space-y-4">
          <h3 className="text-sm font-black">راستی‌آزمایی تکی شناسه DOI یا PMID</h3>
          <form
            onSubmit={async (e) => {
              e.preventDefault();
              setBusy("verify-id");
              const res = await autoApi("/research/verify-id", {
                method: "POST",
                body: { doi: verifyDoi.trim() || undefined, pmid: verifyPmid.trim() || undefined },
              });
              setBusy("");
              if (res.ok) setVerifyIdResult(res.data?.verification);
              else showToast(res.error || "خطا در راستی‌آزمایی", "error");
            }}
            className="grid grid-cols-1 md:grid-cols-3 gap-3 items-end"
          >
            <div className="space-y-1">
              <label htmlFor="res-doi" className="text-xs font-bold block">
                شناسه DOI
              </label>
              <input
                id="res-doi"
                type="text"
                dir="ltr"
                value={verifyDoi}
                onChange={(e) => setVerifyDoi(e.target.value)}
                placeholder="10.1016/j.jdent.2023...."
                className="w-full px-3 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs font-mono"
              />
            </div>
            <div className="space-y-1">
              <label htmlFor="res-pmid" className="text-xs font-bold block">
                یا شناسه PMID
              </label>
              <input
                id="res-pmid"
                type="text"
                dir="ltr"
                value={verifyPmid}
                onChange={(e) => setVerifyPmid(e.target.value)}
                placeholder="38123456"
                className="w-full px-3 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs font-mono"
              />
            </div>
            <button
              type="submit"
              disabled={busy === "verify-id"}
              className="py-2 px-4 bg-slate-900 dark:bg-indigo-600 text-white rounded-xl text-xs font-bold cursor-pointer whitespace-nowrap"
            >
              {busy === "verify-id" ? "در حال بررسی..." : "استعلام واقعی DOI/PMID"}
            </button>
          </form>

          {verifyIdResult && (
            <div
              className={`p-3.5 rounded-xl border text-xs ${
                verifyIdResult.verified
                  ? "bg-emerald-50 border-emerald-200 text-emerald-800 dark:bg-emerald-950/30 dark:border-emerald-800 dark:text-emerald-300"
                  : "bg-rose-50 border-rose-200 text-rose-800 dark:bg-rose-950/30 dark:border-rose-800 dark:text-rose-300"
              }`}
            >
              {verifyIdResult.verified ? (
                <p>
                  <strong>تایید شد:</strong> <span dir="ltr">{verifyIdResult.resolvedTitle}</span>
                </p>
              ) : (
                <p>
                  <strong>تایید نشد:</strong> {verifyIdResult.error}
                </p>
              )}
            </div>
          )}
        </section>
      </div>
    );
  }

  // =========================================================================
  // SECTION 14: FAILED JOBS, QUEUE & RETRY MANAGEMENT
  // =========================================================================
  if (mode === "queue") {
    const FAILED_OR_ATTENTION_STATUSES = [
      "failed",
      "needs_review",
      "waiting_for_provider",
      "failed_quality_threshold",
      "submission_pending_verification",
      "submission_verification_failed",
      "submission_failed",
      "paused",
    ];
    const filteredJobs = jobs.filter((j) => {
      if (queueFilter === "failed") {
        return FAILED_OR_ATTENTION_STATUSES.includes(j.status) || Boolean(j.isStalled);
      }
      if (queueFilter === "active") {
        return !["completed", "submitted", "cancelled", ...FAILED_OR_ATTENTION_STATUSES].includes(j.status);
      }
      if (queueFilter === "completed") {
        return ["completed", "submitted"].includes(j.status);
      }
      return true;
    });

    return (
      <div className="space-y-6">
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div>
            <h2 className="text-base font-black flex items-center gap-2">
              <ListChecks className="w-5 h-5 text-indigo-600 dark:text-indigo-400" />
              مدیریت صف، کارهای ناموفق و بازیابی خودکار ({filteredJobs.length.toLocaleString("fa-IR")})
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              هر کار دارای Checkpoint پایدار و Heartbeat زنده در D1 است و در صورت توقف بدون تکرار مراحل قبلی از سر گرفته می‌شود.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={busy === "recover-waiting"}
              onClick={async () => {
                setBusy("recover-waiting");
                const [stalledRes, maintRes] = await Promise.all([
                  autoApi("/jobs/recover-stalled", { method: "POST", body: { autoResume: true } }),
                  autoApi("/ai/maintenance/run", { method: "POST", body: { force: true } }),
                ]);
                setBusy("");
                if (stalledRes.ok || maintRes.ok) {
                  const stalledCount = stalledRes.data?.stalled?.recoveredCount || 0;
                  const waitingCount = maintRes.data?.recovery?.waitingJobsResumed || 0;
                  showToast(
                    `بررسی بازیابی انجام شد: ${stalledCount} کار متوقف و ${waitingCount} کار منتظر از Checkpoint از سر گرفته شد.`,
                    "success"
                  );
                  await loadData();
                  await onRefreshOverview();
                } else {
                  showToast(stalledRes.error || maintRes.error || "خطا در بازیابی کارها", "error");
                }
              }}
              className="px-3.5 py-2 bg-indigo-600 hover:bg-indigo-700 text-white rounded-xl text-xs font-bold flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
            >
              <RotateCcw className="w-3.5 h-3.5" />
              {busy === "recover-waiting" ? "در حال بازیابی..." : "بازیابی کارهای منتظر و متوقف"}
            </button>
            <button
              type="button"
              disabled={busy === "purge-old"}
              onClick={async () => {
                if (!window.confirm("آیا از پاکسازی و حذف صف‌ها و کارهای قدیمی، تکمیل‌شده و ناموفق از دیتابیس اطمینان دارید؟")) {
                  return;
                }
                setBusy("purge-old");
                const res = await autoApi("/jobs/purge-old", { method: "POST" });
                setBusy("");
                if (res.ok) {
                  showToast(`صف‌ها و کارهای قدیمی با موفقیت پاکسازی شدند (${res.data?.purgedCount || 0} کار حذف شد).`, "success");
                  await loadData();
                  await onRefreshOverview();
                } else {
                  showToast(res.error || "خطا در پاکسازی کارهای قدیمی", "error");
                }
              }}
              className="px-3.5 py-2 bg-rose-600 hover:bg-rose-700 text-white rounded-xl text-xs font-bold flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
            >
              <Trash2 className="w-3.5 h-3.5" />
              {busy === "purge-old" ? "در حال پاکسازی..." : "پاکسازی کارهای قدیمی و خاتمه‌یافته"}
            </button>
            <button
              type="button"
              onClick={loadData}
              className="px-3.5 py-2 border border-slate-200 dark:border-slate-700 rounded-xl text-xs font-bold flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
            >
              <RefreshCw className="w-4 h-4" />
              بروزرسانی صف
            </button>
          </div>
        </div>

        {/* Status Filter Bar */}
        <div className="flex flex-wrap gap-2">
          {[
            { id: "all", label: `همه کارها (${jobs.length})` },
            {
              id: "failed",
              label: `ناموفق / متوقف / نیازمند بررسی (${
                jobs.filter(
                  (j) => FAILED_OR_ATTENTION_STATUSES.includes(j.status) || Boolean(j.isStalled)
                ).length
              })`,
            },
            {
              id: "active",
              label: "در حال اجرا",
            },
            {
              id: "completed",
              label: "تکمیل‌شده",
            },
          ].map((tab) => (
            <button
              key={tab.id}
              type="button"
              onClick={() => setQueueFilter(tab.id as any)}
              className={`px-3.5 py-1.5 rounded-xl text-xs font-bold cursor-pointer transition-colors ${
                queueFilter === tab.id
                  ? "bg-indigo-600 text-white"
                  : "bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-slate-600 dark:text-slate-300"
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>

        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl overflow-hidden">
          {filteredJobs.length === 0 ? (
            <div className="p-8">
              <EmptyState
                icon={ListChecks}
                title="موردی با این فیلتر یافت نشد"
                description="برای شروع تولید جدید به بخش «تولید دستی مقاله» بروید یا زمان‌بندی را فعال کنید."
              />
            </div>
          ) : (
            <div className="divide-y divide-slate-100 dark:divide-slate-800">
              {filteredJobs.map((j) => {
                const st = JOB_STATUS_LABELS[j.status] || { label: j.status, tone: "slate" };
                const canControl = !["completed", "submitted", "cancelled"].includes(j.status);
                const canRetryCheckpoint =
                  [
                    "paused",
                    "failed",
                    "needs_review",
                    "waiting_for_provider",
                    "failed_quality_threshold",
                    "submission_pending_verification",
                    "submission_verification_failed",
                    "submission_failed",
                    "queued",
                  ].includes(j.status) || Boolean(j.isStalled);
                const canVerifySubmission = Boolean(
                  j.dentalfy_post_id ||
                    ["submission_pending_verification", "submission_verification_failed", "completed", "submitted"].includes(j.status)
                );
                const verMeta = j.submission_verification_status
                  ? SUBMISSION_VERIFICATION_LABELS[j.submission_verification_status] || {
                      label: j.submission_verification_status,
                      tone: "slate",
                    }
                  : null;
                const activeExecLabel = j.activeStep
                  ? j.activeStep.provider_id
                    ? `${j.activeStep.provider_id} / ${j.activeStep.model_id}`
                    : STEP_EXECUTION_TYPE_LABELS[j.activeStep.execution_type] || j.activeStep.execution_type
                  : null;
                const hasCoverImage = Boolean(j.coverImage);
                const needsImageRetry =
                  !hasCoverImage &&
                  (Boolean(j.dentalfy_post_id) ||
                    ["failed", "not_found"].includes(j.imageStatus || "") ||
                    ["completed", "submitted", "submission_failed", "submission_verification_failed"].includes(j.status));
                const isRetryingRowImg = busy === `retry-img-${j.id}`;
                const canRetryExpansion = [
                  "needs_review",
                  "failed_quality_threshold",
                  "failed",
                  "submission_failed",
                ].includes(j.status);
                const expansionRetryCount = Number(j.expansionRetryCount ?? j.expansion_retry_count ?? 0);
                const termFlagsCount = Array.isArray(j.terminologyFlags) ? j.terminologyFlags.length : 0;
                return (
                  <div key={j.id} className="p-4 flex flex-col lg:flex-row lg:items-center justify-between gap-4 text-xs">
                    <div className="space-y-1 min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-black text-slate-900 dark:text-white truncate">
                          {j.title || j.requested_topic || "تولید خودکار موضوع"}
                        </span>
                        <span
                          className={`px-2 py-0.5 rounded text-[11px] font-bold ${
                            st.tone === "emerald"
                              ? "bg-emerald-50 text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-300"
                              : st.tone === "indigo"
                              ? "bg-indigo-50 text-indigo-700 dark:bg-indigo-950/40 dark:text-indigo-300"
                              : st.tone === "rose"
                              ? "bg-rose-50 text-rose-700 dark:bg-rose-950/40 dark:text-rose-300"
                              : st.tone === "amber"
                              ? "bg-amber-50 text-amber-700 dark:bg-amber-950/40 dark:text-amber-300"
                              : "bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-300"
                          }`}
                        >
                          {j.waitingForContinuation ? "در انتظار ادامه خودکار مرحله بعدی" : st.label}
                        </span>
                        {j.isIndependentReview === true && (
                          <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-emerald-50 text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-300">
                            بازبینی مستقل
                          </span>
                        )}
                        {j.isIndependentReview === false && (
                          <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-amber-100 text-amber-800 dark:bg-amber-950/50 dark:text-amber-300">
                            بازبینی با همان مدل
                          </span>
                        )}
                        {expansionRetryCount > 0 && (
                          <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-indigo-50 text-indigo-700 dark:bg-indigo-950/40 dark:text-indigo-300 tabular-nums">
                            تلاش بسط: {expansionRetryCount.toLocaleString("fa-IR")}
                          </span>
                        )}
                        {termFlagsCount > 0 && (
                          <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-amber-50 text-amber-800 dark:bg-amber-950/40 dark:text-amber-300 tabular-nums">
                            هشدار واژگان ({termFlagsCount.toLocaleString("fa-IR")})
                          </span>
                        )}
                        {verMeta && (
                          <span
                            className={`px-2 py-0.5 rounded text-[10px] font-bold ${
                              verMeta.tone === "emerald"
                                ? "bg-emerald-100 text-emerald-800 dark:bg-emerald-950/50 dark:text-emerald-300"
                                : verMeta.tone === "amber"
                                ? "bg-amber-100 text-amber-800 dark:bg-amber-950/50 dark:text-amber-300"
                                : verMeta.tone === "rose"
                                ? "bg-rose-100 text-rose-800 dark:bg-rose-950/50 dark:text-rose-300"
                                : "bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-300"
                            }`}
                          >
                            {verMeta.label}
                          </span>
                        )}
                        {needsImageRetry && (
                          <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-amber-100 text-amber-900 dark:bg-amber-950/50 dark:text-amber-300 border border-amber-200 dark:border-amber-800 inline-flex items-center gap-1">
                            <AlertTriangle className="w-3 h-3" />
                            {j.imageStatus === "failed" || j.imageStatus === "not_found"
                              ? "هشدار: خطای تصویر شاخص"
                              : "هشدار: مقاله بدون تصویر"}
                          </span>
                        )}
                        {Number(j.inlineImagesCount || 0) > 0 && (
                          <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-indigo-50 text-indigo-700 dark:bg-indigo-950/40 dark:text-indigo-300 tabular-nums">
                            {Number(j.inlineImagesCount).toLocaleString("fa-IR")} تصویر داخلی
                          </span>
                        )}
                        {j.status === "paused" && j.pause_reason === "manual" && (
                          <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-slate-200 text-slate-700 dark:bg-slate-800 dark:text-slate-300">
                            توقف دستی
                          </span>
                        )}
                        {j.last_error_code === "SUBMISSION_VALIDATION_FAILED" && (
                          <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-rose-100 text-rose-700 dark:bg-rose-950/50 dark:text-rose-300">
                            خطای اعتبارسنجی بلوک محتوا
                          </span>
                        )}
                        {j.isStalled && (
                          <span className="px-2 py-0.5 rounded text-[11px] font-bold bg-amber-100 text-amber-800 dark:bg-amber-950/50 dark:text-amber-300 flex items-center gap-1">
                            <AlertTriangle className="w-3 h-3" />
                            متوقف‌شده (Stalled)
                          </span>
                        )}
                      </div>
                      <p className="text-[11px] text-slate-500 tabular-nums">
                        دسته: {j.category_name || "خودکار"} · مرحله فعلی: {j.current_stage || "—"}
                        {activeExecLabel && !j.isStalled ? ` · اجرا: ${activeExecLabel}` : ""} · کیفیت:{" "}
                        {j.quality_score !== null && j.quality_score !== undefined ? `${j.quality_score}/100` : "—"}
                        {j.word_count ? ` · ${Number(j.word_count).toLocaleString("fa-IR")} کلمه` : ""}
                        {j.dentalfy_post_id ? ` · شناسه دنتالفای: ${j.dentalfy_post_id}` : ""}
                        {j.remote_post_status ? ` (${j.remote_post_status})` : ""} ·{" "}
                        {j.created_at ? new Date(j.created_at).toLocaleString("fa-IR") : ""}
                      </p>
                      {j.continuationEntry && j.status === "queued" && (
                        <p className="text-[11px] text-indigo-700 dark:text-indigo-300">
                          صف ادامه خودکار: مرحله {j.continuationEntry.step_name} ({j.continuationEntry.status} · تلاش {j.continuationEntry.attempts ?? 0})
                        </p>
                      )}
                      {j.isStalled && (
                        <p className="text-[11px] text-amber-700 dark:text-amber-300">
                          اجرای این مرحله بدون ضربان قلب فعال متوقف شده است (Lease منقضی). ({j.stalledReason})
                        </p>
                      )}
                      {needsImageRetry && (j.imageError || (j.mediaPreflight && !j.mediaPreflight.canUpload)) && !j.error_summary && (
                        <p className="text-[11px] text-amber-700 dark:text-amber-300">
                          تصویر شاخص: {j.imageError || j.mediaPreflight?.message}
                        </p>
                      )}
                      {j.needs_review_reason && (
                        <p className="text-[11px] text-amber-700 dark:text-amber-300 font-semibold">
                          دلیل بررسی انسانی: {j.needs_review_reason}
                        </p>
                      )}
                      {j.error_summary && (
                        <p className="text-[11px] text-rose-600 dark:text-rose-400">
                          {j.error_summary}
                          {(j.submission_endpoint || j.submission_http_status || j.last_error_code) && (
                            <span dir="ltr" className="font-mono text-[10px] mr-1.5 opacity-85">
                              ({[
                                j.last_error_code,
                                j.submission_endpoint,
                                j.submission_http_status ? `HTTP ${j.submission_http_status}` : null,
                              ]
                                .filter(Boolean)
                                .join(" · ")})
                            </span>
                          )}
                        </p>
                      )}
                    </div>

                    <div className="flex flex-wrap items-center gap-2 shrink-0">
                      <button
                        type="button"
                        onClick={() => openJobInspector(j.id)}
                        className="px-3 py-1.5 bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 rounded-lg text-[11px] font-bold flex items-center gap-1 cursor-pointer"
                      >
                        <Eye className="w-3.5 h-3.5" />
                        جزئیات مراحل
                      </button>
                      {needsImageRetry && (
                        <button
                          type="button"
                          disabled={isRetryingRowImg}
                          onClick={() => handleRetryFeaturedImage(j.id)}
                          className="px-2.5 py-1.5 bg-amber-600 hover:bg-amber-700 disabled:opacity-60 text-white rounded-lg text-[11px] font-bold flex items-center gap-1 cursor-pointer"
                        >
                          <ImageIcon className="w-3.5 h-3.5" />
                          {isRetryingRowImg ? "در حال اصلاح تصویر..." : "تلاش مجدد تصویر"}
                        </button>
                      )}
                      {canVerifySubmission && (
                        <button
                          type="button"
                          onClick={async () => {
                            const r = await autoApi(`/jobs/${encodeURIComponent(j.id)}/verify-submission`, {
                              method: "POST",
                            });
                            if (r.ok) {
                              showToast(r.data?.message || "وضعیت ارسال بررسی شد.", r.data?.status === "completed" ? "success" : "info");
                            } else {
                              showToast(r.error || "خطا در بررسی وجود مقاله", "error");
                            }
                            await loadData();
                          }}
                          className="px-2.5 py-1.5 bg-emerald-50 hover:bg-emerald-100 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800 rounded-lg text-[11px] font-bold flex items-center gap-1 cursor-pointer"
                        >
                          <ShieldCheck className="w-3.5 h-3.5" />
                          تایید دنتالفای
                        </button>
                      )}
                      {canControl && j.status !== "paused" && (
                        <button
                          type="button"
                          onClick={async () => {
                            await autoApi(`/jobs/${encodeURIComponent(j.id)}/pause`, { method: "POST" });
                            await loadData();
                          }}
                          className="px-2.5 py-1.5 border border-slate-200 dark:border-slate-700 rounded-lg text-[11px] font-bold cursor-pointer"
                        >
                          <Pause className="w-3.5 h-3.5 inline ml-1" />
                          مکث
                        </button>
                      )}
                      {canRetryCheckpoint && (
                        <button
                          type="button"
                          onClick={async () => {
                            const r = await autoApi(`/jobs/${encodeURIComponent(j.id)}/retry`, {
                              method: "POST",
                              body: { waitForCompletion: false, force: Boolean(j.isStalled) },
                            });
                            if (r.ok) {
                              showToast("اجرا از آخرین Checkpoint از سر گرفته شد.", "info");
                            } else {
                              showToast(r.error || "امکان تلاش مجدد وجود نداشت", "error");
                            }
                            await loadData();
                          }}
                          className="px-2.5 py-1.5 bg-indigo-600 text-white rounded-lg text-[11px] font-bold cursor-pointer"
                        >
                          <RotateCcw className="w-3.5 h-3.5 inline ml-1" />
                          تلاش مجدد از Checkpoint
                        </button>
                      )}
                      {canRetryExpansion && (
                        <button
                          type="button"
                          disabled={busy === `retry-exp-${j.id}`}
                          onClick={() => void handleRetryExpansion(j.id)}
                          className="px-2.5 py-1.5 bg-emerald-600 hover:bg-emerald-700 disabled:opacity-60 text-white rounded-lg text-[11px] font-bold cursor-pointer whitespace-nowrap"
                        >
                          <Sparkles className="w-3.5 h-3.5 inline ml-1" />
                          {busy === `retry-exp-${j.id}` ? "در حال ارسال..." : "تلاش مجدد با بسط محتوا"}
                        </button>
                      )}
                      {canControl && (
                        <button
                          type="button"
                          onClick={async () => {
                            await autoApi(`/jobs/${encodeURIComponent(j.id)}/cancel`, { method: "POST" });
                            await loadData();
                          }}
                          className="px-2.5 py-1.5 text-rose-600 border border-rose-200 rounded-lg text-[11px] font-bold cursor-pointer"
                        >
                          لغو
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* Job Step Inspector Modal */}
        {selectedJobDetail && (
          <div className="fixed inset-0 z-50 bg-slate-950/60 backdrop-blur-xs flex items-center justify-center p-4">
            <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl max-w-3xl w-full max-h-[85vh] overflow-y-auto p-6 space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <h3 className="text-sm font-black">گزارش مراحل و شفافیت کار: {selectedJobDetail.job?.id}</h3>
                  {Number(selectedJobDetail.job?.expansionRetryCount || 0) > 0 && (
                    <span className="px-2 py-0.5 rounded bg-indigo-50 text-indigo-700 dark:bg-indigo-950/40 dark:text-indigo-300 text-[10px] font-bold tabular-nums">
                      تلاش بسط مجدد: {Number(selectedJobDetail.job.expansionRetryCount).toLocaleString("fa-IR")}
                    </span>
                  )}
                </div>
                <div className="flex items-center gap-2">
                  {["needs_review", "failed_quality_threshold", "failed", "submission_failed"].includes(
                    selectedJobDetail.job?.status || ""
                  ) && (
                    <button
                      type="button"
                      disabled={busy === `retry-exp-${selectedJobDetail.job?.id}`}
                      onClick={() => void handleRetryExpansion(selectedJobDetail.job.id)}
                      className="px-2.5 py-1 bg-emerald-600 hover:bg-emerald-700 disabled:opacity-60 text-white rounded-lg text-[11px] font-bold flex items-center gap-1 cursor-pointer whitespace-nowrap"
                    >
                      <Sparkles className="w-3.5 h-3.5" />
                      {busy === `retry-exp-${selectedJobDetail.job?.id}` ? "در حال ارسال..." : "تلاش مجدد با بسط محتوا"}
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => openJobInspector(selectedJobDetail.job?.id)}
                    className="p-1 text-slate-400 hover:text-indigo-600 cursor-pointer"
                    title="بروزرسانی وضعیت زنده"
                  >
                    <RefreshCw className="w-4 h-4" />
                  </button>
                  <button
                    type="button"
                    aria-label="بستن جزئیات کار"
                    onClick={() => setSelectedJobDetail(null)}
                    className="p-1 text-slate-400 hover:text-slate-600 cursor-pointer"
                  >
                    <X className="w-5 h-5" />
                  </button>
                </div>
              </div>

              {(selectedJobDetail.job?.waitingForContinuation ||
                selectedJobDetail.job?.last_error_code ||
                selectedJobDetail.job?.pause_reason) && (
                <div className="p-3 rounded-xl bg-slate-50 dark:bg-slate-800/70 border border-slate-200 dark:border-slate-700 text-[11px] flex flex-wrap gap-3">
                  {selectedJobDetail.job?.waitingForContinuation && (
                    <span className="font-bold text-indigo-700 dark:text-indigo-300">
                      در صف ادامه خودکار به مرحله: {selectedJobDetail.job.current_stage}
                    </span>
                  )}
                  {selectedJobDetail.job?.pause_reason && (
                    <span className="font-bold text-slate-700 dark:text-slate-300">
                      دلیل توقف: {selectedJobDetail.job.pause_reason}
                    </span>
                  )}
                  {selectedJobDetail.job?.last_error_code && (
                    <span dir="ltr" className="font-mono text-rose-600 dark:text-rose-400">
                      error_code: {selectedJobDetail.job.last_error_code}
                    </span>
                  )}
                </div>
              )}

              {selectedJobDetail.job?.isStalled && (
                <div className="p-3.5 rounded-xl bg-amber-50 dark:bg-amber-950/40 border border-amber-300 dark:border-amber-800 text-xs flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                  <div className="space-y-1 text-amber-900 dark:text-amber-200">
                    <p className="font-black flex items-center gap-1.5">
                      <AlertTriangle className="w-4 h-4 text-amber-600" />
                      اجرای این مرحله متوقف (Stalled) شده است — Lease و Heartbeat فعال نیستند.
                    </p>
                    <p className="text-[11px]">{selectedJobDetail.job.stalledReason}</p>
                  </div>
                  <button
                    type="button"
                    onClick={async () => {
                      const r = await autoApi(`/jobs/${encodeURIComponent(selectedJobDetail.job.id)}/retry`, {
                        method: "POST",
                        body: { waitForCompletion: false, force: true },
                      });
                      if (r.ok) {
                        showToast("اجرا از آخرین Checkpoint از سر گرفته شد.", "info");
                        await openJobInspector(selectedJobDetail.job.id);
                        await loadData();
                      } else {
                        showToast(r.error || "خطا در بازیابی کار", "error");
                      }
                    }}
                    className="px-3 py-1.5 bg-indigo-600 text-white rounded-lg text-[11px] font-bold shrink-0 cursor-pointer"
                  >
                    <RotateCcw className="w-3.5 h-3.5 inline ml-1" />
                    تلاش مجدد از Checkpoint
                  </button>
                </div>
              )}

              {(selectedJobDetail.job?.submission_verification_status ||
                selectedJobDetail.job?.dentalfy_post_id ||
                selectedJobDetail.job?.submission_endpoint ||
                selectedJobDetail.job?.submission_error_details ||
                selectedJobDetail.job?.status === "submission_failed" ||
                (selectedJobDetail.submissionAttempts || []).length > 0) && (
                <div className="p-3.5 rounded-xl bg-slate-50 dark:bg-slate-800/70 border border-slate-200 dark:border-slate-700 text-xs space-y-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-black text-slate-800 dark:text-slate-100">
                      شواهد ارسال و تایید مستقل دنتالفای
                    </span>
                    <button
                      type="button"
                      onClick={async () => {
                        const r = await autoApi(`/jobs/${encodeURIComponent(selectedJobDetail.job.id)}/verify-submission`, {
                          method: "POST",
                        });
                        if (r.ok) {
                          showToast(r.data?.message || "بررسی انجام شد.", r.data?.status === "completed" ? "success" : "info");
                          await openJobInspector(selectedJobDetail.job.id);
                          await loadData();
                        } else {
                          showToast(r.error || "خطا در بررسی", "error");
                        }
                      }}
                      className="px-2.5 py-1 bg-emerald-600 hover:bg-emerald-700 text-white rounded-lg text-[11px] font-bold flex items-center gap-1 cursor-pointer"
                    >
                      <ShieldCheck className="w-3.5 h-3.5" />
                      بررسی مجدد وجود در دنتالفای
                    </button>
                  </div>
                  <div className="flex flex-wrap gap-3 text-[11px] text-slate-600 dark:text-slate-300 tabular-nums">
                    {selectedJobDetail.job?.dentalfy_post_id && (
                      <span dir="ltr" className="font-mono">post_id: {selectedJobDetail.job.dentalfy_post_id}</span>
                    )}
                    {selectedJobDetail.job?.submission_endpoint && (
                      <span dir="ltr" className="font-mono">endpoint: {selectedJobDetail.job.submission_endpoint}</span>
                    )}
                    {selectedJobDetail.job?.submission_http_status && (
                      <span dir="ltr" className="font-mono">http: {selectedJobDetail.job.submission_http_status}</span>
                    )}
                    {selectedJobDetail.job?.remote_post_status && (
                      <span>وضعیت ریموت: {selectedJobDetail.job.remote_post_status}</span>
                    )}
                    {selectedJobDetail.job?.submission_verified_at && (
                      <span>زمان تایید: {new Date(selectedJobDetail.job.submission_verified_at).toLocaleString("fa-IR")}</span>
                    )}
                  </div>
                  {selectedJobDetail.job?.submission_error_details && (
                    <p className="text-[11px] text-rose-700 dark:text-rose-300 bg-rose-50/80 dark:bg-rose-950/30 border border-rose-200 dark:border-rose-900 rounded-lg px-2.5 py-1.5">
                      جزئیات خطای ارسال: {selectedJobDetail.job.submission_error_details}
                    </p>
                  )}
                  {(selectedJobDetail.submissionAttempts || []).length > 0 && (
                    <div className="space-y-1.5 pt-1 border-t border-slate-200 dark:border-slate-700">
                      {selectedJobDetail.submissionAttempts.slice(0, 5).map((att: any) => (
                        <div key={att.id} className="space-y-0.5">
                          <p dir="ltr" className="text-[11px] font-mono text-slate-600 dark:text-slate-300">
                            #{att.attempt_number} · {att.verification_status}
                            {att.auth_mode ? ` · ${att.auth_mode}` : ""}
                            {att.endpoint ? ` · ${att.endpoint}` : " · —"}
                            {` · HTTP ${att.http_status ?? "—"}`}
                            {att.duration_ms ? ` · ${att.duration_ms}ms` : ""}
                            {` · post=${att.remote_post_id || "—"}`}
                          </p>
                          {(att.error_code || att.error_message) && (
                            <p className="text-[10px] text-rose-600 dark:text-rose-400">
                              {att.error_code ? `[${att.error_code}] ` : ""}
                              {att.error_message || ""}
                            </p>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}

              {(selectedJobDetail.job?.imageWorkflow ||
                selectedJobDetail.job?.dentalfy_post_id ||
                selectedJobDetail.job?.imageDiagnostics?.length > 0 ||
                selectedJobDetail.job?.mediaPreflight ||
                !selectedJobDetail.job?.coverImage) &&
                (() => {
                  const iw = selectedJobDetail.job?.imageWorkflow;
                  const attachedCover = String(selectedJobDetail.job?.coverImage || "").trim();
                  const hasAttachedImage = Boolean(attachedCover);
                  const isRetryingDetailImg = busy === `retry-img-${selectedJobDetail.job.id}`;
                  const iwStatus = iw?.status || (hasAttachedImage ? "uploaded" : "missing");
                  const detailPreflight = selectedJobDetail.job?.mediaPreflight || iw?.preflight || null;
                  const providerDiagnostics: any[] = Array.isArray(selectedJobDetail.job?.imageDiagnostics)
                    ? selectedJobDetail.job.imageDiagnostics
                    : Array.isArray(iw?.providerDiagnostics)
                    ? iw.providerDiagnostics
                    : [];
                  const inlineCount = Number(selectedJobDetail.job?.inlineImagesCount || 0);
                  return (
                    <div className="p-3.5 rounded-xl bg-slate-50 dark:bg-slate-800/70 border border-slate-200 dark:border-slate-700 text-xs space-y-2.5">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-black text-slate-800 dark:text-slate-100 flex items-center gap-1.5">
                            <ImageIcon className="w-4 h-4 text-indigo-600 dark:text-indigo-400" />
                            وضعیت تصویر شاخص و تصاویر داخل متن
                          </span>
                          <span className="px-2 py-0.5 rounded bg-indigo-50 text-indigo-700 dark:bg-indigo-950/40 dark:text-indigo-300 text-[10px] font-bold tabular-nums">
                            تصاویر داخلی: {inlineCount.toLocaleString("fa-IR")}
                          </span>
                        </div>
                        <div className="flex flex-wrap items-center gap-2">
                          <span
                            className={`px-2 py-0.5 rounded text-[10px] font-bold ${
                              hasAttachedImage && (iwStatus === "uploaded" || iwStatus === "reused_existing")
                                ? "bg-emerald-50 text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-300"
                                : iwStatus === "disabled" && !selectedJobDetail.job?.dentalfy_post_id
                                ? "bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-400"
                                : "bg-amber-100 text-amber-900 dark:bg-amber-950/50 dark:text-amber-300"
                            }`}
                          >
                            {hasAttachedImage
                              ? iwStatus === "reused_existing"
                                ? "استفاده مجدد و متصل به مقاله"
                                : "آپلود و متصل به مقاله"
                              : iwStatus === "uploaded" || iwStatus === "reused_existing"
                              ? "آپلود شده (در انتظار اتصال به مقاله)"
                              : iwStatus === "disabled"
                              ? "بدون تصویر / غیرفعال"
                              : iwStatus === "not_found"
                              ? "تصویر مناسب یافت نشد"
                              : iwStatus === "missing"
                              ? "هشدار: بدون تصویر شاخص"
                              : "خطا در تهیه/آپلود تصویر"}
                          </span>
                          <button
                            type="button"
                            disabled={isRetryingDetailImg}
                            onClick={() =>
                              handleRetryFeaturedImage(selectedJobDetail.job.id, {
                                forceNew: hasAttachedImage,
                              })
                            }
                            className={`px-2.5 py-1 rounded-lg text-[11px] font-bold flex items-center gap-1 cursor-pointer disabled:opacity-60 ${
                              hasAttachedImage
                                ? "border border-slate-300 dark:border-slate-600 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800"
                                : "bg-amber-600 hover:bg-amber-700 text-white"
                            }`}
                          >
                            <RotateCcw className="w-3 h-3" />
                            {isRetryingDetailImg
                              ? "در حال پردازش..."
                              : hasAttachedImage
                              ? "جایگزینی تصویر شاخص"
                              : "تلاش مجدد تصویر"}
                          </button>
                        </div>
                      </div>

                      {detailPreflight && !detailPreflight.canUpload && (
                        <div className="p-2.5 rounded-lg bg-rose-50 dark:bg-rose-950/30 border border-rose-200 dark:border-rose-800 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-[11px] text-rose-800 dark:text-rose-200">
                          <div>
                            <p className="font-bold">پیش‌نیاز آپلود رسانه فعال نیست:</p>
                            <p>{detailPreflight.message}</p>
                          </div>
                          <button
                            type="button"
                            onClick={() => {
                              setSelectedJobDetail(null);
                              onNavigateTab("author_connection");
                            }}
                            className="px-2.5 py-1 bg-rose-600 hover:bg-rose-700 text-white rounded-lg font-bold shrink-0 cursor-pointer"
                          >
                            تنظیم حساب نویسنده
                          </button>
                        </div>
                      )}

                      {iw && (
                        <div className="flex flex-wrap gap-3 text-[11px] text-slate-600 dark:text-slate-300 tabular-nums">
                          {iw.selectedProvider && <span>منبع: {iw.selectedProvider}</span>}
                          {iw.license?.code && (
                            <span dir="ltr" className="font-mono">
                              license: {iw.license.code}
                            </span>
                          )}
                          {iw.width && iw.height && (
                            <span dir="ltr" className="font-mono">
                              {iw.width}x{iw.height}
                            </span>
                          )}
                          {iw.dentalfyMediaId && (
                            <span dir="ltr" className="font-mono">
                              media_id: {iw.dentalfyMediaId}
                            </span>
                          )}
                          {typeof iw.visionChecked === "boolean" && (
                            <span>
                              بررسی بینایی AI: {iw.visionChecked ? (iw.visionAccepted ? "تاییدشد" : "ردشد") : "انجام‌نشد"}
                            </span>
                          )}
                        </div>
                      )}
                      {(attachedCover || iw?.dentalfyUrl) && (
                        <p dir="ltr" className="text-[11px] font-mono text-indigo-700 dark:text-indigo-300 truncate">
                          {attachedCover || iw?.dentalfyUrl}
                        </p>
                      )}
                      {iw?.errorMessage && !hasAttachedImage && (
                        <p className="text-[11px] text-amber-800 dark:text-amber-300">{iw.errorMessage}</p>
                      )}

                      {providerDiagnostics.length > 0 && (
                        <div className="pt-2 border-t border-slate-200 dark:border-slate-700 space-y-2">
                          <p className="text-[11px] font-black text-slate-700 dark:text-slate-200">
                            گزارش عیب‌یابی منابع تصویر ({providerDiagnostics.length.toLocaleString("fa-IR")} منبع):
                          </p>
                          <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
                            {providerDiagnostics.map((pd: any, pIdx: number) => (
                              <div
                                key={`${pd.provider}-${pIdx}`}
                                className="p-2.5 rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 space-y-1 text-[11px]"
                              >
                                <div className="flex items-center justify-between gap-2">
                                  <span dir="ltr" className="font-mono font-bold text-slate-900 dark:text-slate-100">
                                    {pd.provider}
                                  </span>
                                  <span className="tabular-nums text-[10px] text-slate-500">
                                    کاندیدا: {Number(pd.candidatesFound || 0)} · رد: {Number(pd.rejectedCount || 0)} · موفق:{" "}
                                    {Number(pd.succeededCount || 0)}
                                  </span>
                                </div>
                                {Array.isArray(pd.queriesUsed) && pd.queriesUsed.length > 0 && (
                                  <p dir="ltr" className="font-mono text-[10px] text-indigo-600 dark:text-indigo-400 break-all">
                                    queries: {pd.queriesUsed.join(", ")}
                                  </p>
                                )}
                                {Array.isArray(pd.rejectionReasons) && pd.rejectionReasons.length > 0 && (
                                  <p className="text-[10px] text-amber-700 dark:text-amber-300">
                                    علت رد: {pd.rejectionReasons.slice(0, 3).join(" | ")}
                                  </p>
                                )}
                                {Array.isArray(pd.downloadErrors) && pd.downloadErrors.length > 0 && (
                                  <p className="text-[10px] text-rose-600 dark:text-rose-400">
                                    خطای دانلود: {pd.downloadErrors.slice(0, 2).join(" | ")}
                                  </p>
                                )}
                                {Array.isArray(pd.uploadErrors) && pd.uploadErrors.length > 0 && (
                                  <p className="text-[10px] text-rose-600 dark:text-rose-400">
                                    خطای آپلود: {pd.uploadErrors.slice(0, 2).join(" | ")}
                                  </p>
                                )}
                              </div>
                            ))}
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })()}

              {(() => {
                const secCounts: any[] = Array.isArray(selectedJobDetail.job?.sectionWordCounts)
                  ? selectedJobDetail.job.sectionWordCounts
                  : [];
                if (secCounts.length === 0) return null;
                return (
                  <div className="p-3.5 rounded-xl bg-slate-50 dark:bg-slate-800/70 border border-slate-200 dark:border-slate-700 text-xs space-y-2.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-black text-slate-800 dark:text-slate-100">
                        گزارش طول و عملکرد بخش‌های مقاله (H2)
                      </span>
                      {selectedJobDetail.job?.word_count && (
                        <span className="text-[11px] font-bold text-indigo-700 dark:text-indigo-300 tabular-nums">
                          مجموع کل: {Number(selectedJobDetail.job.word_count).toLocaleString("fa-IR")} کلمه
                        </span>
                      )}
                    </div>
                    <div className="overflow-x-auto">
                      <table className="w-full text-right text-[11px] border-collapse">
                        <thead>
                          <tr className="border-b border-slate-200 dark:border-slate-700 text-slate-500 dark:text-slate-400">
                            <th className="py-2 px-2 font-bold">تیتر بخش</th>
                            <th className="py-2 px-2 font-bold tabular-nums">هدف (کلمه)</th>
                            <th className="py-2 px-2 font-bold tabular-nums">واقعی (کلمه)</th>
                            <th className="py-2 px-2 font-bold">مدل نویسنده</th>
                            <th className="py-2 px-2 font-bold tabular-nums">تعداد بسط</th>
                            <th className="py-2 px-2 font-bold">دلیل پایان (Finish Reason)</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-200/70 dark:divide-slate-700/70">
                          {secCounts.map((sec: any, idx: number) => {
                            const targetNum = Number(sec.targetWords || sec.minRecommendedWords || 0);
                            const actualNum = Number(sec.wordCount || 0);
                            return (
                              <tr
                                key={idx}
                                className={
                                  sec.isThin
                                    ? "bg-amber-50/70 text-amber-950 dark:bg-amber-950/30 dark:text-amber-200"
                                    : "bg-white/60 text-slate-800 dark:bg-slate-900/50 dark:text-slate-200"
                                }
                              >
                                <td className="py-2 px-2 font-bold min-w-[160px]">
                                  <span>{sec.heading}</span>
                                  {sec.isReserveSection && (
                                    <span className="mr-1.5 text-[10px] px-1.5 py-0.5 rounded bg-indigo-100 text-indigo-700 dark:bg-indigo-950/60 dark:text-indigo-300">
                                      بخش ذخیره
                                    </span>
                                  )}
                                  {sec.acceptedShortAfterExpansions && (
                                    <span className="mr-1.5 text-[10px] px-1.5 py-0.5 rounded bg-amber-200/80 text-amber-900 dark:bg-amber-900/50 dark:text-amber-200">
                                      کوتاه پس از ۲ بسط
                                    </span>
                                  )}
                                </td>
                                <td className="py-2 px-2 tabular-nums">
                                  {targetNum > 0 ? targetNum.toLocaleString("fa-IR") : "—"}
                                </td>
                                <td className={`py-2 px-2 tabular-nums font-bold ${sec.isThin ? "text-rose-600 dark:text-rose-400" : ""}`}>
                                  {actualNum.toLocaleString("fa-IR")}
                                </td>
                                <td dir="ltr" className="py-2 px-2 font-mono text-[10px] text-left">
                                  {sec.writerModel || "—"}
                                </td>
                                <td className="py-2 px-2 tabular-nums">
                                  {Number(sec.expansionCount || 0).toLocaleString("fa-IR")}
                                </td>
                                <td dir="ltr" className="py-2 px-2 font-mono text-[10px] text-left">
                                  {sec.finishReason || "—"}
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  </div>
                );
              })()}

              {selectedJobDetail.qualityReport && (
                <div className="p-3.5 rounded-xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700">
                  <QualityBreakdownPanel qr={selectedJobDetail.qualityReport} compact />
                </div>
              )}

              {/* Master Fix 0018 Observability: Effective Depth Provenance, Independent Review & Prompt Version */}
              {(selectedJobDetail.job?.effectiveConfig ||
                selectedJobDetail.job?.activePromptVersion ||
                selectedJobDetail.job?.isIndependentReview !== null) && (() => {
                const eff = selectedJobDetail.job?.effectiveConfig;
                const activeP = selectedJobDetail.job?.activePromptVersion;
                const indep = selectedJobDetail.job?.isIndependentReview;
                const sourceLabel = (src?: string) => {
                  if (!src) return "—";
                  if (src === "job_override") return "تنظیم اختصاصی کار";
                  if (src === "settings_override") return "تنظیمات داشبورد";
                  if (src === "category_override") return "تنظیم دسته‌بندی";
                  if (src.startsWith("depth_profile:")) return `پروفایل عمق (${src.split(":")[1]})`;
                  return src;
                };
                return (
                  <div className="p-3.5 rounded-xl bg-slate-50 dark:bg-slate-800/70 border border-slate-200 dark:border-slate-700 text-xs space-y-2.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="font-black text-slate-800 dark:text-slate-100">
                        پیکربندی مؤثر عمق، نسخه پرامپت و استقلال بازبینی
                      </span>
                      <div className="flex flex-wrap items-center gap-1.5">
                        {indep === true && (
                          <span className="px-2 py-0.5 rounded bg-emerald-50 text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-300 text-[10px] font-bold">
                            بازبینی مستقل (مدل مجزا از نویسنده)
                          </span>
                        )}
                        {indep === false && (
                          <span className="px-2 py-0.5 rounded bg-amber-100 text-amber-800 dark:bg-amber-950/50 dark:text-amber-300 text-[10px] font-bold">
                            بازبینی با همان مدل نویسنده (Fallback)
                          </span>
                        )}
                        {(activeP?.versionNumber || eff?.promptVersionNumber) && (
                          <span className="px-2 py-0.5 rounded bg-indigo-50 text-indigo-700 dark:bg-indigo-950/40 dark:text-indigo-300 text-[10px] font-bold tabular-nums">
                            پرامپت نسخه #{Number(eff?.promptVersionNumber ?? activeP?.versionNumber).toLocaleString("fa-IR")}
                          </span>
                        )}
                      </div>
                    </div>

                    {eff && (
                      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-[11px] tabular-nums">
                        <div className="p-2 rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700">
                          <span className="text-slate-400 block">عمق مؤثر</span>
                          <span className="font-black text-slate-800 dark:text-slate-100" dir="ltr">
                            {eff.depth}
                          </span>
                          <span className="block text-[10px] text-slate-500">{sourceLabel(eff.sources?.depth)}</span>
                        </div>
                        <div className="p-2 rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700">
                          <span className="text-slate-400 block">هدف کلمات</span>
                          <span className="font-black text-slate-800 dark:text-slate-100">
                            {Number(eff.targetWords || 0).toLocaleString("fa-IR")}
                          </span>
                          <span className="block text-[10px] text-slate-500">{sourceLabel(eff.sources?.targetWords)}</span>
                        </div>
                        <div className="p-2 rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700">
                          <span className="text-slate-400 block">حداقل قابل قبول</span>
                          <span className="font-black text-slate-800 dark:text-slate-100">
                            {Number(eff.minWords || 0).toLocaleString("fa-IR")}
                          </span>
                          <span className="block text-[10px] text-slate-500">{sourceLabel(eff.sources?.minWords)}</span>
                        </div>
                        <div className="p-2 rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700">
                          <span className="text-slate-400 block">تعداد بخش هدف</span>
                          <span className="font-black text-slate-800 dark:text-slate-100">
                            {Number(eff.sectionCount || 0).toLocaleString("fa-IR")} بخش
                          </span>
                          <span className="block text-[10px] text-slate-500">{sourceLabel(eff.sources?.sectionCount)}</span>
                        </div>
                      </div>
                    )}

                    {activeP?.changeSummary && (
                      <p className="text-[11px] text-slate-500 dark:text-slate-400">
                        توضیح پرامپت فعال: {activeP.changeSummary}
                      </p>
                    )}
                  </div>
                );
              })()}

              {/* Topic Candidates & Outline Validation Audit */}
              {((Array.isArray(selectedJobDetail.job?.topicCandidates) &&
                selectedJobDetail.job.topicCandidates.length > 0) ||
                selectedJobDetail.job?.outlineValidation) && (() => {
                const candidates: any[] = Array.isArray(selectedJobDetail.job?.topicCandidates)
                  ? selectedJobDetail.job.topicCandidates
                  : [];
                const ov = selectedJobDetail.job?.outlineValidation;
                return (
                  <div className="p-3.5 rounded-xl bg-slate-50 dark:bg-slate-800/70 border border-slate-200 dark:border-slate-700 text-xs space-y-3">
                    <span className="font-black text-slate-800 dark:text-slate-100 block">
                      ممیزی انتخاب موضوع و اعتبارسنجی ساختار (Outline)
                    </span>

                    {ov && (
                      <div className="p-2.5 rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 space-y-1.5 text-[11px]">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="font-bold">اعتبارسنجی ساختار سرفصل‌ها:</span>
                          <span
                            className={`px-2 py-0.5 rounded font-bold tabular-nums ${
                              ov.valid !== false
                                ? "bg-emerald-50 text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-300"
                                : "bg-rose-50 text-rose-700 dark:bg-rose-950/40 dark:text-rose-300"
                            }`}
                          >
                            {ov.valid !== false ? "ساختار معتبر" : "دارای خطای ساختار"}
                            {typeof ov.h2Count === "number"
                              ? ` · ${Number(ov.h2Count).toLocaleString("fa-IR")} تیتر H2`
                              : ""}
                            {typeof ov.requiredSections === "number"
                              ? ` از ${Number(ov.requiredSections).toLocaleString("fa-IR")}`
                              : ""}
                          </span>
                        </div>
                        {Array.isArray(ov.errors) && ov.errors.length > 0 && (
                          <ul className="list-disc pr-4 text-rose-600 dark:text-rose-400 space-y-0.5">
                            {ov.errors.map((err: string, i: number) => (
                              <li key={i}>{err}</li>
                            ))}
                          </ul>
                        )}
                        {Array.isArray(ov.warnings) && ov.warnings.length > 0 && (
                          <ul className="list-disc pr-4 text-amber-700 dark:text-amber-300 space-y-0.5">
                            {ov.warnings.map((w: string, i: number) => (
                              <li key={i}>{w}</li>
                            ))}
                          </ul>
                        )}
                      </div>
                    )}

                    {candidates.length > 0 && (
                      <div className="space-y-1.5">
                        <p className="text-[11px] font-bold text-slate-600 dark:text-slate-300">
                          نامزدهای موضوع ({candidates.length.toLocaleString("fa-IR")}):
                        </p>
                        <div className="space-y-1 max-h-40 overflow-y-auto text-[11px]">
                          {candidates.map((tc: any, idx: number) => (
                            <div
                              key={idx}
                              className={`p-2 rounded-lg border flex flex-col sm:flex-row sm:items-center justify-between gap-1.5 ${
                                tc.selected
                                  ? "bg-emerald-50/70 border-emerald-200 dark:bg-emerald-950/30 dark:border-emerald-800"
                                  : "bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-700"
                              }`}
                            >
                              <div className="min-w-0">
                                <p className="font-bold truncate">
                                  {tc.selected ? "✓ " : ""}
                                  {tc.title || tc.topic || "—"}
                                </p>
                                {tc.rejectedReason && (
                                  <p className="text-[10px] text-rose-600 dark:text-rose-400">
                                    علت رد: {tc.rejectedReason}
                                  </p>
                                )}
                              </div>
                              <div className="flex items-center gap-2 shrink-0 tabular-nums text-[10px]">
                                {typeof tc.specificityScore === "number" && (
                                  <span className="px-1.5 py-0.5 rounded bg-indigo-50 text-indigo-700 dark:bg-indigo-950/40 dark:text-indigo-300 font-bold">
                                    تخصصی‌بودن: {Math.round(tc.specificityScore)}
                                  </span>
                                )}
                                {typeof tc.duplicateScore === "number" && (
                                  <span className="text-slate-500">
                                    تشابه: {Math.round(tc.duplicateScore * 100)}٪
                                  </span>
                                )}
                              </div>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}
                  </div>
                );
              })()}

              {/* Persian Dental Terminology Audit */}
              {Array.isArray(selectedJobDetail.job?.terminologyFlags) && (
                <div className="p-3.5 rounded-xl bg-slate-50 dark:bg-slate-800/70 border border-slate-200 dark:border-slate-700 text-xs space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-black text-slate-800 dark:text-slate-100">
                      پایش واژگان تخصصی دندانپزشکی و نگارش فارسی
                    </span>
                    <span
                      className={`px-2 py-0.5 rounded text-[10px] font-bold tabular-nums ${
                        selectedJobDetail.job.terminologyFlags.length === 0
                          ? "bg-emerald-50 text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-300"
                          : "bg-amber-100 text-amber-800 dark:bg-amber-950/50 dark:text-amber-300"
                      }`}
                    >
                      {selectedJobDetail.job.terminologyFlags.length === 0
                        ? "بدون خطای واژگانی"
                        : `${selectedJobDetail.job.terminologyFlags.length.toLocaleString("fa-IR")} مورد شناسایی شد`}
                    </span>
                  </div>
                  {selectedJobDetail.job.terminologyFlags.length > 0 && (
                    <div className="space-y-1 max-h-40 overflow-y-auto text-[11px]">
                      {selectedJobDetail.job.terminologyFlags.map((fl: any, fIdx: number) => (
                        <div
                          key={fIdx}
                          className="p-2 rounded-lg bg-amber-50/70 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800 text-amber-900 dark:text-amber-200"
                        >
                          <span className="font-bold">{fl.term || fl.english || "اصطلاح"}</span>
                          {fl.issue ? ` — ${fl.issue}` : ""}
                          {fl.suggestion ? ` (معادل استاندارد: ${fl.suggestion})` : ""}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}

              {/* Model Routing Decisions & AI Call Events */}
              {((Array.isArray(selectedJobDetail.job?.modelDecisions) &&
                selectedJobDetail.job.modelDecisions.length > 0) ||
                (Array.isArray(selectedJobDetail.job?.aiCallEvents) &&
                  selectedJobDetail.job.aiCallEvents.length > 0)) && (() => {
                const decisions: any[] = Array.isArray(selectedJobDetail.job?.modelDecisions)
                  ? selectedJobDetail.job.modelDecisions
                  : [];
                const callEvents: any[] = Array.isArray(selectedJobDetail.job?.aiCallEvents)
                  ? selectedJobDetail.job.aiCallEvents
                  : [];
                return (
                  <div className="p-3.5 rounded-xl bg-slate-50 dark:bg-slate-800/70 border border-slate-200 dark:border-slate-700 text-xs space-y-3">
                    <span className="font-black text-slate-800 dark:text-slate-100 block">
                      تاریخچه تصمیمات انتخاب مدل و تماس‌های AI
                    </span>

                    {decisions.length > 0 && (
                      <div className="space-y-1 max-h-36 overflow-y-auto text-[11px]">
                        {decisions.map((d: any, dIdx: number) => (
                          <div
                            key={dIdx}
                            className="p-2 rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 flex flex-wrap items-center justify-between gap-2"
                          >
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span dir="ltr" className="font-mono font-bold text-indigo-700 dark:text-indigo-300">
                                {d.stage || d.taskKey || "step"}
                              </span>
                              <span dir="ltr" className="font-mono text-slate-700 dark:text-slate-200">
                                {d.providerId}/{d.modelId}
                              </span>
                            </div>
                            <div className="flex flex-wrap items-center gap-1.5 text-[10px]">
                              {d.fallbackUsed && (
                                <span className="px-1.5 py-0.5 rounded bg-amber-100 text-amber-800 dark:bg-amber-950/40 dark:text-amber-300 font-bold">
                                  جایگزین{d.fallbackReason ? `: ${d.fallbackReason}` : ""}
                                </span>
                              )}
                              {d.isIndependentReview === false && (
                                <span className="px-1.5 py-0.5 rounded bg-amber-100 text-amber-800 font-bold">
                                  هم‌مدل با نویسنده
                                </span>
                              )}
                            </div>
                          </div>
                        ))}
                      </div>
                    )}

                    {callEvents.length > 0 && (
                      <div className="overflow-x-auto max-h-44 overflow-y-auto">
                        <table className="w-full text-right text-[10px] border-collapse">
                          <thead>
                            <tr className="border-b border-slate-200 dark:border-slate-700 text-slate-500">
                              <th className="py-1.5 px-2 font-bold">مرحله / وظیفه</th>
                              <th className="py-1.5 px-2 font-bold">مدل</th>
                              <th className="py-1.5 px-2 font-bold tabular-nums">زمان</th>
                              <th className="py-1.5 px-2 font-bold tabular-nums">کلمات</th>
                              <th className="py-1.5 px-2 font-bold">پایان</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-slate-200/70 dark:divide-slate-700/70">
                            {callEvents.slice(-30).map((ev: any, eIdx: number) => (
                              <tr key={eIdx}>
                                <td dir="ltr" className="py-1 px-2 font-mono text-left">
                                  {ev.stage || ev.taskKey || "—"}
                                </td>
                                <td dir="ltr" className="py-1 px-2 font-mono text-left">
                                  {ev.modelId || "—"}
                                </td>
                                <td className="py-1 px-2 tabular-nums">
                                  {ev.latencyMs ? `${Number(ev.latencyMs).toLocaleString("fa-IR")}ms` : "—"}
                                </td>
                                <td className="py-1 px-2 tabular-nums">
                                  {typeof ev.wordCount === "number" ? Number(ev.wordCount).toLocaleString("fa-IR") : "—"}
                                </td>
                                <td dir="ltr" className="py-1 px-2 font-mono text-left">
                                  {ev.finishReason || (ev.success === false ? "error" : "—")}
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </div>
                );
              })()}

              {selectedJobDetail.orchestrationState && (
                <div className="p-3.5 rounded-xl bg-indigo-50/70 dark:bg-indigo-950/30 border border-indigo-200 dark:border-indigo-900 text-xs space-y-1.5">
                  <p className="font-black text-indigo-900 dark:text-indigo-200">
                    وضعیت زنده موتور ارکستراسیون AI:
                  </p>
                  <p className="text-[11px] text-slate-700 dark:text-slate-300 tabular-nums">
                    وظیفه فعلی:{" "}
                    <span dir="ltr" className="font-mono">
                      {selectedJobDetail.orchestrationState.current_task_key || "—"}
                    </span>
                    {" · "}مدل فعلی:{" "}
                    <span dir="ltr" className="font-mono">
                      {selectedJobDetail.orchestrationState.current_provider_id || "—"} /{" "}
                      {selectedJobDetail.orchestrationState.current_model_id || "—"}
                    </span>
                    {" · "}تلاش: {selectedJobDetail.orchestrationState.attempt_number || 0} · جایگزینی:{" "}
                    {selectedJobDetail.orchestrationState.fallback_number || 0}
                  </p>
                  {selectedJobDetail.orchestrationState.next_retry_at && (
                    <p className="text-[11px] text-amber-800 dark:text-amber-300 tabular-nums">
                      زمان تلاش خودکار بعدی:{" "}
                      {new Date(selectedJobDetail.orchestrationState.next_retry_at).toLocaleString("fa-IR")}
                    </p>
                  )}
                </div>
              )}

              <div className="space-y-2">
                {(selectedJobDetail.steps || []).map((step: any) => {
                  const execTypeLabel =
                    STEP_EXECUTION_TYPE_LABELS[step.execution_type] || "پردازش خودکار";
                  const execStateMeta =
                    STEP_EXECUTION_STATE_META[step.execution_state] ||
                    STEP_EXECUTION_STATE_META[step.status] || { label: step.status, tone: "slate" };
                  return (
                    <div
                      key={step.id}
                      className={`p-3 border rounded-xl flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs ${
                        step.isStalled
                          ? "border-amber-300 bg-amber-50/40 dark:border-amber-800 dark:bg-amber-950/20"
                          : "border-slate-200 dark:border-slate-800"
                      }`}
                    >
                      <div className="space-y-1 min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <p className="font-bold">
                            {step.step_order}. {step.step_name}
                          </p>
                          <span className="px-2 py-0.5 rounded bg-slate-100 dark:bg-slate-800 text-[10px] font-semibold text-slate-600 dark:text-slate-300">
                            {execTypeLabel}
                          </span>
                          {step.isStalled && (
                            <span className="px-2 py-0.5 rounded bg-amber-100 text-amber-800 text-[10px] font-bold">
                              بدون Heartbeat (Stalled)
                            </span>
                          )}
                        </div>
                        <p className="text-[11px] text-slate-500">
                          {step.provider_id
                            ? `${step.provider_id} / ${step.model_id}`
                            : step.execution_type === "ai_model"
                            ? "در انتظار/انتخاب ارائه‌دهنده هوش مصنوعی"
                            : execTypeLabel}
                          {step.attempt_number ? ` · تلاش ${step.attempt_number}` : ""}
                          {step.error_code ? ` · کد خطا: ${step.error_code}` : ""}
                        </p>
                        {(step.last_heartbeat_at || step.execution_id || step.next_retry_at) && (
                          <p className="text-[10px] text-slate-400 tabular-nums" dir="ltr">
                            {step.execution_id ? `exec=${step.execution_id} ` : ""}
                            {step.last_heartbeat_at
                              ? `· heartbeat=${new Date(step.last_heartbeat_at).toLocaleTimeString("fa-IR")} `
                              : ""}
                            {step.next_retry_at
                              ? `· next_retry=${new Date(step.next_retry_at).toLocaleTimeString("fa-IR")}`
                              : ""}
                          </p>
                        )}
                        {(step.error_message || step.waiting_reason) && (
                          <p className="text-[11px] text-rose-600 dark:text-rose-400">
                            {step.error_message || step.waiting_reason}
                          </p>
                        )}
                      </div>
                      <div className="text-left shrink-0 tabular-nums">
                        <span
                          className={`px-2 py-0.5 rounded text-[10px] font-bold ${
                            execStateMeta.tone === "emerald"
                              ? "bg-emerald-50 text-emerald-700"
                              : execStateMeta.tone === "rose"
                              ? "bg-rose-50 text-rose-700"
                              : execStateMeta.tone === "amber"
                              ? "bg-amber-50 text-amber-700"
                              : execStateMeta.tone === "indigo"
                              ? "bg-indigo-50 text-indigo-700"
                              : "bg-slate-100 text-slate-600"
                          }`}
                        >
                          {execStateMeta.label} ({step.status})
                        </span>
                        {step.duration_ms ? <p className="text-[10px] text-slate-400 mt-1">{step.duration_ms}ms</p> : null}
                      </div>
                    </div>
                  );
                })}
              </div>

              {(selectedJobDetail.logs || []).length > 0 && (
                <div className="space-y-2 pt-2 border-t border-slate-200 dark:border-slate-800">
                  <p className="text-xs font-black text-slate-700 dark:text-slate-200">
                    رویدادهای ثبت‌شده مراحل ({selectedJobDetail.logs.slice(0, 15).length.toLocaleString("fa-IR")})
                  </p>
                  <div className="space-y-1 max-h-40 overflow-y-auto text-[11px]">
                    {selectedJobDetail.logs.slice(0, 15).map((lg: any) => (
                      <div
                        key={lg.id}
                        className="p-2 rounded-lg bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-800 flex items-center justify-between gap-2"
                      >
                        <span className="truncate">
                          <span className="font-mono text-[10px] text-indigo-600 dark:text-indigo-400">
                            [{lg.category}]
                          </span>{" "}
                          {lg.message}
                        </span>
                        <span className="text-[10px] text-slate-400 shrink-0 tabular-nums">
                          {lg.created_at ? new Date(lg.created_at).toLocaleTimeString("fa-IR") : ""}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {(selectedJobDetail.failureHistory || []).length > 0 && (
                <div className="space-y-2 pt-2 border-t border-slate-200 dark:border-slate-800">
                  <p className="text-xs font-black text-slate-700 dark:text-slate-200">
                    تاریخچه خطا و Failover مدل‌ها ({selectedJobDetail.failureHistory.length.toLocaleString("fa-IR")})
                  </p>
                  <div className="space-y-1.5 max-h-44 overflow-y-auto text-[11px]">
                    {selectedJobDetail.failureHistory.map((fh: any) => (
                      <div key={fh.id} className="p-2.5 rounded-xl bg-amber-50/50 dark:bg-amber-950/20 border border-amber-200 dark:border-amber-900">
                        <span className="font-bold text-amber-800 dark:text-amber-300">
                          [{fh.task_key} · {fh.failure_category}] <span dir="ltr" className="font-mono">{fh.provider_id}/{fh.model_id}</span>:
                        </span>{" "}
                        <span>{fh.error_message}</span>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          </div>
        )}
      </div>
    );
  }

  // =========================================================================
  // SECTION 15: LOGS, USAGE & MONITORING
  // =========================================================================
  if (mode === "monitoring") {
    return (
      <div className="space-y-6">
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-5 flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-base font-black flex items-center gap-2">
              <Activity className="w-5 h-5 text-indigo-600 dark:text-indigo-400" />
              لاگ‌ها، مصرف مدل و مانیتورینگ پایپلاین
            </h2>
            <p className="text-xs text-slate-500 tabular-nums mt-0.5">
              کل درخواست‌ها: {Number(usageData?.totals?.totalRequests || 0).toLocaleString("fa-IR")} · کل توکن‌ها:{" "}
              {Number(usageData?.totals?.totalTokens || 0).toLocaleString("fa-IR")} · هزینه تخمینی: $
              {Number(usageData?.totals?.estimatedCostUsd || 0).toFixed(4)} · Failoverها:{" "}
              {Number(usageData?.totals?.totalFailovers || 0).toLocaleString("fa-IR")}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => onNavigateTab("activity_logs")}
              className="px-3 py-1.5 bg-indigo-50 dark:bg-indigo-950/40 text-indigo-700 dark:text-indigo-300 border border-indigo-200 dark:border-indigo-800 rounded-xl text-xs font-bold cursor-pointer"
            >
              کنسول کامل لاگ و خطاها
            </button>
            <button
              type="button"
              onClick={() => onNavigateTab("weekly_reports")}
              className="px-3 py-1.5 border border-slate-200 dark:border-slate-700 rounded-xl text-xs font-bold cursor-pointer"
            >
              گزارش هفتگی
            </button>
            <select
              aria-label="فیلتر سطح لاگ"
              value={logLevelFilter}
              onChange={(e) => setLogLevelFilter(e.target.value)}
              className="px-3 py-1.5 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs"
            >
              <option value="">همه سطوح لاگ</option>
              <option value="info">Info</option>
              <option value="warn">Warning</option>
              <option value="error">Error</option>
            </select>
            <button
              type="button"
              onClick={loadData}
              className="px-3 py-1.5 border border-slate-200 dark:border-slate-700 rounded-xl text-xs font-bold cursor-pointer"
            >
              بروزرسانی
            </button>
          </div>
        </div>

        {/* Model Usage Table */}
        <section className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-5 overflow-x-auto">
          <h3 className="text-sm font-black mb-3 flex items-center gap-2">
            <Coins className="w-4 h-4 text-indigo-600 dark:text-indigo-400" />
            مصرف توکن و تاخیر به تفکیک مدل
          </h3>
          {(usageData?.byModel || []).length === 0 ? (
            <p className="text-xs text-slate-500">هنوز مصرفی ثبت نشده است.</p>
          ) : (
            <table className="w-full text-right text-xs">
              <thead>
                <tr className="border-b border-slate-200 dark:border-slate-800 text-slate-400">
                  <th className="py-2 px-3">مدل</th>
                  <th className="py-2 px-3">ارائه‌دهنده</th>
                  <th className="py-2 px-3">درخواست</th>
                  <th className="py-2 px-3">توکن</th>
                  <th className="py-2 px-3">میانگین تاخیر</th>
                  <th className="py-2 px-3">هزینه برآوردی</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                {usageData.byModel.map((row: any, i: number) => (
                  <tr key={i}>
                    <td className="py-2.5 px-3 font-mono font-bold" dir="ltr">
                      {row.modelId}
                    </td>
                    <td className="py-2.5 px-3">{row.providerId}</td>
                    <td className="py-2.5 px-3 tabular-nums">{Number(row.requests || 0).toLocaleString("fa-IR")}</td>
                    <td className="py-2.5 px-3 tabular-nums">{Number(row.totalTokens || 0).toLocaleString("fa-IR")}</td>
                    <td className="py-2.5 px-3 tabular-nums">{Math.round(Number(row.avgLatencyMs || 0))}ms</td>
                    <td className="py-2.5 px-3 tabular-nums">${Number(row.estimatedCostUsd || 0).toFixed(4)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </section>

        {/* Logs & Audit Events Grid */}
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
          <section className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-5 space-y-3">
            <h3 className="text-sm font-black flex items-center gap-2">
              <ScrollText className="w-4 h-4 text-indigo-600 dark:text-indigo-400" />
              لاگ اجرای پایپلاین ({logs.length.toLocaleString("fa-IR")})
            </h3>
            <div className="space-y-2 max-h-80 overflow-y-auto text-xs">
              {logs.map((l) => (
                <div key={l.id} className="p-2.5 border border-slate-100 dark:border-slate-800 rounded-xl">
                  <p className="font-bold">
                    [{l.level}] {l.category}: {l.message}
                  </p>
                  <p className="text-[11px] text-slate-400 tabular-nums mt-0.5">
                    {l.created_at ? new Date(l.created_at).toLocaleString("fa-IR") : ""}
                  </p>
                </div>
              ))}
              {logs.length === 0 && <p className="text-slate-400">لاگی ثبت نشده است.</p>}
            </div>
          </section>

          <section className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-5 space-y-3">
            <h3 className="text-sm font-black">رویدادهای ممیزی امنیتی و Failover ({(auditEvents.length + failoverEvents.length).toLocaleString("fa-IR")})</h3>
            <div className="space-y-2 max-h-80 overflow-y-auto text-xs">
              {failoverEvents.slice(0, 10).map((f) => (
                <div key={f.id} className="p-2.5 border border-amber-200 dark:border-amber-900/60 bg-amber-50/40 dark:bg-amber-950/20 rounded-xl">
                  <p className="font-bold text-amber-800 dark:text-amber-300">
                    Failover [{f.failure_category}]: {f.provider_id} / {f.model_id}
                  </p>
                  <p className="text-[11px] text-slate-500 mt-0.5">{f.error_message}</p>
                </div>
              ))}
              {auditEvents.map((a) => (
                <div key={a.id} className="p-2.5 border border-slate-100 dark:border-slate-800 rounded-xl">
                  <p className="font-bold">
                    {a.action} — {a.target}
                  </p>
                  <p className="text-[11px] text-slate-500">
                    {a.actor} · {a.details} · {a.created_at ? new Date(a.created_at).toLocaleString("fa-IR") : ""}
                  </p>
                </div>
              ))}
            </div>
          </section>
        </div>
      </div>
    );
  }

  // =========================================================================
  // SECTION 16: BOT AUTHENTICATION & SECURITY SETTINGS
  // =========================================================================
  return (
    <div className="space-y-6">
      {/* Header Security Summary */}
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div className="flex items-start gap-3">
          <div className="w-10 h-10 rounded-xl bg-indigo-50 dark:bg-indigo-950/50 text-indigo-600 dark:text-indigo-400 flex items-center justify-center shrink-0">
            <Shield className="w-5 h-5" />
          </div>
          <div>
            <h2 className="text-base font-black text-slate-900 dark:text-white">
              احراز هویت مستقل، نشست‌ها و امنیت ربات
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
              این کنسول دارای سیستم ورود مستقل با <span dir="ltr" className="font-mono">PBKDF2-SHA256</span> و توکن‌های نشست در دیتابیس D1 است و به ورود سایت دنتالفای وابسته نیست.
            </p>
          </div>
        </div>
        <button
          type="button"
          onClick={() => void onLogout()}
          className="px-4 py-2 border border-rose-200 dark:border-rose-900 text-rose-700 dark:text-rose-300 hover:bg-rose-50 dark:hover:bg-rose-950/30 rounded-xl text-xs font-bold flex items-center gap-1.5 cursor-pointer whitespace-nowrap shrink-0"
        >
          <LogOut className="w-4 h-4" />
          خروج از نشست فعلی
        </button>
      </div>

      {/* Change Operator Credentials */}
      <section className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-5 space-y-4">
        <h3 className="text-sm font-black flex items-center gap-2">
          <UserCog className="w-4 h-4 text-indigo-600 dark:text-indigo-400" />
          تغییر مشخصات و رمز عبور اپراتور ربات
        </h3>
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            setBusy("change-creds");
            const res = await autoApi<{ user: BotUser }>("/auth/change-credentials", {
              method: "POST",
              body: {
                currentPassword: credCurrentPassword,
                newUsername: credUsername.trim(),
                newDisplayName: credDisplayName.trim(),
                newPassword: credNewPassword || undefined,
              },
            });
            setBusy("");
            if (res.ok && res.data?.user) {
              onUserUpdated(res.data.user);
              setCredCurrentPassword("");
              setCredNewPassword("");
              showToast("مشخصات ورود بروزرسانی شد و سایر نشست‌ها بسته شدند.", "success");
              await loadData();
            } else {
              showToast(res.error || "خطا در تغییر مشخصات امنیتی", "error");
            }
          }}
          className="grid grid-cols-1 md:grid-cols-2 gap-4"
        >
          <div className="space-y-1">
            <label htmlFor="sec-disp" className="text-xs font-bold block">
              نام نمایشی اپراتور
            </label>
            <input
              id="sec-disp"
              type="text"
              required
              value={credDisplayName}
              onChange={(e) => setCredDisplayName(e.target.value)}
              className="w-full px-3 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs"
            />
          </div>
          <div className="space-y-1">
            <label htmlFor="sec-user" className="text-xs font-bold block">
              نام کاربری (لاتین)
            </label>
            <input
              id="sec-user"
              type="text"
              dir="ltr"
              required
              value={credUsername}
              onChange={(e) => setCredUsername(e.target.value)}
              className="w-full px-3 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs font-mono"
            />
          </div>
          <div className="space-y-1">
            <label htmlFor="sec-curpwd" className="text-xs font-bold block">
              رمز عبور فعلی (الزامی برای تایید)
            </label>
            <input
              id="sec-curpwd"
              type="password"
              dir="ltr"
              required
              value={credCurrentPassword}
              onChange={(e) => setCredCurrentPassword(e.target.value)}
              className="w-full px-3 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs font-mono"
            />
          </div>
          <div className="space-y-1">
            <label htmlFor="sec-newpwd" className="text-xs font-bold block">
              رمز عبور جدید (اختیاری — حداقل ۸ کاراکتر)
            </label>
            <input
              id="sec-newpwd"
              type="password"
              dir="ltr"
              value={credNewPassword}
              onChange={(e) => setCredNewPassword(e.target.value)}
              placeholder="در صورت عدم تغییر خالی بگذارید"
              className="w-full px-3 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs font-mono"
            />
          </div>
          <div className="md:col-span-2 flex justify-end">
            <button
              type="submit"
              disabled={busy === "change-creds"}
              className="px-5 py-2 bg-indigo-600 hover:bg-indigo-700 text-white rounded-xl text-xs font-bold cursor-pointer"
            >
              {busy === "change-creds" ? "در حال ثبت..." : "ذخیره تغییرات امنیتی"}
            </button>
          </div>
        </form>
      </section>

      {/* Active Bot Sessions */}
      <section className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-sm font-black">نشست‌های فعال کنسول ({sessions.length.toLocaleString("fa-IR")})</h3>
          <button
            type="button"
            onClick={async () => {
              const res = await autoApi("/auth/revoke-others", { method: "POST", body: {} });
              if (res.ok) {
                showToast("تمام نشست‌های دیگر باطل شدند.", "success");
                await loadData();
              }
            }}
            className="px-3 py-1.5 border border-slate-200 dark:border-slate-700 rounded-xl text-xs font-bold cursor-pointer"
          >
            لغو سایر نشست‌ها
          </button>
        </div>

        <div className="divide-y divide-slate-100 dark:divide-slate-800 text-xs">
          {sessions.length === 0 ? (
            <p className="text-slate-500">نشست فعالی ثبت نشده است.</p>
          ) : (
            sessions.map((s) => (
              <div key={s.id} className="py-2.5 flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <p className="font-mono text-[11px] truncate" dir="ltr">
                    {s.userAgent || "Browser Session"}
                  </p>
                  <p className="text-[11px] text-slate-400 tabular-nums">
                    ایجاد: {s.createdAt ? new Date(s.createdAt).toLocaleString("fa-IR") : "—"} · انقضا:{" "}
                    {s.expiresAt ? new Date(s.expiresAt).toLocaleDateString("fa-IR") : "—"}
                  </p>
                </div>
                {Boolean(s.isCurrent) && (
                  <span className="px-2 py-0.5 rounded bg-emerald-50 text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-300 text-[11px] font-bold shrink-0">
                    نشست فعلی
                  </span>
                )}
              </div>
            ))
          )}
        </div>
      </section>

      {/* Dentalfy Security & API Contract Diagnostics */}
      <section className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h3 className="text-sm font-black flex items-center gap-2">
              <Key className="w-4 h-4 text-indigo-600 dark:text-indigo-400" />
              تشخیص قرارداد API و امنیت اتصال به دنتالفای
            </h3>
            <p className="text-xs text-slate-500 mt-0.5">
              تایید زنده دسترس‌پذیری <code dir="ltr" className="font-mono">https://dentalfy.ir/api/automation/posts</code> و وضعیت رمزنگاری Worker.
            </p>
          </div>
          <div className="flex gap-2">
            <button
              type="button"
              onClick={() => onNavigateTab("api_keys")}
              className="px-3.5 py-2 border border-slate-200 dark:border-slate-700 rounded-xl text-xs font-bold cursor-pointer"
            >
              مدیریت کلیدها و توکن
            </button>
            <button
              type="button"
              disabled={busy === "verify-sec"}
              onClick={async () => {
                setBusy("verify-sec");
                const res = await autoApi("/dentalfy/verify", { method: "POST", body: {} });
                setBusy("");
                if (res.ok) setDentalfyVerifyReport(res.data?.report || null);
              }}
              className="px-3.5 py-2 bg-indigo-600 text-white rounded-xl text-xs font-bold flex items-center gap-1.5 cursor-pointer"
            >
              <Wifi className="w-3.5 h-3.5" />
              تست اتصال زنده
            </button>
          </div>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs">
          <div className="p-3 bg-slate-50 dark:bg-slate-800/70 rounded-xl">
            <p className="text-slate-500 text-[11px]">آدرس مقصد دنتالفای</p>
            <p dir="ltr" className="font-mono font-bold mt-0.5">
              {settings?.dentalfy_base_url || "https://dentalfy.ir"}
            </p>
          </div>
          <div className="p-3 bg-slate-50 dark:bg-slate-800/70 rounded-xl">
            <p className="text-slate-500 text-[11px]">وضعیت توکن محدود</p>
            <p className="font-bold mt-0.5">
              {settings?.dentalfyTokenConfigured ? `متصل (${settings?.dentalfyTokenMask})` : "ثبت‌نشده"}
            </p>
          </div>
          <div className="p-3 bg-slate-50 dark:bg-slate-800/70 rounded-xl">
            <p className="text-slate-500 text-[11px]">رمزنگاری کلیدها</p>
            <p className="font-bold mt-0.5 flex items-center gap-1 text-emerald-700 dark:text-emerald-400">
              <ShieldCheck className="w-3.5 h-3.5" />
              AES-256-GCM فعال
            </p>
          </div>
        </div>

        {dentalfyVerifyReport && (
          <div className="p-3.5 rounded-xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700 text-xs">
            <p className="font-bold flex items-center gap-1.5">
              {dentalfyVerifyReport.reachable ? (
                <CheckCircle2 className="w-4 h-4 text-emerald-600" />
              ) : (
                <AlertTriangle className="w-4 h-4 text-rose-600" />
              )}
              وضعیت: {dentalfyVerifyReport.reachable ? "در دسترس" : "عدم ارتباط"} · دسته‌ها:{" "}
              {dentalfyVerifyReport.categoriesCount} · ایندکس مقالات: {dentalfyVerifyReport.contentIndexMode} (
              {dentalfyVerifyReport.indexedPublishedPosts})
            </p>
          </div>
        )}
      </section>
    </div>
  );
}
