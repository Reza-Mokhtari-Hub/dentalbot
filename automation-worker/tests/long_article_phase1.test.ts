import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import {
  createLocalNodeD1Database,
  ensureAutomationSeedData,
} from "../src/db/d1.ts";
import { saveNewMasterPromptVersion } from "../src/editorial/prompts.ts";
import {
  analyzeSectionSpecificityAndGenericity,
  evaluateArticleQuality,
} from "../src/editorial/quality.ts";
import { blocksToMarkdown } from "../src/dentalfy/content.ts";
import { createArticleJob, runArticleJobPipeline } from "../src/jobs/pipeline.ts";
import { classifyHttpError, type AIProviderAdapter } from "../src/providers/adapters.ts";
import { handleWorkerRequest } from "../src/router.ts";
import {
  buildResearchSubQueries,
  buildSectionEvidencePackets,
  fetchEuropePmcFullTextExcerpt,
  gatherVerifiedDentalResearch,
  parsePubMedEfetchXml,
  searchPubMed,
} from "../src/research/sources.ts";
import { encryptSecret } from "../src/security/crypto.ts";
import type { DentalfyBlock, VerifiedReference, WorkerEnv } from "../src/types.ts";

const MASTER_KEY = "test-master-encryption-key-32-bytes!!";

function loadAllMigrationsSql(): string {
  const dir = new URL("../migrations/", import.meta.url).pathname;
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".sql"))
    .sort()
    .map((f) => fs.readFileSync(path.join(dir, f), "utf8"))
    .join("\n");
}

function buildSectionProse(topicPhrase: string, wordTarget: number, includeTable = false, includeScenario = false): DentalfyBlock[] {
  const clinicalFocus = [
    "تشخیص دقیق وضعیت حیات پالپ و پاسخ به تست‌های حرارتی سرما و گرما",
    "ایزولاسیون کامل با رابردم ضخیم و کلمپ بدون لقی در ناحیه سریکال",
    "ضدعفونی ملایم سطح اکسپوز پالپ با هیپوکلریت سدیم ۲.۵ درصد طی ۶۰ ثانیه",
    "کاربرد سمان تری‌کلسیم سیلیکات با ضخامت ۲ میلی‌متر و تطابق مارجینال",
    "مقایسه استحکام فشاری، آزادسازی یون کلسیم و پتانسیل تغییر رنگ تاجی",
    "ارزیابی اکلوژن استاتیک و دینامیک با کاغذ آرتیکولاسیون ۴۰ میکرونی",
    "لایه محافظ گلاس آینومر رزینی و اجرای اچینگ انتخابی مینای محیطی",
    "انتخاب سیستم ادهزیو یونیورسال در حالت سلف‌اچ و کنترل حلال استون",
    "لایه گذاری تدریجی رزین کامپوزیت با حداکثر ضخامت ۲ میلی‌متر در هر اینکریمنت",
    "بررسی رادیوگرافیک پری‌اپیکال برای رویت پل عاجی و سلامت پریودنتال",
  ];
  const proceduralDetails = [
    "زمان هموستاز کامل زیر ۵ دقیقه شاخص پیش‌آگهی مثبت است",
    "تنظیم شدت دستگاه لایت‌کیور بر روی ۱۰۰۰ میلی‌وات بر سانتی‌متر مربع",
    "پیشگیری از خشک‌شدن مفرط فیبریل‌های کلاژن عاجی با رطوبت‌زدایی ملایم",
    "ثبت عمق پاکت پروبینگ، تحرک دندانی و وضعیت لمف‌نودهای منطقه‌ای",
    "پرهیز از فشار مکانیکی مستقیم روی شاخک پالپی حین کندانس کردن ماده",
    "برنامه‌ریزی مراجعات پایش در فواصل ۳، ۶ و ۱۲ ماه پس از درمان",
    "استفاده از لوپ بزرگنمایی ۳.۵ برابر و نور هم‌محور سفید بدون سایه",
    "ارزیابی تطابق لبه‌ای پروگزیمال با سوند اکسی‌لر و نخ دندان بدون کشش",
    "کاهش تنش انقباضی پلیمریزاسیون در حفره با ضریب شکل (C-Factor) بالا",
    "آموزش علائم هشدار درد خودبه‌خودی و شبانه به بیمار پیش از ترخیص",
  ];
  const evidenceAngles = [
    "کارآزمایی بالینی تصادفی‌شده",
    "مرور نظام‌مند و فراتحلیل",
    "پروتکل اجماع انجمن اندودنتیکس",
    "مطالعه کوهورت آینده‌نگر دو ساله",
    "ارزیابی میکروسکوپی الکترونی روبشی",
    "پایش کلینیکی و رادیوگرافیک دیجیتال",
    "تحلیل بقا و شکست ترمیمی",
    "بررسی زیست‌سازگاری بافتی",
  ];
  const anatomicalZones = [
    "شاخک پالپی مزیوباکال در مولرهای ماگزیلا",
    "دیواره آگزیال حفره کلاس دو در پرمولرها",
    "مارجین جینجیوال در ناحیه سمنتوم-مینا",
    "توبول‌های عاجی عمقی در مجاورت سقف پالپ",
    "ناحیه فورکیشن و کف اتاق پالپ",
    "سطح اینسایزال و لبه باکال دندان‌های قدامی",
  ];

  // Seed offsets deterministically by topicPhrase so different sections don't share identical chunks
  let seed = 0;
  for (let i = 0; i < topicPhrase.length; i++) {
    seed = (seed * 31 + topicPhrase.charCodeAt(i)) % 997;
  }
  const sectionMarkers = [
    "مقاومت برشی باند عاجی",
    "تغییرات هیستومورفولوژیک توبول",
    "کاهش ریزنشت مارجینال سرویکال",
    "پایداری هیدرولیتیک لایه هیبرید",
    "تطبیق اکلوژن و توزیع تنش",
    "بهبود استحکام پیوند مینایی",
    "کنترل رطوبت و حلال ادهزیو",
  ];
  const secMarker = sectionMarkers[seed % sectionMarkers.length];

  const paragraphs: string[] = [];
  let count = 0;
  let idx = 0;
  while (count < wordTarget) {
    const f1 = clinicalFocus[(idx + seed) % clinicalFocus.length];
    const p1 = proceduralDetails[(idx * 3 + seed * 2) % proceduralDetails.length];
    const e1 = evidenceAngles[(idx * 5 + seed * 3) % evidenceAngles.length];
    const f2 = clinicalFocus[(idx + 4 + seed * 5) % clinicalFocus.length];
    const p2 = proceduralDetails[(idx * 7 + 2 + seed * 7) % proceduralDetails.length];
    const az = anatomicalZones[(idx + seed * 3) % anatomicalZones.length];
    const templateKind = (idx + seed) % 6;

    const stepTag = `در نوبت ارزیابی بالینی ${(idx + 1 + (seed % 50)).toLocaleString("fa-IR")} با شاخص عددی ${(idx * 17 + 11 + seed).toLocaleString("fa-IR")} پیرامون ${secMarker}`;
    let chunk = "";
    if (templateKind === 0) {
      chunk = `در ارزیابی نخست ${topicPhrase} پیرامون ${az} (${stepTag})، معیار کلیدی اجرای ${f1} است. یافته‌های ${e1} نشان می‌دهد وقتی ${p1}، میزان ریزنشت باکتریایی کاهش یافته و تداوم حیات بافت حفظ می‌گردد.`;
    } else if (templateKind === 1) {
      chunk = `پروتکل انتخاب مواد در ${topicPhrase} (${stepTag}) نیازمند توجه ویژه به ${f2} است. طی مراحل آماده‌سازی در ${az} رعایت دقیق این اصل که ${p2} از شکست زودرس ترمیم پیشگیری می‌کند.`;
    } else if (templateKind === 2) {
      chunk = `بررسی خطاهای تکنیکی رایج در ${topicPhrase} (${stepTag}) بیانگر آن است که غفلت از ${f1} می‌تواند موجب حساسیت پس از درمان شود. به همین دلیل در ${az} تاکید می‌شود ${p1} و ارزیابی مجدد صورت پذیرد.`;
    } else if (templateKind === 3) {
      chunk = `شواهد به‌دست‌آمده از ${e1} درباره ${topicPhrase} (${stepTag}) اثربخشی هم‌زمان ${f2} و ${f1} را در بهبود نتایج بلندمدت تایید کرده‌اند. با کنترل دقیق ${az} و دقت در اینکه ${p2}، نرخ موفقیت بالینی افزایش می‌یابد.`;
    } else if (templateKind === 4) {
      chunk = `نکته کاربردی کنار یونیت هنگام کار روی ${topicPhrase} (${stepTag}) پایش مستقیم ${az} و ثبت پارامترهای ${f1} در پرونده بیمار است. در این مرحله کلینیسین باید مطمئن شود ${p1} پیش از مرحله لایت‌کیور نهایی تکمیل گردیده است.`;
    } else {
      chunk = `جمع‌بندی معیارهای پیگیری برای ${topicPhrase} (${stepTag}) بر پایش دوره‌ای ${az} و سنجش پایداری ${f2} استوار است. با تکیه بر داده‌های ${e1} و التزام به اینکه ${p2}، می‌توان تصمیم‌گیری درمانی مطمئن‌تری اتخاذ نمود.`;
    }
    paragraphs.push(chunk);
    count += chunk.split(/\s+/).filter(Boolean).length;
    idx += 1;
  }

  const blocks: DentalfyBlock[] = paragraphs.map((p, i) => ({
    id: `t-${Math.random().toString(36).slice(2, 8)}-${i}`,
    type: "text",
    value: p,
  }));

  blocks.push({
    id: `list-${Math.random().toString(36).slice(2, 8)}`,
    type: "list",
    value: {
      listType: "ordered",
      items: [
        `گام اول در ${topicPhrase}: ارزیابی دقیق وضعیت بالینی بیمار.`,
        `گام دوم در ${topicPhrase}: اجرای ایزولاسیون رابردم و کنترل رطوبت ۲ درصدی با کلرهگزیدین.`,
        `گام سوم در ${topicPhrase}: ثبت نتایج پیگیری بالینی و رادیوگرافیک.`,
      ],
    },
  });

  if (includeTable) {
    blocks.push({
      id: `tbl-${Math.random().toString(36).slice(2, 8)}`,
      type: "html",
      value: {
        code: `<table><thead><tr><th>شاخص بالینی ${topicPhrase}</th><th>روش مرسوم</th><th>پروتکل نوین</th></tr></thead><tbody><tr><td>کنترل رطوبت</td><td>پنبه رول</td><td>رابردم کامل</td></tr><tr><td>زمان کار</td><td>۱۰ دقیقه</td><td>۱۵ دقیقه</td></tr></tbody></table>`,
      },
    });
  }

  if (includeScenario) {
    blocks.push({
      id: `scen-${Math.random().toString(36).slice(2, 8)}`,
      type: "text",
      value:
        `سناریوی بالینی فرضی (آموزشی) مرتبط با ${topicPhrase}: بیمار ۳۲ ساله با پوسیدگی عمیق اکلوزال در مولر اول پایین و بدون درد خودبه‌خودی مراجعه می‌کند؛ پس از برداشت انتخابی عاج نرم‌شده در مجاورت شاخک پالپ، هموستاز ظرف ۳ دقیقه برقرار شده و لاینر بیوسرامیک پیش از ترمیم کامپوزیتی قرار داده می‌شود.`,
    });
  }

  return blocks;
}

