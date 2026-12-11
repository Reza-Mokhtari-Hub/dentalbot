import { parseDbUtc } from "../ai/health.ts";
import type { D1DatabaseLike } from "../types.ts";

export interface CategoryBalanceItem {
  id: string;
  dentalfyCategoryId: string;
  dentalfyName: string;
  dentalfySlug: string;
  automationLabel: string;
  isEnabled: boolean;
  priority: number;
  targetWeight: number;
  targetSharePercent: number;
  actualSharePercent: number;
  recentArticleCount: number;
  totalArticleCount: number;
  scheduledCount: number;
  maxFrequencyPerWeek: number;
  cooldownHours: number;
  deficitPercent: number;
  isCoolingDown: boolean;
  cooldownRemainingHours: number;
  lastGeneratedAt: string | null;
  categoryInstructions: string;
  subtopics: string[];
  selectionScore: number;
}

export interface CategoryBalanceReport {
  windowDays: number;
  totalRecentArticles: number;
  totalWeight: number;
  categories: CategoryBalanceItem[];
  recommendedCategory: CategoryBalanceItem | null;
}

/**
 * Weighted Deficit Round-Robin Fair Rotation Algorithm.
 * Evaluates actual article shares over a configurable rolling window (30/60/90 days),
 * incorporates upcoming scheduled articles, enforces cooldowns and weekly caps,
 * and returns a ranked Category Balance Report.
 */
