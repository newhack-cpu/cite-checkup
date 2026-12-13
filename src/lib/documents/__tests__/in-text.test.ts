import { describe, expect, it } from "vitest";
import { parseReference, parseReferenceList } from "../../verify/extract";
import { SAMPLE_MANUSCRIPT, SAMPLE_REFERENCES } from "../../samples";
import { citationScopeForRef, extractInTextCitations, splitManuscriptParagraphs, splitSentences, stripCitationMarkers } from "../in-text";

describe("in-text citation extraction", () => {
  const refs = parseReferenceList(SAMPLE_REFERENCES);

  it("extracts numeric citations including lists and ranges", () => {
    const body = "早期研究发现 GPT-3.5 的编造引用比例高达 55%[1]。深度学习在图像识别和序列建模领域取得了显著进展[2, 4-5]。不存在的编号[99]不应关联。";
    const items = extractInTextCitations(body, refs);
    expect(items).toHaveLength(2);
    expect(items[0].refIndices).toEqual([1]);
    expect(items[0].cleanClaim).toBe("早期研究发现 GPT-3.5 的编造引用比例高达 55%。");
    expect(items[1].refIndices).toEqual([2, 4, 5]);
  });

  it("matches English and Chinese author-year parenthetical citations", () => {
    const body = "Recent audits quantified fabricated references produced by language models (Walters & Wilder, 2023). 国内机器学习教材系统梳理了监督学习框架（周志华，2016）。";
    const items = extractInTextCitations(body, refs);
    expect(items).toHaveLength(2);
    expect(items[0].refIndices).toEqual([1]);
    expect(items[1].refIndices).toEqual([11]);
  });

  it("按原稿编号查找，倒序和范围仍可溯源；缺号、重号不按行猜", () => {
    const refs = parseReferenceList("[8] Only article eight.\n[2] Only article two.\n[5] First article five.\n[5] Other article five.\n[3] Only article three.");
    const items = extractInTextCitations("本文分别引用报告［８］，以及另一组研究[2]–[5]。这条只引用缺失和冲突的编号[1,4,5]。", refs);
    expect(items).toHaveLength(1);
    expect(items[0].refIndices).toEqual([1, 2, 5]);
    expect(items[0].markerRefIndices).toEqual({ "［８］": [1], "[2]–[5]": [2, 5] });
    expect(items[0].cleanClaim).toBe("本文分别引用报告，以及另一组研究。");
  });

  it("不按无编号列表或历史报告的行号猜来源，仍识别历史原文中的编号", () => {
    const refs = [
      parseReference("Smith, J. (2020). Unnumbered article.", 1),
      parseReference("［７］ Other author, 2021. A numbered article.", 2),
    ];
    const body = "这条引注在书目中没有明确的对应编号[1]。这条引注由原始的文献编号确定[7]。";
    expect(extractInTextCitations(body, refs).map((item) => item.refIndices)).toEqual([[2]]);
    expect(extractInTextCitations(body, refs.slice(0, 1))).toEqual([]);
  });

  it("独立匹配一组内的作者与年份，并支持叙述式作者和显示的标记", () => {
    const refs = parseReferenceList("Smith, J. (2020). First study.\nJones, K. (2021). Second study.\nSmith, J. (2021). Third study.");
    const body = "Published studies documented these effects (Smith, 2020; Jones, 2021). Smith (2020) first reported these measured results. Jones et al. (2021) found additional positive effects.";
    const items = extractInTextCitations(body, refs);
    expect(items.map((item) => item.refIndices)).toEqual([[1, 2], [1], [2]]);
    expect(items[2].markerRefIndices).toEqual({ "Jones et al. (2021)": [2] });
  });

  it("同姓同年的多项不自动归给某一篇；ACL 全名格式可以按姓氏匹配", () => {
    const refs = parseReferenceList("Smith, J. (2020). First study.\nSmith, R. (2020). Second study.\nMikel Artetxe, Gorka Labaka, and Kyunghyun Cho. 2017. A translation study.");
    const body = "Several studies test this claim (Smith, 2020). The new study examines translation (Artetxe et al., 2017).";
    expect(extractInTextCitations(body, refs).map((item) => item.refIndices)).toEqual([[3]]);
  });

  it("P2 #2: matches particle surnames consistently across firstAuthorKey, narrativeAuthor, and parentheticalAuthor", () => {
    const particleRefs = parseReferenceList([
      "van der Waals, J. D. (1873). Over de continuiteit van den gas- en vloeistoftoestand. Leiden University.",
      "De La Cruz, M. (2021). Coastal ecosystem resilience under warming. Nature Ecology, 5, 10-20.",
      "J. D. von Neumann (1945). First draft of a report on the EDVAC. Moore School.",
      "Maria de Vos, & K. Smith (2020). Spatial clustering in urban transport. Science, 370, 50-55.",
    ].join("\n"));

    const body = [
      "As van der Waals (1873) formulated the classical equation of state, real gases deviate from ideal behavior.",
      "Recent field measurements confirmed coastal buffering (De La Cruz, 2021).",
      "Stored-program architectures trace back to von Neumann (1945) and earlier designs (van der Waals, 1873).",
      "Urban transit analysis was reported by de Vos and Smith (2020) and later replicated (de Vos & Smith, 2020).",
    ].join(" ");

    const items = extractInTextCitations(body, particleRefs);
    expect(items.map((item) => item.refIndices)).toEqual([[1], [2], [1, 3], [4]]);
    expect(items[0].markers).toEqual(["van der Waals (1873)"]);
    expect(items[1].markers).toEqual(["(De La Cruz, 2021)"]);
  });

  it("preserves abbreviations and decimals when splitting sentences", () => {
    const sentences = splitSentences("According to He et al. (2016), accuracy rose to 92.4% in Fig. 2 [3]. Another sentence follows [5].");
    expect(sentences).toHaveLength(2);
    expect(sentences[0].text).toContain("92.4%");
    expect(sentences[0].text).toContain("et al.");
  });

  it("strips bracket markers cleanly without leaving stray spaces", () => {
    expect(stripCitationMarkers("该研究指出 GPT-4 生成引文中有 18% 为虚构 [1] 。")).toBe("该研究指出 GPT-4 生成引文中有 18% 为虚构。");
  });

  it("recovers a whole cited sentence across a blank physical line on a regularly spaced PDF page", () => {
    const lines = [
      "Discussion", "A separate introductory observation is complete here.",
      "Earlier studies measuring differences between the cohorts",
      "reported different outcomes using two observation methods [2, 4–5].",
      "Participants in the next group completed a separate instrument.",
    ];
    const marked = "[第 7 页]\n" + lines.join("\n\n");
    const item = extractInTextCitations(marked, refs)[0];
    expect(item.sentence).toBe(lines[2] + " " + lines[3]);
    expect(item.refIndices).toEqual([2, 4, 5]);
    const paragraphs = splitManuscriptParagraphs(marked);
    expect(paragraphs).toEqual([lines[0], lines[1], item.sentence, lines[4]]);
    expect(paragraphs[item.paragraphIndex]).toContain(item.sentence);
    expect(splitManuscriptParagraphs(lines.join("\n\n"))).toEqual(lines);
  });

  it("keeps section, page and strong paragraph boundaries, including lowercase text after a complete sentence", () => {
    const text = "[第 1 页]\n1 Introduction\nA substantial description finishes before a separate block.\n\n"
      + "lowercase is intentional in this separate paragraph.\n\nMethods\n"
      + "A sufficiently long line ends without terminal punctuation\n\n\n"
      + "a separate display follows on purpose.\n[第 2 页]\nits opening is independent.";
    expect(splitManuscriptParagraphs(text)).toEqual([
      "1 Introduction", "A substantial description finishes before a separate block.",
      "lowercase is intentional in this separate paragraph.", "Methods",
      "A sufficiently long line ends without terminal punctuation", "a separate display follows on purpose.", "its opening is independent.",
    ]);
  });

  it("rejoins evidenced discretionary wraps and retains lexical, ambiguous and suspended hyphens", () => {
    const body = "[第 2 页]\nReconstruction uses reconstruction and cross-sectional data.\n\n"
      + "The recon-\nstruction study reports cross-\nsectional and never-\nbefore results at a fixed rate of\n"
      + "130 BPM [2]. Cases of three-\nand four-year follow-up were collected. A man\u00ad\nual was supplied.";
    const paragraphs = splitManuscriptParagraphs(body);
    expect(paragraphs[1]).toBe("The reconstruction study reports cross-sectional and never-before results at a fixed rate of 130 BPM [2]. Cases of three- and four-year follow-up were collected. A manual was supplied.");
    expect(extractInTextCitations(body, refs)[0].cleanClaim).toBe("The reconstruction study reports cross-sectional and never-before results at a fixed rate of 130 BPM.");
  });

  it("links every citation sentence in the built-in sample manuscript without gluing section headings onto cleanClaim", () => {
    const paragraphs = splitManuscriptParagraphs(SAMPLE_MANUSCRIPT.body);
    expect(paragraphs).toHaveLength(5);
    expect(paragraphs[0]).toBe("1 引言与相关研究");
    expect(paragraphs[3]).toBe("2 学术写作中的高风险引用案例");

    const items = extractInTextCitations(SAMPLE_MANUSCRIPT.body, refs);
    expect(items.length).toBeGreaterThanOrEqual(5);
    expect(items.every((item) => !item.cleanClaim.includes("1 引言与相关研究") && !item.cleanClaim.includes("2 学术写作中的高风险引用案例"))).toBe(true);
    const allRefs = new Set(items.flatMap((item) => item.refIndices));
    expect(allRefs.has(1)).toBe(true);
    expect(allRefs.has(4)).toBe(true);
    expect(allRefs.has(6)).toBe(true);
    expect(allRefs.has(9)).toBe(true);
  });

  it("preserves single-newline DOCX paragraphs and separates short title lines from claims", () => {
    const docxBody = [
      "DOI 隔离验证测试稿",
      "实验表明 GPT-4 引文虚构率为 18%[1]。",
      "另一组实验对不同架构进行了对比[4]。",
    ].join("\n");
    expect(splitManuscriptParagraphs(docxBody)).toEqual([
      "DOI 隔离验证测试稿",
      "实验表明 GPT-4 引文虚构率为 18%[1]。",
      "另一组实验对不同架构进行了对比[4]。",
    ]);
    const items = extractInTextCitations(docxBody, refs);
    expect(items).toHaveLength(2);
    expect(items[0].cleanClaim).toBe("实验表明 GPT-4 引文虚构率为 18%。");
    expect(items[0].paragraphIndex).toBe(1);
    expect(items[1].paragraphIndex).toBe(2);
  });

  it("extracts Chinese multi-author, spaced-name, 年-suffixed, 顿号-separated, and 2020a author-year citations accurately", () => {
    const zhRefs = parseReferenceList([
      "[1] 张三, 李四. 基于图神经网络的推荐模型[J]. 计算机学报, 2022.",
      "[2] 李四. 面向医疗数据的迁移学习[J]. 软件学报, 2022.",
      "[3] 王 伟, 赵敏. 学术引用核查框架研究[J]. 情报学报, 2023.",
      "[4] 周志华. 机器学习[M]. 北京: 清华大学出版社, 2016.",
      "[5] Smith, J. (2020a). First disambiguated paper. Nature, 580, 10-15.",
      "[6] Smith, J. (2020b). Second disambiguated paper. Nature, 580, 16-22.",
      "[7] 郑和. 航海文献考证[J]. 历史研究, 2021.",
    ].join("\n"));

    const body = [
      "已有工作如张三和李四(2022)系统分析了图模型性能。",
      "后续研究指出张三与李四（2022）以及张三、李四（2022）的方法均可复现。",
      "括号写法同样验证了该结论（张三和李四，2022）。",
      "另一项实证研究报告了最新指标（王伟等，2023年）。",
      "经典教材与新方法常被并列引用（周志华，2016、王 伟等，2023年）。",
      "英文同作者同年文献也能准确区分后缀 (Smith, 2020a) 与并列写法 (Smith, 2020a, b)。",
      "作者名含和字时不应错误切分（郑和，2021）。",
    ].join("\n");

    const items = extractInTextCitations(body, zhRefs);
    expect(items.map((item) => item.refIndices)).toEqual([
      [1],
      [1],
      [1],
      [3],
      [3, 4],
      [5, 6],
      [7],
    ]);
    expect(items[0].markers).toEqual(["张三和李四(2022)"]);
    expect(items[1].markers).toEqual(["张三与李四（2022）", "张三、李四（2022）"]);
  });

  it("ignores math intervals like [0, 1] and [0-1] and supports Unicode hyphens in citation ranges", () => {
    const body = [
      "我们将特征值归一化到 [0, 1] 区间以加速模型收敛，并验证了边界 [0-1]。",
      "在 [0, 1] 归一化后，模型性能与已有工作[2]一致。",
      "后续方法对比了多篇基准论文[1\u22123]、[4\u20105]以及[1]\u2011[2]。",
    ].join("\n");
    const items = extractInTextCitations(body, refs);
    expect(items).toHaveLength(2);
    expect(items[0].refIndices).toEqual([2]);
    expect(items[0].cleanClaim).toBe("在 [0, 1] 归一化后，模型性能与已有工作一致。");
    expect(items[1].refIndices).toEqual([1, 2, 3, 4, 5]);
    expect(items[1].markers).toEqual(["[1\u22123]", "[4\u20105]", "[1]\u2011[2]"]);
  });
});