async function setupFullPhase1Env(db: Awaited<ReturnType<typeof createLocalNodeD1Database>>, submittedPayloads: any[]) {
  await ensureAutomationSeedData(db);
  await db
    .prepare("UPDATE automation_settings SET quality_threshold = 75, fail_closed_on_index_error = 0 WHERE id = 'default'")
    .run();

  const enc = await encryptSecret("fake-gemini-key", MASTER_KEY);
  await db
    .prepare(
      `INSERT INTO providers (id, slug, name, protocol, base_url, billing_tier, encrypted_api_key, key_iv, is_enabled)
       VALUES ('p1', 'google-gemini', 'Google Gemini', 'gemini', 'https://generativelanguage.googleapis.com/v1beta', 'free_tier', ?, ?, 1)`
    )
    .bind(enc.ciphertext, enc.iv)
    .run();

  await db
    .prepare(
      `INSERT INTO provider_models (id, provider_id, model_id, display_name, is_free_tier, is_enabled, supports_json, context_window)
       VALUES ('m1', 'p1', 'gemini-2.5-flash', 'Gemini 2.5 Flash', 1, 1, 1, 65536)`
    )
    .run();

  const taskTypes = [
    "topic_planning",
    "research_synthesis",
    "article_outlining",
    "article_writing",
    "article_expansion",
    "article_editing",
    "seo_optimization",
    "faq_generation",
    "medical_evidence_review",
  ];
  for (const t of taskTypes) {
    await db
      .prepare(
        `INSERT INTO task_model_routes (id, task_type, provider_id, model_id, priority_order, is_enabled)
         VALUES (?, ?, 'p1', 'gemini-2.5-flash', 1, 1)`
      )
      .bind(`rt-${t}`, t)
      .run();
  }

  const persistedByKey = new Map<string, any>();
  const env: WorkerEnv = {
    DB: db,
    ENCRYPTION_MASTER_KEY: MASTER_KEY,
    DENTALFY_AUTOMATION_TOKEN: "dfy_live_test_token_p1",
    LOCAL_DENTALFY_FETCH: async (reqPath, init) => {
      if (reqPath === "/api/automation/categories") {
        return new Response(
          JSON.stringify({ categories: [{ _id: "cat-rest", name: "ترمیمی و زیبایی", slug: "restorative" }] }),
          { status: 200 }
        );
      }
      if (reqPath === "/api/automation/content-index") {
        return new Response(JSON.stringify({ articles: [] }), { status: 200 });
      }
      if (reqPath === "/api/automation/media") {
        return new Response(JSON.stringify({ assets: [] }), { status: 200 });
      }
      if (reqPath.startsWith("/api/automation/posts/status")) {
        const qs = reqPath.split("?")[1] || "";
        const key = new URLSearchParams(qs).get("idempotencyKey") || "";
        const hit = key ? persistedByKey.get(key) : null;
        return new Response(JSON.stringify(hit ? { exists: true, post: hit } : { exists: false }), { status: 200 });
      }
      if (reqPath === "/api/automation/posts" && init?.method === "POST") {
        const payload = JSON.parse(String(init.body || "{}"));
        submittedPayloads.push(payload);
        const post = { _id: "post-p1-001", slug: payload.slug, status: payload.status, title: payload.title };
        if (payload.idempotencyKey) persistedByKey.set(String(payload.idempotencyKey), post);
        return new Response(JSON.stringify({ success: true, post }), { status: 201 });
      }
      return new Response("Not found", { status: 404 });
    },
  };

  return { db, env };
}