export async function computeCategoryBalance(
  db: D1DatabaseLike,
  windowDays = 30
): Promise<CategoryBalanceReport> {
  const safeWindow = Math.max(7, Math.min(365, Math.floor(windowDays)));
  const windowStartIso = new Date(Date.now() - safeWindow * 86400_000).toISOString();
  const weekStartIso = new Date(Date.now() - 7 * 86400_000).toISOString();

  const catRows = await db
    .prepare("SELECT * FROM category_configs ORDER BY priority DESC, dentalfy_name ASC")
    .all<{
      id: string;
      dentalfy_category_id: string;
      dentalfy_name: string;
      dentalfy_slug: string;
      automation_label: string;
      is_enabled: number;
      priority: number;
      target_weight: number;
      min_coverage_percent: number;
      max_frequency_per_week: number;
      cooldown_hours: number;
      category_instructions: string;
      subtopics_json: string;
      last_generated_at: string | null;
    }>();

  // Count recent articles from synced Dentalfy article_index + completed/submitted jobs
  const recentIndexRows = await db
    .prepare(
      `SELECT category, COUNT(*) as cnt
       FROM article_index
       WHERE COALESCE(published_at, synced_at) >= ?
         AND status IN ('published', 'approved', 'pending')
       GROUP BY category`
    )
    .bind(windowStartIso)
    .all<{ category: string; cnt: number }>();

  const totalIndexRows = await db
    .prepare(
      `SELECT category, COUNT(*) as cnt
       FROM article_index
       WHERE status IN ('published', 'approved', 'pending')
       GROUP BY category`
    )
    .all<{ category: string; cnt: number }>();

  const recentJobRows = await db
    .prepare(
      `SELECT category_name as category, COUNT(*) as cnt
       FROM topic_history
       WHERE created_at >= ?
       GROUP BY category_name`
    )
    .bind(windowStartIso)
    .all<{ category: string; cnt: number }>();

  const weeklyJobRows = await db
    .prepare(
      `SELECT category_name as category, COUNT(*) as cnt
       FROM topic_history
       WHERE created_at >= ?
       GROUP BY category_name`
    )
    .bind(weekStartIso)
    .all<{ category: string; cnt: number }>();

  const scheduledRows = await db
    .prepare(
      `SELECT category_name as category, COUNT(*) as cnt
       FROM editorial_calendar
       WHERE status IN ('planned', 'in_progress')
       GROUP BY category_name`
    )
    .all<{ category: string; cnt: number }>();

  const countMap = new Map<string, number>();
  for (const r of recentIndexRows.results) {
    if (r.category) countMap.set(r.category, (countMap.get(r.category) || 0) + Number(r.cnt));
  }
  for (const r of recentJobRows.results) {
    if (r.category) {
      // Avoid double-counting if already indexed; take max between index count and history count
      countMap.set(r.category, Math.max(countMap.get(r.category) || 0, Number(r.cnt)));
    }
  }

  const totalMap = new Map<string, number>();
  for (const r of totalIndexRows.results) {
    if (r.category) totalMap.set(r.category, Number(r.cnt));
  }

  const weeklyMap = new Map<string, number>();
  for (const r of weeklyJobRows.results) {
    if (r.category) weeklyMap.set(r.category, Number(r.cnt));
  }

  const scheduledMap = new Map<string, number>();
  for (const r of scheduledRows.results) {
    if (r.category) scheduledMap.set(r.category, Number(r.cnt));
  }

  const enabledCats = catRows.results.filter((c) => Boolean(c.is_enabled));
  const totalWeight = enabledCats.reduce((acc, c) => acc + Math.max(0.01, Number(c.target_weight || 1)), 0);

  let totalRecentArticles = 0;
  for (const c of enabledCats) {
    totalRecentArticles += (countMap.get(c.dentalfy_name) || 0) + (scheduledMap.get(c.dentalfy_name) || 0);
  }

  const nowMs = Date.now();
  const items: CategoryBalanceItem[] = catRows.results.map((c) => {
    const isEnabled = Boolean(c.is_enabled);
    const recentCount = countMap.get(c.dentalfy_name) || 0;
    const scheduledCount = scheduledMap.get(c.dentalfy_name) || 0;
    const effectiveCount = recentCount + scheduledCount;
    const weeklyCount = weeklyMap.get(c.dentalfy_name) || 0;
    const weight = Math.max(0.01, Number(c.target_weight || 1));

    const targetSharePercent = isEnabled && totalWeight > 0 ? (weight / totalWeight) * 100 : 0;
    const actualSharePercent =
      isEnabled && totalRecentArticles > 0 ? (effectiveCount / totalRecentArticles) * 100 : 0;

    // Deficit: positive when underrepresented, negative when overrepresented
    const deficitPercent = isEnabled
      ? totalRecentArticles === 0
        ? targetSharePercent
        : targetSharePercent - actualSharePercent
      : -100;

    let isCoolingDown = false;
    let cooldownRemainingHours = 0;
    if (c.last_generated_at && c.cooldown_hours > 0) {
      const lastGenMs = parseDbUtc(c.last_generated_at);
      const elapsedHrs = lastGenMs !== null ? (nowMs - lastGenMs) / 3600_000 : Infinity;
      if (elapsedHrs >= 0 && elapsedHrs < c.cooldown_hours) {
        isCoolingDown = true;
        cooldownRemainingHours = Math.ceil(c.cooldown_hours - elapsedHrs);
      }
    }
    const maxWeeklyReached = c.max_frequency_per_week > 0 && weeklyCount >= c.max_frequency_per_week;

    let subtopics: string[] = [];
    try {
      const parsed = JSON.parse(c.subtopics_json || "[]");
      if (Array.isArray(parsed)) subtopics = parsed;
    } catch {
      subtopics = [];
    }

    // Weighted selection score: deficit is primary driver, plus priority boost, minus penalties for cooldown/weekly cap
    const selectionScore = !isEnabled
      ? -9999
      : deficitPercent * 2 +
        Number(c.priority || 50) * 0.1 +
        (recentCount === 0 ? 15 : 0) -
        (isCoolingDown ? 500 : 0) -
        (maxWeeklyReached ? 500 : 0);

    return {
      id: c.id,
      dentalfyCategoryId: c.dentalfy_category_id,
      dentalfyName: c.dentalfy_name,
      dentalfySlug: c.dentalfy_slug,
      automationLabel: c.automation_label,
      isEnabled,
      priority: Number(c.priority || 50),
      targetWeight: Number(c.target_weight || 10),
      targetSharePercent: Number(targetSharePercent.toFixed(1)),
      actualSharePercent: Number(actualSharePercent.toFixed(1)),
      recentArticleCount: recentCount,
      totalArticleCount: Math.max(recentCount, totalMap.get(c.dentalfy_name) || 0),
      scheduledCount,
      maxFrequencyPerWeek: Number(c.max_frequency_per_week || 5),
      cooldownHours: Number(c.cooldown_hours || 24),
      deficitPercent: Number(deficitPercent.toFixed(1)),
      isCoolingDown: isCoolingDown || maxWeeklyReached,
      cooldownRemainingHours,
      lastGeneratedAt: c.last_generated_at,
      categoryInstructions: c.category_instructions || "",
      subtopics,
      selectionScore: Number(selectionScore.toFixed(2)),
    };
  });

  const eligibleRanked = items
    .filter((i) => i.isEnabled && !i.isCoolingDown)
    .sort((a, b) => b.selectionScore - a.selectionScore);

  const fallbackEnabled = items
    .filter((i) => i.isEnabled)
    .sort((a, b) => b.deficitPercent - a.deficitPercent);

  return {
    windowDays: safeWindow,
    totalRecentArticles,
    totalWeight: Number(totalWeight.toFixed(2)),
    categories: items.sort((a, b) => b.deficitPercent - a.deficitPercent),
    recommendedCategory: eligibleRanked[0] || fallbackEnabled[0] || null,
  };
}