describe("citation scope for a selected source", () => {
  const refs = parseReferenceList("[1] Smith, J. (2020). A first study.\n[2] Jones, K. (2021). A second study.\n[3] Third study.");
  const resolve = (sentence: string, index: number) => citationScopeForRef(extractInTextCitations(sentence, refs)[0], index);

  it("uses the two original C1 marker groups (PLOS ONE 10.1371/journal.pone.0320130)", () => {
    // Transcribed in eval/competition-transfer-2026-12-03/papers.json. Test deliberately uses non-sequential internal IDs.
    const live = "[10,17,38,41,42,47,65–69]";
    const video = "[47,70–73]";
    const original = `Previous methods of scoring CSS have included both live coding${live} and the use of videos ${video}.`;
    const papers = parseReferenceList("[72] Video study.\n[47] Mixed-method study.\n[10] Live study.");
    const [citation] = extractInTextCitations(original, papers);
    const videoClaim = { scope: "clause", claim: "Previous methods of scoring CSS have included the use of videos." };
    const liveClaim = { scope: "clause", claim: "Previous methods of scoring CSS have included live coding." };
    const whole = { scope: "sentence", claim: "Previous methods of scoring CSS have included both live coding and the use of videos." };
    expect(citation.sentence).toBe(original);
    expect(citationScopeForRef(citation, 1)).toEqual(videoClaim); // [72]
    expect(citationScopeForRef(citation, 3)).toEqual(liveClaim); // [10]
    expect(citationScopeForRef(citation, 2)).toEqual(whole); // [47] in both groups
    expect(citationScopeForRef(citation, 2, video)).toEqual(videoClaim);
    expect(citationScopeForRef(citation, 2, live)).toEqual(liveClaim);
    expect(citationScopeForRef(citation, 3, video)).toEqual(whole);
    expect(citationScopeForRef(citation, 72)).toEqual(whole); // printed number, not a row ID
    expect(citationScopeForRef({ ...citation, markerRefIndices: undefined }, 1, video)).toEqual(whole);
    expect(citationScopeForRef({ ...citation, markers: [live, "[72]"] }, 1)).toEqual(whole);
  });

  it.each([
    ["Treatment reduced blood pressure [1], whereas controls did not improve [2].", 1, "Treatment reduced blood pressure."],
    ["Treatment reduced blood pressure [1], whereas controls did not improve [2].", 2, "controls did not improve."],
    ["Observers recorded pulse and temperature [1]; technicians measured the sampling delay [2,3].", 3, "technicians measured the sampling delay."],
    ["Trial A found a reduction in blood pressure [1][3] and Trial B found an increase in heart rate [2].", 1, "Trial A found a reduction in blood pressure."],
    ["干预组血压没有下降[1]，而对照组血压保持稳定[2]。", 1, "干预组血压没有下降。"],
    ["干预组血压没有下降[1]，而对照组血压保持稳定[2]。", 2, "对照组血压保持稳定。"],
    ["Smith (2020) recorded the pulse; Jones (2021) measured respiration.", 2, "Jones (2021) measured respiration."],
    ["Observers recorded pulse (Smith, 2020); technicians measured respiration (Jones, 2021).", 1, "Observers recorded pulse (Smith, 2020)."],
  ] as const)("attaches independent statements with original subjects and negation: %s / row %i", (original, index, claim) => {
    expect(resolve(original, index)).toEqual({ scope: "clause", claim });
  });

  it.each([
    "Earlier methods did not include both recordings [1] and transcripts [2].",
    "Previous methods of assessing stress rarely included both recordings [1] and transcripts [2].",
    "Earlier methods compared both recordings [1] and transcripts [2].",
    "Earlier methods included both recordings [1] and transcripts [2] only for adults.",
    "Earlier methods included both recordings [1] and transcripts during winter [2].",
    "Earlier methods included recordings and transcripts [1,2].",
    "Earlier methods included recordings and transcripts [1] [2].",
    "Mortality increased [1], but controls did not [2].",
    "If exposure persists, mortality increased [1], and morbidity increased [2].",
    "Outcomes improved [1] because observers used a different scale [2].",
    "No study found mortality increased [1] and morbidity increased [2].",
    "Researchers used a scale [1] from an earlier survey [3]; controls showed lower stress [2].",
    "干预组血压下降[1]，因此医生减少了用药[2]。",
    "在低龄组干预后血压下降[1]，而静息心率保持稳定[2]。",
    "干预组血压下降[1]，而对照组采用的指标[2]。",
    "干预组血压下降[1]，其中下降最快的是低龄组[2]。",
    "Trial participants improved [1]; they reported less pain [2].",
    "Exposed participants improved [1]; outcomes remained stable on the other scale [1].",
    "Exposed participants improved [1]; one study [2] reported a reduction in mortality [1].",
    "Survival increased [1]; the estimate from the control group [2].",
    "Do earlier studies include both recordings [1] and transcripts [2]?",
  ])("retains the complete sentence when scope depends on shared context: %s", (original) => {
    expect(resolve(original, 1)).toEqual({ scope: "sentence", claim: stripCitationMarkers(original) });
  });
});