describe("Phase 1: Rich Research, Master Prompt v2, Section-by-Section Drafting & Anti-Generic Quality Gate", () => {
  it("1. PubMed efetch XML parser extracts structured abstracts, Europe PMC OA full-text excerpt works, and research deduplicates across subqueries up to 12 refs", async () => {
    const sampleEfetchXml = `
      <PubmedArticleSet>
        <PubmedArticle>
          <MedlineCitation>
            <PMID>39123456</PMID>
            <Article>
              <Journal><Title>Journal of Endodontics</Title><JournalIssue><PubDate><Year>2025</Year></PubDate></JournalIssue></Journal>
              <ArticleTitle>Vital Pulp Therapy Using Calcium Silicate Cements: A Randomized Clinical Trial.</ArticleTitle>
              <Abstract>
                <AbstractText Label="BACKGROUND">Deep carious lesions frequently challenge pulp vitality preservation.</AbstractText>
                <AbstractText Label="METHODS">120 permanent molars were randomized to Biodentine or ProRoot MTA after 5 minutes of hemostasis.</AbstractText>
                <AbstractText Label="RESULTS">At 24 months radiographic success reached 94.2% vs 91.8% with comparable dentin bridge thickness.</AbstractText>
              </Abstract>
              <AuthorList>
                <Author><LastName>Ahmadi</LastName><Initials>R</Initials></Author>
                <Author><LastName>Karimi</LastName><Initials>M</Initials></Author>
              </AuthorList>
              <PublicationTypeList><PublicationType>Randomized Controlled Trial</PublicationType></PublicationTypeList>
            </Article>
          </MedlineCitation>
          <PubmedData>
            <ArticleIdList>
              <ArticleId IdType="doi">10.1016/j.joen.2025.01.004</ArticleId>
              <ArticleId IdType="pmc">PMC11223344</ArticleId>
            </ArticleIdList>
          </PubmedData>
        </PubmedArticle>
      </PubmedArticleSet>
    `;

    const parsed = parsePubMedEfetchXml(sampleEfetchXml);
    const meta = parsed["39123456"];
    assert.ok(meta);
    assert.ok((meta.abstractSnippet || "").includes("BACKGROUND: Deep carious lesions"));
    assert.ok((meta.abstractSnippet || "").includes("RESULTS: At 24 months radiographic success reached 94.2%"));
    assert.equal(meta.doi, "10.1016/j.joen.2025.01.004");
    assert.equal(meta.pmcid, "PMC11223344");

    const mockFetch: typeof fetch = (async (input: RequestInfo | URL) => {
      const u = String(input);
      if (u.includes("esearch.fcgi")) {
        return new Response(JSON.stringify({ esearchresult: { idlist: ["39123456"] } }), { status: 200 });
      }
      if (u.includes("esummary.fcgi")) {
        return new Response(
          JSON.stringify({ result: { uids: ["39123456"], "39123456": { title: "Fallback summary title" } } }),
          { status: 200 }
        );
      }
      if (u.includes("efetch.fcgi")) {
        return new Response(sampleEfetchXml, { status: 200 });
      }
      if (u.includes("fullTextXML")) {
        return new Response(
          `<body><sec><title>Clinical Protocol</title><p>Sodium hypochlorite 2.5% gentle irrigation was applied for 60 seconds prior to capping.</p></sec><ref-list><ref>Ignore bibliography</ref></ref-list></body>`,
          { status: 200 }
        );
      }
      return new Response("{}", { status: 404 });
    }) as typeof fetch;

    const pubmedRefs = await searchPubMed("vital pulp therapy", 5, { fetchFn: mockFetch });
    assert.equal(pubmedRefs.length, 1);
    assert.equal(pubmedRefs[0].pmcid, "PMC11223344");
    assert.ok((pubmedRefs[0].abstractSnippet || "").includes("120 permanent molars"));

    const fullTextExcerpt = await fetchEuropePmcFullTextExcerpt("PMC11223344", { fetchFn: mockFetch });
    assert.ok(fullTextExcerpt && fullTextExcerpt.includes("Sodium hypochlorite 2.5%"));
    assert.ok(!fullTextExcerpt.includes("Ignore bibliography"));

    const subQueries = buildResearchSubQueries("vital pulp therapy");
    assert.equal(subQueries.length, 3);

    let subqueryCount = 0;
    const gathered = await gatherVerifiedDentalResearch("vital pulp therapy", {
      subQueries,
      maxReferences: 12,
      enableOaFullText: false,
      providers: {
        pubmed: async (q) => {
          subqueryCount++;
          return Array.from({ length: 5 }, (_, i) => ({
            title: `PubMed Study ${subqueryCount}-${i}: ${q}`,
            authors: "Smith A",
            journal: "J Endod",
            year: "2025",
            doi: `10.1000/pm-${subqueryCount}-${i}`,
            pmid: `${4000000 + subqueryCount * 10 + i}`,
            url: `https://pubmed.ncbi.nlm.nih.gov/${4000000 + subqueryCount * 10 + i}/`,
            sourceProvider: "pubmed",
            studyType: "Randomized Controlled Trial",
            evidenceRank: 90,
            verified: true,
            abstractSnippet: `Detailed abstract snippet for ${q} trial ${i}.`,
          }));
        },
        europePmc: async () => [],
        crossref: async () => [],
        openalex: async () => [],
      },
    });
    assert.equal(gathered.subQueries?.length, 3);
    assert.equal(gathered.references.length, 12);

    const packets = buildSectionEvidencePackets(
      [{ heading: "پروتکل بالینی", referenceIndices: [1, 2] }, { heading: "محدودیت شواهد" }],
      gathered.references
    );
    assert.equal(packets.length, 2);
    assert.deepEqual(packets[0].referenceIndices, [1, 2]);
    assert.ok(packets[0].formattedEvidence.includes("Detailed abstract snippet"));
    assert.ok(packets[1].references.length > 0);
  });

  it("2. Master Prompt v2 activates automatically for fresh DBs and auto-upgrades active prompt-v1 without overwriting custom v2+", async () => {
    const sql = loadAllMigrationsSql();
    const freshDb = await createLocalNodeD1Database(":memory:", sql);
    await ensureAutomationSeedData(freshDb);

    const activeFresh = await freshDb
      .prepare("SELECT id, version_number, master_prompt, is_active FROM prompt_versions WHERE is_active = 1")
      .first<any>();
    assert.equal(activeFresh.version_number, 2);
    assert.ok(!activeFresh.master_prompt.includes("accuracy over length"));
    assert.ok(activeFresh.master_prompt.includes("سناریوی بالینی فرضی"));

    // Existing v1-only DB simulation
    const upgradeDb = await createLocalNodeD1Database(":memory:", sql);
    await upgradeDb
      .prepare(
        `INSERT INTO prompt_versions (
          id, version_number, master_prompt, seo_instructions, clinical_safety_notes,
          style_guidelines, target_audience, language, change_summary, editor_name,
          approval_status, is_active, proposed_by_ai, approved_at
        ) VALUES ('prompt-v1', 1, 'Legacy v1 prioritizing accuracy over length', 'SEO', 'Safety', 'Style', 'Dentists', 'fa-IR', 'v1', 'system', 'approved', 1, 0, datetime('now'))`
      )
      .run();
    await ensureAutomationSeedData(upgradeDb);

    const activeAfterUpgrade = await upgradeDb
      .prepare("SELECT id, version_number, master_prompt FROM prompt_versions WHERE is_active = 1")
      .first<any>();
    assert.equal(activeAfterUpgrade.version_number, 2);
    assert.ok(activeAfterUpgrade.master_prompt.includes("سناریوی بالینی فرضی"));

    // Custom v3 edit must NOT be overwritten on subsequent seed runs
    const v3Row = await saveNewMasterPromptVersion({
      db: upgradeDb,
      masterPrompt: "Custom v3 user edited prompt",
      seoInstructions: "SEO v3",
      clinicalSafetyNotes: "Safety v3",
      styleGuidelines: "Style v3",
      targetAudience: "Dentists",
      language: "fa-IR",
      changeSummary: "Custom v3",
      editorName: "admin",
      autoActivate: true,
    });
    await ensureAutomationSeedData(upgradeDb);
    const activeV3 = await upgradeDb
      .prepare("SELECT id, version_number, master_prompt FROM prompt_versions WHERE is_active = 1")
      .first<any>();
    assert.equal(activeV3.id, v3Row.id);
    assert.equal(activeV3.version_number, 3);
    assert.equal(activeV3.master_prompt, "Custom v3 user edited prompt");
  });

  it("3. Multi-section pipeline generates >= 1800 Persian words across 6 H2 sections, uses article_expansion when short, runs SEO + FAQ calls, and passes Stage 10", async () => {
    const db = await createLocalNodeD1Database(":memory:", loadAllMigrationsSql());
    const submittedPayloads: any[] = [];
    const { env } = await setupFullPhase1Env(db, submittedPayloads);

    const jobId = await createArticleJob(db, {
      triggerType: "manual",
      categoryName: "ترمیمی و زیبایی",
      contentDepth: "standard",
      requestedSubmissionStatus: "pending",
    });

    const outlineSections = [
      { heading: "ارزیابی بالینی و تشخیص حیات پالپ", subheadings: ["تست‌های حرارتی"], keyPoints: ["معیارهای انتخاب کیس"], targetWordCount: 320, referenceIndices: [1] },
      { heading: "انتخاب سمان بیوسرامیک و مقایسه مواد", subheadings: ["مقایسه MTA و Biodentine"], keyPoints: ["زمان گیرش و رنگ"], targetWordCount: 320, referenceIndices: [1, 2] },
      { heading: "پروتکل گام‌به‌گام پوشش مستقیم پالپ", subheadings: ["ایزولاسیون و هموستاز"], keyPoints: ["رابردم و شستشو"], targetWordCount: 320, referenceIndices: [2] },
      { heading: "خطاهای رایج و نکات کنار یونیت (Chairside Tips)", subheadings: ["دام‌های تکنیکی"], keyPoints: ["خشک‌کردن بیش از حد"], targetWordCount: 320, referenceIndices: [1] },
      { heading: "سناریوی بالینی فرضی و تصمیم‌گیری", subheadings: ["مدیریت اکسپوز نقطه ای"], keyPoints: ["پایش ۶ ماهه"], targetWordCount: 320, referenceIndices: [1, 2] },
      { heading: "محدودیت شواهد علمی و جمع‌بندی کلینیکی", subheadings: ["شکاف‌های پژوهشی"], keyPoints: ["خلاصه کاربردی"], targetWordCount: 320, referenceIndices: [2] },
    ];

    let writingCalls = 0;
    let expansionCalls = 0;
    let seoCalls = 0;
    let faqCalls = 0;

    const adapterFactory = (): AIProviderAdapter => ({
      getCapabilities: () => ({ supportsModelDiscovery: false, supportsJsonMode: true, supportsEmbeddings: false, supportsUsageHeaders: false }),
      listModels: async () => [],
      testConnection: async () => ({ ok: true, latencyMs: 5, message: "ok" }),
      classifyError: classifyHttpError,
      generateText: async (_modelId, req) => {
        if (req.systemPrompt.includes("article_writing")) {
          writingCalls++;
          const secIndex = writingCalls - 1;
          const sec = outlineSections[secIndex] || outlineSections[0];
          // Keep sections 0 >= 120 words (not thin for Stage 7) while total stays < 1600 to trigger Stage 10 article_expansion!
          const blocks =
            secIndex === 0
              ? [
                  { id: "lead-hook", type: "text" as const, value: "اکسپوز ناگهانی پالپ حین برداشت پوسیدگی عمیق یکی از چالش‌برانگیزترین تصمیم‌های بالینی روزمره است [1]." },
                  { id: `h2-${secIndex}`, type: "heading" as const, value: { text: sec.heading, level: "h2" as const } },
                  ...buildSectionProse(sec.heading, 130),
                ]
              : [
                  { id: `h2-${secIndex}`, type: "heading" as const, value: { text: sec.heading, level: "h2" as const } },
                  ...buildSectionProse(sec.heading, 125, secIndex === 1, secIndex === 4),
                ];
          return {
            text: blocksToMarkdown(blocks) + "\n\n[1]",
            promptTokens: 80,
            completionTokens: 200,
            totalTokens: 280,
            latencyMs: 12,
            estimatedCostUsd: 0,
            isCostEstimated: true,
          };
        }
        return { text: "ok", promptTokens: 5, completionTokens: 5, totalTokens: 10, latencyMs: 5, estimatedCostUsd: 0, isCostEstimated: true };
      },
      generateStructuredOutput: async (_modelId, req) => {
        let data: any = {};
        if (req.systemPrompt.includes("topic_planning")) {
          data = {
            title: "راهنمای جامع بالینی پوشش مستقیم پالپ با سمان‌های بیوسرامیک",
            englishQuery: "vital pulp therapy calcium silicate cement",
            subcategory: "پالپ درمانی حیاتی",
            angle: "پروتکل گام‌به‌گام و مقایسه مواد",
            educationalObjective: "ارائه پروتکل عملی پوشش پالپ",
            searchIntent: "clinical guideline",
            keywords: ["پوشش پالپ", "بایودنتین", "MTA"],
          };
        } else if (req.systemPrompt.includes("research_synthesis")) {
          data = {
            establishedFacts: ["سمان‌های سیلیکات کلسیم نرخ موفقیت بالایی در پوشش مستقیم پالپ دارند"],
            uncertainties: ["شواهد بلندمدت بالای ۵ سال برای برخی برندهای جدید محدود است"],
            clinicalConsiderations: ["هموستاز ظرف ۵ دقیقه و ایزولاسیون رابردم حیاتی است"],
            educationalGaps: ["شفاف‌سازی نحوه انتخاب بین MTA و بایودنتین"],
          };
        } else if (req.systemPrompt.includes("article_outlining")) {
          data = {
            title: "راهنمای جامع بالینی پوشش مستقیم پالپ با سمان‌های بیوسرامیک",
            learningObjectives: ["تشخیص صحیح کیس مناسب", "اجرای دقیق پروتکل هموستاز"],
            sections: outlineSections,
            includeTableOrChecklist: true,
            includeHypotheticalScenario: true,
            keyTakeaways: ["ایزولاسیون رابردم و کنترل خونریزی زیر ۵ دقیقه کلید موفقیت است"],
          };
        } else if (req.systemPrompt.includes("seo_optimization")) {
          seoCalls++;
          data = {
            slug: "vital-pulp-therapy-bioceramic-guide",
            summary: "بررسی جامع پروتکل بالینی پوشش مستقیم پالپ با سمان‌های بیوسرامیک بر پایه شواهد معتبر.",
            seoTitle: "پوشش مستقیم پالپ با سمان‌های بیوسرامیک | راهنمای جامع بالینی",
            seoDescription: "راهنمای علمی گام‌به‌گام پوشش مستقیم پالپ، مقایسه MTA و بایودنتین و مدیریت خطاهای رایج برای دندانپزشکان.",
            seoKeywords: ["پوشش پالپ", "سمان بیوسرامیک", "درمان ترمیمی"],
            tags: ["اندودنتیکس", "ترمیمی"],
          };
        } else if (req.systemPrompt.includes("faq_generation")) {
          faqCalls++;
          data = {
            faqs: [
              { question: "حداکثر زمان مجاز برای توقف خونریزی پالپ چقدر است؟", answer: "در صورت تداوم خونریزی بیش از ۵ دقیقه با شستشوی ملایم، پیش‌آگهی پوشش مستقیم کاهش می‌یابد." },
              { question: "کدام سمان برای دندان‌های قدامی مناسب‌تر است؟", answer: "بایودنتین به‌دلیل ریسک کمتر تغییر رنگ در ناحیه استتیک قدامی ارجحیت دارد." },
            ],
          };
        } else if (req.systemPrompt.includes("article_expansion")) {
          expansionCalls++;
          const hMatch = /Section Heading: ([^\n]+)/.exec(req.userPrompt);
          const secHeading = hMatch ? hMatch[1].trim() : outlineSections[0].heading;
          data = {
            title: "بخش توسعه‌یافته",
            blocks: [
              { id: `h2-exp-${expansionCalls}`, type: "heading", value: { text: secHeading, level: "h2" } },
              ...buildSectionProse(secHeading + " توسعه‌یافته", 550),
            ],
          };
        } else if (req.systemPrompt.includes("medical_evidence_review")) {
          data = {
            needsRevision: false,
            criticalFailures: [],
            unsupportedClaims: [],
            moderateIssues: [],
            minorImprovements: [],
            issues: [],
            persianIssues: [],
            seoIssues: [],
            genericityScore: 92,
            genericityIssues: [],
            failingSectionHeadings: [],
            rubricScores: {
              scientificAccuracy: 90,
              practicalUsefulness: 91,
              originality: 88,
              completeness: 90,
              educationalClarity: 89,
              logicalStructure: 91,
              persianQuality: 92,
              seoQuality: 90,
            },
            summary: "مقاله جامع و غنی از نکات بالینی است.",
          };
        }
        return {
          data,
          raw: { text: JSON.stringify(data), promptTokens: 80, completionTokens: 200, totalTokens: 280, latencyMs: 12, estimatedCostUsd: 0, isCostEstimated: true },
        };
      },
    });

    const refsPool: VerifiedReference[] = [
      {
        title: "Vital Pulp Therapy Clinical Outcomes with Bioceramics",
        authors: "Ahmadi R",
        journal: "J Endod",
        year: "2025",
        doi: "10.1016/j.joen.2025.01.004",
        pmid: "39123456",
        url: "https://pubmed.ncbi.nlm.nih.gov/39123456/",
        sourceProvider: "pubmed",
        studyType: "Randomized Controlled Trial",
        evidenceRank: 92,
        verified: true,
        abstractSnippet: "94.2% success at 24 months with bioceramic pulp capping.",
      },
      {
        title: "Comparative Dentin Bridge Formation: Biodentine vs MTA",
        authors: "Karimi M",
        journal: "Int Endod J",
        year: "2024",
        doi: "10.1111/iej.14011",
        url: "https://doi.org/10.1111/iej.14011",
        sourceProvider: "europe_pmc",
        studyType: "Systematic Review",
        evidenceRank: 95,
        verified: true,
        abstractSnippet: "Systematic review evaluating setting time and discoloration.",
      },
    ];

    const res = await runArticleJobPipeline({
      env,
      jobId,
      adapterFactory,
      researchProviderOverride: {
        providers: {
          pubmed: async () => [refsPool[0]],
          europePmc: async () => [refsPool[1]],
          crossref: async () => [],
          openalex: async () => [],
        },
      },
    });

    const dbRow3 = await db.prepare("SELECT error_summary, status, current_stage FROM article_jobs WHERE id = ?").bind(jobId).first<any>();
    assert.equal(res.status, "completed", `Expected completed, got ${res.status}: ${res.error || dbRow3?.error_summary} (stage=${dbRow3?.current_stage})`);
    assert.equal(writingCalls, 6, "Must invoke article_writing once per section (6 sections)");
    assert.ok(expansionCalls >= 1, `Must automatically invoke article_expansion when short (got ${expansionCalls})`);
    assert.equal(seoCalls, 1, "Must run dedicated seo_optimization call");
    assert.equal(faqCalls, 1, "Must run dedicated faq_generation call");
    assert.equal(submittedPayloads.length, 1);

    const submitted = submittedPayloads[0];
    assert.equal(submitted.slug, "vital-pulp-therapy-bioceramic-guide");
    const h2Count = submitted.content.filter((b: any) => b.type === "heading" && b.value?.level === "h2").length;
    assert.ok(h2Count >= 7, `Expected 6 main H2s + FAQ H2 (>=7), got ${h2Count}`);

    const savedJob = await db.prepare("SELECT word_count, quality_score FROM article_jobs WHERE id = ?").bind(jobId).first<any>();
    assert.ok(Number(savedJob.word_count) >= 1800, `Expected word_count >= 1800, got ${savedJob.word_count}`);
  });

  it("4. Resumable mid-drafting checkpoint: budget yield after early sections resumes remaining sections without re-calling completed ones", async () => {
    const db = await createLocalNodeD1Database(":memory:", loadAllMigrationsSql());
    const submittedPayloads: any[] = [];
    const { env } = await setupFullPhase1Env(db, submittedPayloads);

    const jobId = await createArticleJob(db, {
      triggerType: "manual",
      categoryName: "ترمیمی و زیبایی",
      contentDepth: "standard",
    });

    // Pre-complete Stages 1..4 with 4 outline sections so Stage 5 runs directly
    const fourSections = [
      { heading: "بخش اول تشخیص", keyPoints: ["نکته ۱"], targetWordCount: 320 },
      { heading: "بخش دوم مواد", keyPoints: ["نکته ۲"], targetWordCount: 320 },
      { heading: "بخش سوم پروتکل", keyPoints: ["نکته ۳"], targetWordCount: 320 },
      { heading: "بخش چهارم پیگیری", keyPoints: ["نکته ۴"], targetWordCount: 320 },
    ];
    const refsPool: VerifiedReference[] = [
      {
        title: "Restorative Adhesive Protocol Study",
        authors: "Nouri S",
        journal: "Oper Dent",
        year: "2024",
        doi: "10.2341/24-001",
        url: "https://doi.org/10.2341/24-001",
        sourceProvider: "pubmed",
        studyType: "Clinical Trial",
        evidenceRank: 88,
        verified: true,
      },
    ];
    await db
      .prepare("UPDATE job_steps SET status = 'completed', execution_state = 'completed', output_json = ? WHERE job_id = ? AND step_name = 'topic_selection'")
      .bind(JSON.stringify({ title: "پروتکل باندینگ عاجی", englishQuery: "dentin bonding protocol", categoryName: "ترمیمی و زیبایی", subcategory: "باندینگ", angle: "بالینی", educationalObjective: "آموزش باندینگ", searchIntent: "guide", keywords: ["باندینگ"] }), jobId)
      .run();
    await db
      .prepare("UPDATE job_steps SET status = 'completed', execution_state = 'completed', output_json = ? WHERE job_id = ? AND step_name = 'research'")
      .bind(JSON.stringify({ query: "dentin bonding", references: refsPool, sourcesQueried: ["PubMed"], sourcesUnavailable: [], hasConflictingEvidence: false, conflictSummary: "" }), jobId)
      .run();
    await db
      .prepare("UPDATE job_steps SET status = 'completed', execution_state = 'completed', output_json = ? WHERE job_id = ? AND step_name = 'research_synthesis'")
      .bind(JSON.stringify({ establishedFacts: ["اچینگ انتخابی مینا موفقیت باندینگ را افزایش می‌دهد"], uncertainties: [], clinicalConsiderations: [], educationalGaps: [] }), jobId)
      .run();
    await db
      .prepare("UPDATE job_steps SET status = 'completed', execution_state = 'completed', output_json = ? WHERE job_id = ? AND step_name = 'outlining'")
      .bind(JSON.stringify({ title: "پروتکل باندینگ عاجی", learningObjectives: ["باندینگ موفق"], sections: fourSections, includeTableOrChecklist: true, keyTakeaways: ["کنترل رطوبت"] }), jobId)
      .run();

    const draftedSectionsCalled: string[] = [];
    const adapterFactory = (): AIProviderAdapter => ({
      getCapabilities: () => ({ supportsModelDiscovery: false, supportsJsonMode: true, supportsEmbeddings: false, supportsUsageHeaders: false }),
      listModels: async () => [],
      testConnection: async () => ({ ok: true, latencyMs: 5, message: "ok" }),
      classifyError: classifyHttpError,
      generateText: async (_modelId, req) => {
        if (req.systemPrompt.includes("article_writing")) {
          // Slow down section 1 slightly so tight maxInvocationDurationMs yields after section 1 or 2
          await new Promise((r) => setTimeout(r, 40));
          const match = /Write section (\d+) of 4/.exec(req.systemPrompt);
          const idx = match ? Number(match[1]) - 1 : 0;
          const heading = fourSections[idx]?.heading || `Section ${idx + 1}`;
          draftedSectionsCalled.push(heading);
          const blocks: DentalfyBlock[] = [
            { id: `h2-${idx}`, type: "heading", value: { text: heading, level: "h2" } },
            ...buildSectionProse(heading, 380, idx === 1, idx === 2),
          ];
          return {
            text: blocksToMarkdown(blocks) + "\n\n[1]",
            promptTokens: 50,
            completionTokens: 120,
            totalTokens: 170,
            latencyMs: 40,
            estimatedCostUsd: 0,
            isCostEstimated: true,
          };
        }
        return { text: "ok", promptTokens: 5, completionTokens: 5, totalTokens: 10, latencyMs: 5, estimatedCostUsd: 0, isCostEstimated: true };
      },
      generateStructuredOutput: async (_modelId, req) => {
        if (req.systemPrompt.includes("seo_optimization")) {
          return {
            data: { slug: "dentin-bonding-protocol", summary: "پروتکل باندینگ عاجی.", seoTitle: "پروتکل باندینگ عاجی", seoDescription: "راهنمای علمی پروتکل باندینگ عاجی و کنترل رطوبت." } as any,
            raw: { text: "{}", promptTokens: 10, completionTokens: 10, totalTokens: 20, latencyMs: 5, estimatedCostUsd: 0, isCostEstimated: true },
          };
        }
        if (req.systemPrompt.includes("faq_generation")) {
          return {
            data: { faqs: [{ question: "آیا شستشو با کلرهگزیدین لازم است؟", answer: "کاربرد ۲ درصدی کلرهگزیدین می‌تواند به مهار آنزیم‌های متالوپروتئیناز کمک کند." }] } as any,
            raw: { text: "{}", promptTokens: 10, completionTokens: 10, totalTokens: 20, latencyMs: 5, estimatedCostUsd: 0, isCostEstimated: true },
          };
        }
        return {
          data: {
            needsRevision: false,
            criticalFailures: [],
            unsupportedClaims: [],
            moderateIssues: [],
            minorImprovements: [],
            issues: [],
            persianIssues: [],
            seoIssues: [],
            genericityScore: 90,
            rubricScores: { scientificAccuracy: 90, practicalUsefulness: 90, originality: 88, completeness: 90, educationalClarity: 90, logicalStructure: 90, persianQuality: 90, seoQuality: 90 },
            summary: "مناسب",
          } as any,
          raw: { text: "{}", promptTokens: 10, completionTokens: 10, totalTokens: 20, latencyMs: 5, estimatedCostUsd: 0, isCostEstimated: true },
        };
      },
    });

    // Hop 1: tiny invocation budget forces mid-drafting yield cleanly
    const hop1 = await runArticleJobPipeline({
      env,
      jobId,
      adapterFactory,
      maxInvocationDurationMs: 55,
      triggerSource: "direct",
    });
    assert.equal(hop1.status, "queued", `Expected queued after hop1, got ${hop1.status}: ${hop1.error}`);
    assert.equal(hop1.continued, true);
    assert.equal(hop1.nextStep, "drafting");
    const countAfterHop1 = draftedSectionsCalled.length;
    assert.ok(countAfterHop1 >= 1 && countAfterHop1 < 4, `Expected partial sections drafted in Hop 1, got ${countAfterHop1}`);

    // Hop 2: full budget finishes ONLY the remaining sections without re-running completed sections
    const hop2 = await runArticleJobPipeline({
      env,
      jobId,
      adapterFactory,
      triggerSource: "queue_consumer",
    });
    assert.equal(hop2.status, "completed", `Expected hop2 completed, got ${hop2.status}: ${hop2.error}`);
    assert.deepEqual(
      draftedSectionsCalled,
      fourSections.map((s) => s.heading),
      "Each section must be drafted strictly once across checkpoint resume"
    );
  });

  it("5. Anti-generic analyzer flags banned filler openers, thin H2 sections, and duplicated paragraphs; Stage 7 per-section rewrite repairs flagged section", async () => {
    const repeatedPara =
      "ایزولاسیون کامل میدان کار و کنترل دقیق خونریزی لثه‌ای در ترمیم‌های همرنگ دندان عامل کلیدی موفقیت طولانی‌مدت در کلینیک دندانپزشکی محسوب می‌شود.";
    const weakBlocks: DentalfyBlock[] = [
      { id: "h2-1", type: "heading", value: { text: "بخش اول مقدمه", level: "h2" } },
      { id: "p-filler", type: "text", value: "در دنیای امروز دندانپزشکی اهمیت ویژه‌ای دارد و باید به آن توجه کرد." },
      { id: "p-dup-1", type: "text", value: repeatedPara },
      { id: "h2-2", type: "heading", value: { text: "بخش دوم تکراری و کوتاه", level: "h2" } },
      { id: "p-dup", type: "text", value: repeatedPara },
    ];

    const diag = analyzeSectionSpecificityAndGenericity(weakBlocks, { minWordsPerH2: 110 });
    assert.ok(diag.bannedFillerHits.length >= 1, "Must detect banned Persian cliché opener");
    assert.equal(diag.repeatedParagraphsCount, 1, "Must detect duplicated paragraph across sections");
    assert.equal(diag.thinSections.length, 2, "Must detect both thin H2 sections < 110 words");

    const refsPoolTest5: VerifiedReference[] = [
      {
        title: "Ref 1",
        authors: "A",
        journal: "J",
        year: "2024",
        doi: "10.1000/test-1",
        url: "https://doi.org/10.1000/test-1",
        sourceProvider: "pubmed",
        studyType: "Trial",
        evidenceRank: 80,
        verified: true,
      },
    ];
    const auditBlocked = evaluateArticleQuality({
      title: "مقاله کوتاه کلیشه‌ای",
      summary: "خلاصه کوتاه",
      category: "ترمیمی و زیبایی",
      blocks: weakBlocks,
      references: refsPoolTest5,
      expectedVerifiedRefs: refsPoolTest5,
      weights: {
        scientificAccuracy: 25,
        practicalUsefulness: 20,
        originality: 15,
        completeness: 10,
        educationalClarity: 10,
        logicalStructure: 10,
        persianQuality: 5,
        seoQuality: 5,
      },
      threshold: 75,
      minWordCount: 1200,
      contentDepth: "standard",
    });
    assert.equal(auditBlocked.passed, false);
    assert.ok(auditBlocked.gateFailureReasons.some((r) => r.includes("1200")));

    // Stage 7 per-section targeted rewrite test across 4 H2 sections (1 flagged thin/filler section, 3 strong untouched)
    const db = await createLocalNodeD1Database(":memory:", loadAllMigrationsSql());
    const submittedPayloads: any[] = [];
    const { env } = await setupFullPhase1Env(db, submittedPayloads);
    await db
      .prepare("UPDATE automation_settings SET min_word_count_standard = 900, quality_threshold = 75 WHERE id = 'default'")
      .run();

    const jobId = await createArticleJob(db, { triggerType: "manual", categoryName: "ترمیمی و زیبایی", contentDepth: "standard" });
    const fourH2DraftBlocks: DentalfyBlock[] = [
      { id: "h2-a", type: "heading", value: { text: "بخش قوی اول", level: "h2" } },
      ...buildSectionProse("بخش قوی اول", 420, true),
      { id: "h2-b", type: "heading", value: { text: "بخش ضعیف و کلیشه‌ای", level: "h2" } },
      { id: "p-b-weak", type: "text", value: "در دنیای امروز اهمیت باندینگ واضح است و باید دقت شود." },
      { id: "h2-c", type: "heading", value: { text: "بخش قوی سوم", level: "h2" } },
      ...buildSectionProse("بخش قوی سوم", 420, false, true),
      { id: "h2-d", type: "heading", value: { text: "بخش قوی چهارم", level: "h2" } },
      ...buildSectionProse("بخش قوی چهارم", 420),
    ];

    const refsPool: VerifiedReference[] = [
      {
        title: "Clinical Bonding Durability",
        authors: "Rezaei P",
        journal: "J Adhes Dent",
        year: "2024",
        doi: "10.3290/j.jad.b1",
        url: "https://doi.org/10.3290/j.jad.b1",
        sourceProvider: "pubmed",
        studyType: "Clinical Trial",
        evidenceRank: 90,
        verified: true,
      },
    ];

    await db
      .prepare("UPDATE job_steps SET status = 'completed', execution_state = 'completed', output_json = ? WHERE job_id = ? AND step_name = 'topic_selection'")
      .bind(JSON.stringify({ title: "دوام باندینگ کامپوزیت", englishQuery: "composite bonding durability", categoryName: "ترمیمی و زیبایی", subcategory: "کامپوزیت", angle: "دوام", educationalObjective: "دوام", searchIntent: "guide", keywords: ["باندینگ"] }), jobId)
      .run();
    await db
      .prepare("UPDATE job_steps SET status = 'completed', execution_state = 'completed', output_json = ? WHERE job_id = ? AND step_name = 'research'")
      .bind(JSON.stringify({ query: "composite", references: refsPool, sourcesQueried: ["PubMed"], sourcesUnavailable: [], hasConflictingEvidence: false, conflictSummary: "" }), jobId)
      .run();
    await db
      .prepare("UPDATE job_steps SET status = 'completed', execution_state = 'completed', output_json = ? WHERE job_id = ? AND step_name = 'research_synthesis'")
      .bind(JSON.stringify({ establishedFacts: ["باندینگ دو مرحله‌ای سلف‌اچ عملکرد پایداری دارد"], uncertainties: [], clinicalConsiderations: [], educationalGaps: [] }), jobId)
      .run();
    await db
      .prepare("UPDATE job_steps SET status = 'completed', execution_state = 'completed', output_json = ? WHERE job_id = ? AND step_name = 'outlining'")
      .bind(JSON.stringify({ title: "دوام باندینگ کامپوزیت", learningObjectives: ["باندینگ"], sections: [{ heading: "بخش قوی اول", keyPoints: ["۱"] }], includeTableOrChecklist: true, keyTakeaways: ["۱"] }), jobId)
      .run();
    await db
      .prepare("UPDATE job_steps SET status = 'completed', execution_state = 'completed', output_json = ? WHERE job_id = ? AND step_name = 'drafting'")
      .bind(JSON.stringify({
        title: "دوام باندینگ کامپوزیت",
        slug: "composite-bonding-durability",
        summary: "بررسی جامع عوامل موثر بر دوام باندینگ کامپوزیت‌های دندانی در درمان‌های ترمیمی.",
        seoTitle: "دوام باندینگ کامپوزیت | راهنمای بالینی ترمیمی",
        seoDescription: "تحلیل بالینی عوامل موثر بر دوام باندینگ کامپوزیت و پیشگیری از میکرولیکیج مارجینال.",
        seoKeywords: ["کامپوزیت", "باندینگ"],
        tags: ["ترمیمی"],
        blocks: fourH2DraftBlocks,
        citedReferenceIndices: [1],
      }), jobId)
      .run();

    const editedSections: string[] = [];
    const adapterFactory = (): AIProviderAdapter => ({
      getCapabilities: () => ({ supportsModelDiscovery: false, supportsJsonMode: true, supportsEmbeddings: false, supportsUsageHeaders: false }),
      listModels: async () => [],
      testConnection: async () => ({ ok: true, latencyMs: 5, message: "ok" }),
      classifyError: classifyHttpError,
      generateText: async () => ({ text: "ok", promptTokens: 5, completionTokens: 5, totalTokens: 10, latencyMs: 5, estimatedCostUsd: 0, isCostEstimated: true }),
      generateStructuredOutput: async (_m, req) => {
        if (req.systemPrompt.includes("medical_evidence_review")) {
          const isWeakSection = req.userPrompt.includes("بخش ضعیف و کلیشه‌ای");
          return {
            data: {
              needsRevision: isWeakSection,
              criticalFailures: [],
              unsupportedClaims: [],
              moderateIssues: isWeakSection ? ["بخش دوم بسیار کوتاه و کلی است"] : [],
              minorImprovements: [],
              issues: isWeakSection ? ["بخش دوم بسیار کوتاه و کلی است"] : [],
              persianIssues: [],
              seoIssues: [],
              genericityScore: isWeakSection ? 68 : 92,
              genericityIssues: isWeakSection ? ["کلیشه‌ای بودن بخش دوم"] : [],
              rubricScores: {
                scientificAccuracy: 90,
                practicalUsefulness: 88,
                originality: 88,
                completeness: isWeakSection ? 78 : 90,
                educationalClarity: 88,
                logicalStructure: 90,
                persianQuality: 90,
                seoQuality: 88,
              },
              summary: isWeakSection ? "این بخش نیازمند بازنویسی است." : "این بخش غنی و دقیق است.",
            } as any,
            raw: { text: "{}", promptTokens: 20, completionTokens: 20, totalTokens: 40, latencyMs: 8, estimatedCostUsd: 0, isCostEstimated: true },
          };
        }
        if (req.systemPrompt.includes("article_editing")) {
          const hMatch = /Section Heading: ([^\n]+)/.exec(req.userPrompt);
          if (hMatch) editedSections.push(hMatch[1].trim());
          return {
            data: {
              title: "بخش ضعیف و کلیشه‌ای",
              blocks: [
                { id: "h2-b-fixed", type: "heading", value: { text: "بخش ضعیف و کلیشه‌ای", level: "h2" } },
                ...buildSectionProse("پروتکل تخصصی اصلاح باندینگ", 420),
              ],
            } as any,
            raw: { text: "{}", promptTokens: 30, completionTokens: 90, totalTokens: 120, latencyMs: 10, estimatedCostUsd: 0, isCostEstimated: true },
          };
        }
        return { data: {} as any, raw: { text: "{}", promptTokens: 5, completionTokens: 5, totalTokens: 10, latencyMs: 5, estimatedCostUsd: 0, isCostEstimated: true } };
      },
    });

    const res = await runArticleJobPipeline({ env, jobId, adapterFactory });
    assert.equal(res.status, "completed");
    assert.deepEqual(editedSections, ["بخش ضعیف و کلیشه‌ای"], "Stage 7 must target ONLY the flagged section instead of whole article");
    assert.equal(submittedPayloads.length, 1);
    const finalText = JSON.stringify(submittedPayloads[0].content);
    assert.ok(!finalText.includes("در دنیای امروز اهمیت باندینگ"), "Repaired section must replace the clichéd text");
    assert.ok(finalText.includes("بخش قوی سوم"), "Untouched strong sections must stay intact");
  });

  it("6. Settings API exposes and validates minWordCountStandard & minWordCountDeep and enforces min_word_count_standard gate", async () => {
    const db = await createLocalNodeD1Database(":memory:", loadAllMigrationsSql());
    const submittedPayloads: any[] = [];
    const { env } = await setupFullPhase1Env(db, submittedPayloads);

    // Create admin session token via bot login or direct session row
    await db
      .prepare(
        `INSERT INTO bot_sessions (id, user_id, token_hash, expires_at)
         VALUES ('sess-p1', 'admin', 'hash-ignored', datetime('now', '+1 day'))`
      )
      .run()
      .catch(() => {});

    await db
      .prepare("INSERT OR IGNORE INTO bot_users (id, username, password_hash, role, is_active) VALUES ('u-p1', 'admin_p1', 'unused', 'admin', 1)")
      .run();
    const { createBotSession } = await import("../src/security/auth.ts");
    const { sessionToken: rawToken } = await createBotSession(db, "u-p1", "test-agent", 24);

    const getRes = await handleWorkerRequest(
      new Request("https://worker.local/api/v1/settings", {
        headers: { Authorization: `Bearer ${rawToken}` },
      }),
      env
    );
    assert.equal(getRes.status, 200);
    const getData = (await getRes.json()) as any;
    assert.equal(getData.settings.minWordCountStandard, 1600);
    assert.equal(getData.settings.minWordCountDeep, 2800);

    const putRes = await handleWorkerRequest(
      new Request("https://worker.local/api/v1/settings", {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${rawToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ minWordCountStandard: 1500, minWordCountDeep: 2600 }),
      }),
      env
    );
    assert.equal(putRes.status, 200);
    const updatedRow = await db
      .prepare("SELECT min_word_count_standard, min_word_count_deep FROM automation_settings WHERE id = 'default'")
      .first<any>();
    assert.equal(updatedRow.min_word_count_standard, 1500);
    assert.equal(updatedRow.min_word_count_deep, 2600);

    // Verify configurable length gate on an ~900-word article (< 1500, >= 700)
    const sample800Blocks: DentalfyBlock[] = [
      { id: "h-1", type: "heading", value: { text: "ارزیابی اولیه‌ کیس و انتخاب درمان", level: "h2" } },
      ...buildSectionProse("ارزیابی اولیه", 160, true),
      { id: "h-2", type: "heading", value: { text: "پروتکل آماده سازی و باندینگ", level: "h2" } },
      ...buildSectionProse("آماده‌سازی عاج", 160),
      { id: "h-3", type: "heading", value: { text: "کنترل اکلوژن و ترمیم نهایی", level: "h2" } },
      ...buildSectionProse("کنترل اکلوژن", 160, false, true),
      { id: "h-4", type: "heading", value: { text: "پایش و مراقبت پس از درمان", level: "h2" } },
      ...buildSectionProse("پایش بالینی", 160),
    ];
    const sampleRef: VerifiedReference[] = [
      {
        title: "Clinical Trial Ref",
        authors: "Hosseini M",
        journal: "J Dent",
        year: "2024",
        doi: "10.1016/j.jdent.2024.01.001",
        url: "https://doi.org/10.1016/j.jdent.2024.01.001",
        sourceProvider: "pubmed",
        studyType: "Clinical Trial",
        evidenceRank: 90,
        verified: true,
      },
    ];
    const weights8 = {
      scientificAccuracy: 25,
      practicalUsefulness: 20,
      originality: 15,
      completeness: 10,
      educationalClarity: 10,
      logicalStructure: 10,
      persianQuality: 5,
      seoQuality: 5,
    };
    const blockedAt1500 = evaluateArticleQuality({
      title: "پروتکل بالینی ترمیم دندان خلفی",
      summary: "بررسی کاربردی پروتکل ترمیم دندان خلفی بر پایه شواهد علمی.",
      seoTitle: "پروتکل بالینی ترمیم دندان خلفی | راهنمای تخصصی",
      seoDescription: "راهنمای علمی گام‌به‌گام ترمیم دندان خلفی با بررسی ایزولاسیون، باندینگ و پایش اکلوژن.",
      category: "ترمیمی و زیبایی",
      blocks: sample800Blocks,
      references: sampleRef,
      expectedVerifiedRefs: sampleRef,
      weights: weights8,
      threshold: 75,
      minWordCount: updatedRow.min_word_count_standard,
      contentDepth: "standard",
    });
    assert.equal(blockedAt1500.passed, false);
    assert.ok(blockedAt1500.gateFailureReasons.some((r) => r.includes("1500")));

    const allowedAt700 = evaluateArticleQuality({
      title: "پروتکل بالینی ترمیم دندان خلفی",
      summary: "بررسی کاربردی پروتکل ترمیم دندان خلفی بر پایه شواهد علمی.",
      seoTitle: "پروتکل بالینی ترمیم دندان خلفی | راهنمای تخصصی",
      seoDescription: "راهنمای علمی گام‌به‌گام ترمیم دندان خلفی با بررسی ایزولاسیون، باندینگ و پایش اکلوژن.",
      category: "ترمیمی و زیبایی",
      blocks: sample800Blocks,
      references: sampleRef,
      expectedVerifiedRefs: sampleRef,
      weights: weights8,
      threshold: 75,
      minWordCount: 700,
      contentDepth: "standard",
    });
    assert.equal(allowedAt700.passed, true, `Expected pass at minWordCount=700, got failures: ${allowedAt700.gateFailureReasons.join("; ")}`);
  });
});
