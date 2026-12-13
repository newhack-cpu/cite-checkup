import { describe, expect, it } from "vitest";
import { SAMPLE_REFERENCES } from "../../samples";
import { scoreCandidate } from "../match";
import {
  detectKind,
  extractArxivId,
  extractDoi,
  extractYear,
  guessTitle,
  guessVenue,
  notReference,
  organizationAuthor,
  parseReference,
  parseReferenceList,
  splitReferences,
} from "../extract";

describe("splitReferences", () => {
  it("按 [n] 序号切分，并把续行拼回上一条", () => {
    const text = `参考文献
[1] LECUN Y, BENGIO Y, HINTON G. Deep learning[J]. Nature,
2015, 521(7553): 436-444.
[2] 周志华. 机器学习[M]. 北京: 清华大学出版社, 2016.
［3］ Hochreiter S, Schmidhuber J. Long short-term memory[J]. Neural Computation, 1997, 9(8): 1735-1780.`;
    const refs = splitReferences(text);
    expect(refs).toHaveLength(3);
    expect(refs[0]).toBe("LECUN Y, BENGIO Y, HINTON G. Deep learning[J]. Nature, 2015, 521(7553): 436-444.");
    expect(refs[1].startsWith("周志华")).toBe(true);
    expect(refs[2].startsWith("Hochreiter")).toBe(true);
  });

  it("按 1. 序号切分，不把 DOI 或年份当成序号", () => {
    const text = `1. Walters, W. H., & Wilder, E. I. (2023). Fabrication and errors. Scientific Reports, 13, 14045.
10.1038/s41598-023-41032-5
2. He, K. (2016). Deep residual learning. CVPR.`;
    const refs = splitReferences(text);
    expect(refs).toHaveLength(2);
    expect(refs[0]).toContain("10.1038/s41598-023-41032-5");
  });

  it("无序号时按空行分段，再退化到按行", () => {
    expect(splitReferences("Smith, J. (2020). A title here.\n\nDoe, J. (2021). Another title.")).toHaveLength(2);
    expect(splitReferences("Smith, J. (2020). A title here.\nDoe, J. (2021). Another title.")).toHaveLength(2);
  });

  it("把原稿编号和核验行 ID 分开，保留跳号、倒序、重号", () => {
    const text = "[8] Author A, 2021. First article.\n（３） Author B, 2022. Another article.\n3. Author C, 2023. Third article.";
    const refs = parseReferenceList(text);
    expect(refs.map((ref) => [ref.index, ref.printedNumber])).toEqual([[1, 8], [2, 3], [3, 3]]);
    expect(refs.map((ref) => ref.raw)).toEqual(splitReferences(text));
    expect(refs[1].raw).toBe("Author B, 2022. Another article.");
    expect(refs[0].year).toBe(2021);
  });

  it("保留多行书目；折行日期末尾的日与闭括号不能形成新编号", () => {
    const text = "[8] Organisation. Policy report.\nAccess date (2024-09-\n25). [2026-10-24].\nhttps://example.org/report\nA translated title.\n[9] Other organisation. Second report.\nAdditional information.\nPages 21–24.";
    const refs = parseReferenceList(text);
    expect(refs.map((ref) => ref.printedNumber)).toEqual([8, 9]);
    expect(refs[0].raw).toContain("25). [2026-10-24]. https://example.org/report");
  });

  it("空白分段和普通手输保留原内容，未标号的行没有原稿编号", () => {
    const refs = parseReferenceList("An unnumbered entry.\n\n[17] Only one marker.");
    expect(refs.map((ref) => ref.printedNumber)).toEqual([undefined, 17]);
    expect(refs.map((ref) => ref.raw)).toEqual(["An unnumbered entry.", "Only one marker."]);
  });
});

describe("extractDoi", () => {
  it("去掉末尾标点", () => {
    expect(extractDoi("Nature, 2015. https://doi.org/10.1038/nature14539.")).toBe("10.1038/nature14539");
    expect(extractDoi("DOI: 10.1038/s41598-023-41032-5;")).toBe("10.1038/s41598-023-41032-5");
  });
  it("保留 DOI 自身的括号，只去掉不配对的右括号", () => {
    expect(extractDoi("The Lancet (doi:10.1016/S0140-6736(97)11096-0)")).toBe("10.1016/s0140-6736(97)11096-0");
  });
  it("没有 DOI 时返回 undefined", () => {
    expect(extractDoi("周志华. 机器学习[M]. 北京: 清华大学出版社, 2016.")).toBeUndefined();
  });
});

describe("extractYear", () => {
  const now = new Date("2026-10-14");
  it("APA 括号年份", () => expect(extractYear("Walters, W. H. (2023). Title. Journal, 13, 14045.", now)).toBe(2023));
  it("GB/T 逗号间年份，不误取页码", () => expect(extractYear("Deep learning[J]. Nature, 2015, 521(7553): 1436-1444.", now)).toBe(2015));
  it("忽略 DOI 里的数字", () => expect(extractYear("Title. 2019. https://doi.org/10.1000/2020.1234", now)).toBe(2019));
  it("不接受未来年份", () => expect(extractYear("Title, 2031, 3(2).", now)).toBeUndefined());
});

describe("detectKind", () => {
  it("识别 GB/T 类型标识", () => {
    expect(detectKind("Deep learning[J]. Nature, 2015")).toBe("journal");
    expect(detectKind("机器学习[M]. 北京: 清华大学出版社, 2016.")).toBe("book");
    expect(detectKind("研究[D]. 武汉: 武汉大学, 2020.")).toBe("thesis");
    expect(detectKind("统计公报[EB/OL]. (2024-02-29).")).toBe("web");
    expect(detectKind("Title[C]//Proceedings of CVPR. 2016")).toBe("conference");
  });
  it("GB/T 里标成 [J] 的 arXiv 论文按预印本处理", () => {
    const p = parseReference("Vaswani A, Shazeer N, Parmar N, et al. Attention is all you need[J]. arXiv preprint arXiv:1706.03762, 2017.", 1);
    expect(p.kind).toBe("preprint");
    expect(p.venueGuess).toBeUndefined();
  });
  it("按关键词推断英文文献类型", () => {
    expect(detectKind("Vaswani A. Attention is all you need. arXiv preprint arXiv:1706.03762")).toBe("preprint");
    expect(detectKind('K. He, "Deep residual learning," in Proc. IEEE Conf. Comput. Vis. Pattern Recognit. (CVPR), 2016')).toBe("conference");
    expect(detectKind("Goodfellow, I. (2016). Deep learning. MIT Press.")).toBe("book");
  });
});

describe("guessTitle / guessVenue", () => {
  it("GB/T", () => {
    const s = "LECUN Y, BENGIO Y, HINTON G. Deep learning[J]. Nature, 2015, 521(7553): 436-444.";
    expect(guessTitle(s)).toBe("Deep learning");
    expect(guessVenue(s)).toBe("Nature");
  });
  it("APA", () => {
    const s = "Hochreiter, S., & Schmidhuber, J. (1997). Long short-term memory. Neural Computation, 9(8), 1735–1780.";
    const t = guessTitle(s);
    expect(t).toBe("Long short-term memory");
    expect(guessVenue(s, t)).toBe("Neural Computation");
  });
  it("APA 期刊名带括号", () => {
    const s =
      "Benjamini, Y., & Hochberg, Y. (1995). Controlling the false discovery rate: A practical and powerful approach to multiple testing. Journal of the Royal Statistical Society: Series B (Methodological), 57(1), 289–300.";
    const t = guessTitle(s);
    expect(t).toBe("Controlling the false discovery rate: A practical and powerful approach to multiple testing");
    expect(guessVenue(s, t)).toBe("Journal of the Royal Statistical Society: Series B");
  });
  it("IEEE 引号题名", () => {
    expect(guessTitle('K. He, X. Zhang, "Deep residual learning for image recognition," in Proc. CVPR, 2016.')).toBe(
      "Deep residual learning for image recognition",
    );
  });
  it("中文 GB/T", () => {
    const s = "金旭杨. 基于深度学习的工程图像识别与分类研究[J]. 工程学研究与实用, 2025.";
    expect(guessTitle(s)).toBe("基于深度学习的工程图像识别与分类研究");
    expect(guessVenue(s)).toBe("工程学研究与实用");
  });
  it("Vancouver 四字母缩写与首字母大写姓氏前缀不截断作者段（猫论文 [72]、[31]）", () => {
    const cat72 =
      "van der Leij WJR, Selman LDAM, Vernooij JCM, Vinke CM. The effect of a hiding box on stress levels and body weight in Dutch shelter cats; a randomized controlled trial. PLoS One. 2019;14(10):e0223492. https://doi.org/10.1371/journal.pone.0223492 PMID: 31609987";
    const parsed72 = parseReference(cat72, 72);
    expect(parsed72.authorsGuess).toBe("van der Leij WJR, Selman LDAM, Vernooij JCM, Vinke CM");
    expect(parsed72.titleGuess).toBe(
      "The effect of a hiding box on stress levels and body weight in Dutch shelter cats; a randomized controlled trial",
    );
    expect(parsed72.venueGuess).toBe("PLoS One");

    const cat31 =
      "Defauw PAM, Van de Maele I, Duchateau L, Polis IE, Saunders JH, Daminet S. Risk factors and clin-ical presentation of cats with feline idiopathic cystitis. J Feline Med Surg. 2011;13(12):967–75.";
    const parsed31 = parseReference(cat31, 31);
    expect(parsed31.authorsGuess).toBe("Defauw PAM, Van de Maele I, Duchateau L, Polis IE, Saunders JH, Daminet S");
    expect(parsed31.titleGuess).toBe("Risk factors and clin-ical presentation of cats with feline idiopathic cystitis");
    expect(parsed31.venueGuess).toBe("J Feline Med Surg");
  });
});

describe("parseReference", () => {
  it("arXiv 编号转换成 DataCite DOI", () => {
    const p = parseReference("Vaswani A, et al. Attention is all you need[J]. arXiv preprint arXiv:1706.03762, 2017.", 1);
    expect(extractArxivId(p.raw)).toBe("1706.03762");
    expect(p.doi).toBe("10.48550/arxiv.1706.03762");
    expect(p.year).toBe(2017);
  });
  it("中文识别", () => {
    expect(parseReference("周志华. 机器学习[M]. 北京: 清华大学出版社, 2016.", 1).lang).toBe("zh");
  });
});

describe("作者段里的单名作者（Elsevier / Harvard 写法）", () => {
  // 第三批盲测 B004，也是演示视频第 03 章的示例：单名作者 Tikeshwari 让作者段提前结束，题名取成了作者名
  const raw = "Tandey, K., Shrivas, K., Sharma, A., Kant, T., Tejwani, A., Tikeshwari, Kanti Deb, M., Pervez, S., Ghosh, K.K., 2024. Nanomaterial-enabled portable paper-based colorimetric and fluorometric devices: Progress in point-of-care diagnosis. Coord. Chem. Rev.514, 215919.";
  it("作者段到 “, 年份.” 为止，题名取年份之后的一句", () => {
    const p = parseReference(raw, 1);
    expect(p.titleGuess).toBe("Nanomaterial-enabled portable paper-based colorimetric and fluorometric devices: Progress in point-of-care diagnosis");
    expect(p.authorsGuess).toBe("Tandey, K., Shrivas, K., Sharma, A., Kant, T., Tejwani, A., Tikeshwari, Kanti Deb, M., Pervez, S., Ghosh, K.K");
  });
  it("不像姓名的片段太多时不按这个写法切（机构名、题名不能当作者段）", () => {
    const p = parseReference("World Health Organization, Global Tuberculosis Programme, Regional Office, 2021. Global tuberculosis report. Geneva.", 1);
    expect(p.authorsGuess ?? "").not.toContain("Regional Office");
  });
});

describe("看起来不像参考文献的一段正文", () => {
  it("中文正文段落：没有年份、出处，带句号", () => {
    expect(notReference(parseReference("本研究采用问卷调查法，对 300 名大学生的学习动机进行了测量。结果表明，内在动机与学业成绩显著正相关。", 1))).toBe(true);
  });
  it("英文正文段落：两句以上的长句", () => {
    expect(notReference(parseReference("We surveyed three hundred undergraduate students about their study habits and their motivation for learning. The results show that intrinsic motivation was positively associated with grades across all of the participating departments.", 1))).toBe(true);
  });
  it("真实参考文献不算，即使没有年份", () => {
    expect(notReference(parseReference("周志华. 机器学习[M]. 北京: 清华大学出版社, 2016.", 1))).toBe(false);
    expect(notReference(parseReference("Smith J, Doe K. Measuring citation errors in student theses. Journal of Academic Writing.", 1))).toBe(false);
    expect(notReference(parseReference("NIH. Research condition and disease categorization report. https://report.nih.gov/", 1))).toBe(false);
  });
});

describe("审计回归：中英文引文解析与 SICI / 百分号编码 DOI", () => {
  it("GB/T 7714 英文缩写姓名（名在前与姓在前）不误截题名并保留作者段", () => {
    const vaswani = parseReference(
      "A. Vaswani, N. Shazeer, N. Parmar, J. Uszkoreit, L. Jones, A. N. Gomez, L. Kaiser, I. Polosukhin. Attention is all you need[C]. Advances in Neural Information Processing Systems, 2017: 5998-6008.",
      1,
    );
    expect(vaswani.authorsGuess).toBe("A. Vaswani, N. Shazeer, N. Parmar, J. Uszkoreit, L. Jones, A. N. Gomez, L. Kaiser, I. Polosukhin");
    expect(vaswani.titleGuess).toBe("Attention is all you need");
    expect(vaswani.kind).toBe("conference");
    expect(vaswani.year).toBe(2017);

    const lecun = parseReference("LeCun, Y., Bengio, Y., & Hinton, G. Deep learning[J]. Nature, 2015, 521(7553): 436-444.", 2);
    expect(lecun.authorsGuess).toBe("LeCun, Y., Bengio, Y., & Hinton, G");
    expect(lecun.titleGuess).toBe("Deep learning");
    expect(lecun.venueGuess).toBe("Nature");

    const wilder = parseReference("E. I. Wilder. Fabrication and errors in AI-generated citations. Scientific Reports, 2023, 13: 14045.", 3);
    expect(wilder.authorsGuess).toBe("E. I. Wilder");
    expect(wilder.titleGuess).toBe("Fabrication and errors in AI-generated citations");
  });

  it("忽略带空格或全角空格的中文参考文献标题行", () => {
    const refs1 = parseReferenceList("参 考 文 献：\n[1] 周志华. 机器学习[M]. 北京: 清华大学出版社, 2016.");
    expect(refs1).toHaveLength(1);
    expect(refs1[0].raw).toBe("周志华. 机器学习[M]. 北京: 清华大学出版社, 2016.");

    const refs2 = parseReferenceList("参　考　文　献\n[1] 周志华. 机器学习[M]. 北京: 清华大学出版社, 2016.");
    expect(refs2).toHaveLength(1);
    expect(refs2[0].raw).toBe("周志华. 机器学习[M]. 北京: 清华大学出版社, 2016.");
  });

  it("支持 SICI 尖括号 DOI 和百分号编码 DOI", () => {
    expect(
      extractDoi("Teece DJ. Dynamic capabilities. https://doi.org/10.1002/(SICI)1097-0266(199708)18:7<509::AID-SMJ882>3.0.CO;2-Z."),
    ).toBe("10.1002/(sici)1097-0266(199708)18:7<509::aid-smj882>3.0.co;2-z");
    expect(extractDoi("https://doi.org/10.1002%2Fasi.23561")).toBe("10.1002/asi.23561");
    expect(extractDoi("10.1002/%28SICI%291097-0266(199708)18:7%3C509::AID-SMJ882%3E3.0.CO;2-Z")).toBe(
      "10.1002/(sici)1097-0266(199708)18:7<509::aid-smj882>3.0.co;2-z",
    );
    expect(extractDoi("<https://doi.org/10.1038/nature14539>.")).toBe("10.1038/nature14539");
    expect(extractDoi("<span>10.1038/nature14539</span>")).toBe("10.1038/nature14539");
  });

  it("支持全角中文句号作为 GB/T 字段分隔符", () => {
    const p = parseReference("张三, 李四。基于深度学习的遥感图像语义分割方法研究[J]。计算机学报, 2023, 46(2): 200-215。", 1);
    expect(p.authorsGuess).toBe("张三, 李四");
    expect(p.titleGuess).toBe("基于深度学习的遥感图像语义分割方法研究");
    expect(p.venueGuess).toBe("计算机学报");
    expect(p.kind).toBe("journal");
    expect(p.year).toBe(2023);
  });

  it("题名内括号年份 (1999) 不盖过 GB/T 出版年份 2022", () => {
    const p = parseReference("王明. 我国高校扩招政策(1999)的长期影响评估[J]. 经济研究, 2022, 57(4): 45-60.", 1);
    expect(p.year).toBe(2022);
    expect(p.titleGuess).toBe("我国高校扩招政策(1999)的长期影响评估");
  });

  it("题名包含 arXiv/预印本 但显式标注 [J]/[C]/[M] 时保留正式文献类型", () => {
    const p = parseReference("张三. 基于预印本平台 arXiv 的学术传播特征分析[J]. 情报学报, 2022, 41(3): 234-245.", 1);
    expect(p.kind).toBe("journal");
    expect(p.venueGuess).toBe("情报学报");
    expect(detectKind("Smith J. Survey of preprint servers[C]. Proc. ISSI, 2022.")).toBe("conference");
    expect(detectKind("张三. 预印本出版研究[M]. 北京: 科学出版社, 2022.")).toBe("book");
  });

  it("Vancouver 题名内含引号短语与逗号时不误拆 venueGuess", () => {
    const p = parseReference('Smith J. Beyond "black box" models, and why they matter. Nature Medicine, 2020, 26(1): 10-15.', 1);
    expect(p.titleGuess).toBe('Beyond "black box" models, and why they matter');
    expect(p.venueGuess).toBe("Nature Medicine");
  });

  it("在 [1]..[N] 方括号列表中不把折行期号 (3): 100-112. 拆成假条目", () => {
    const text = `[1] 张三, 李四. 基于深度学习的研究[J]. 计算机学报, 2023, 46
(3): 100-112. https://doi.org/10.1000/abc
[2] 王五. 另一篇论文[J]. 软件学报, 2022, 33(1): 1-10.
[3] 赵六. 第三篇论文[J]. 自动化学报, 2021, 47(2): 20-30.`;
    const refs = parseReferenceList(text);
    expect(refs).toHaveLength(3);
    expect(refs.map((r) => r.printedNumber)).toEqual([1, 2, 3]);
    expect(refs[0].doi).toBe("10.1000/abc");
    expect(refs[0].raw).toContain("(3): 100-112.");
  });

  it("P0 #1: Surname, I. 作者段后接单字母/小写/括号开头题名时不丢弃末尾合著者", () => {
    const forged = parseReference(
      "LeCun, Y., Bengio, Y., & Fakeauthor, Z. A survey of deep learning[J]. Nature, 2015, 521(7553): 436-444.",
      1,
    );
    expect(forged.authorsGuess).toBe("LeCun, Y., Bengio, Y., & Fakeauthor, Z");
    expect(forged.titleGuess).toBe("A survey of deep learning");
    expect(forged.venueGuess).toBe("Nature");
    const score = scoreCandidate(forged, {
      source: "crossref",
      title: "A survey of deep learning",
      authors: [{ family: "LeCun", given: "Yann" }, { family: "Bengio", given: "Yoshua" }],
      year: 2015,
      venue: "Nature",
      volume: "521",
      issue: "7553",
      pages: "436-444",
    });
    expect(score.same).toBe(true);
    expect(score.authorListMismatch).toBe(true);

    const single = parseReference("Hinton, G. A survey of deep learning[J]. Nature, 2015, 521(7553): 436-444.", 2);
    expect(single.authorsGuess).toBe("Hinton, G");
    expect(single.titleGuess).toBe("A survey of deep learning");
    expect(single.venueGuess).toBe("Nature");

    for (const [title, raw] of [
      ["I think therefore I learn", "Hinton, G. I think therefore I learn[J]. Nature, 2015, 521: 1-10."],
      ["mRNA vaccine delivery mechanisms", "Kariko, K. mRNA vaccine delivery mechanisms[J]. Nature, 2021, 599: 1-10."],
      ["t-SNE visualization of embeddings", "van der Maaten, L., & Hinton, G. t-SNE visualization of embeddings[J]. JMLR, 2008, 9: 2579-2605."],
      ["p53 tumor suppression pathways", "Vogelstein, B. p53 tumor suppression pathways[J]. Cell, 2000, 100: 1-10."],
      ["(Re)thinking generalization in deep nets", "Zhang, C., & Bengio, S. (Re)thinking generalization in deep nets[J]. CACM, 2021, 64(3): 107-115."],
    ]) {
      const parsed = parseReference(raw, 1);
      expect(parsed.authorsGuess, title).toBeDefined();
      expect(parsed.titleGuess, title).toBe(title);
    }

    // 末尾作者无法确认题名边界时必须返回 undefined，绝不截断丢弃 Fakeauthor
    const unparsedTail = parseReference("LeCun, Y., Bengio, Y., & Fakeauthor, Z. -- strange title[J]. Nature, 2015.", 1);
    expect(unparsedTail.authorsGuess).toBeUndefined();
  });

  it("P0 #2: 无 [J] 中文全角句号与中文 APA（2022）。均正确切分作者、题名、刊名和年份", () => {
    const plainZh = parseReference("张三，李四。基于深度学习的自然语言处理综述。计算机学报，2022，45(1)：1-20。", 1);
    expect(plainZh.authorsGuess).toBe("张三,李四");
    expect(plainZh.titleGuess).toBe("基于深度学习的自然语言处理综述");
    expect(plainZh.venueGuess).toBe("计算机学报");
    expect(plainZh.year).toBe(2022);
    expect(plainZh.kind).toBe("journal");

    const apaZh = parseReference("张三，李四（2022）。基于深度学习的自然语言处理综述。计算机学报，45(1)：1-20。", 2);
    expect(apaZh.authorsGuess).toBe("张三,李四");
    expect(apaZh.titleGuess).toBe("基于深度学习的自然语言处理综述");
    expect(apaZh.venueGuess).toBe("计算机学报");
    expect(apaZh.year).toBe(2022);
    expect(apaZh.kind).toBe("journal");
  });

  it("P1 #1: U.S./U.K./E.U. 机构署名不误拆为个人作者，保留机构作者守卫", () => {
    const us = parseReference(
      "U.S. Department of Health and Human Services. Healthy People 2030[R]. Washington, DC: GPO, 2020.",
      1,
    );
    expect(us.authorsGuess).toBeUndefined();
    expect(us.titleGuess).toBe("Healthy People 2030");
    expect(us.year).toBe(2020);
    expect(us.kind).toBe("report");

    const uk = parseReference("U.K. Parliament. Mental Health Bill Impact Assessment[R]. London: HMSO, 2020.", 2);
    expect(uk.authorsGuess).toBeUndefined();
    expect(uk.titleGuess).toBe("Mental Health Bill Impact Assessment");

    const ukApa = parseReference("U.K. Parliament (2020). Mental Health Bill Impact Assessment. London: HMSO.", 3);
    expect(ukApa.authorsGuess).toBeUndefined();
    expect(ukApa.titleGuess).toBe("Mental Health Bill Impact Assessment");

    const eu = parseReference("E.U. Commission. Artificial Intelligence Regulation Report[R]. Brussels, 2024.", 4);
    expect(eu.authorsGuess).toBeUndefined();
    expect(eu.titleGuess).toBe("Artificial Intelligence Regulation Report");
  });

  it("P0 #2: APA 6th/7th ellipsis preserves trailing authors and flags fabricated Fakeauthor as mismatch", () => {
    const lancetRec = {
      source: "crossref" as const,
      doi: "10.1016/s0140-6736(20)30183-5",
      title: "Clinical features of patients infected with 2019 novel coronavirus in Wuhan, China",
      authors: [
        { family: "Huang", given: "Chaolin" },
        { family: "Wang", given: "Yeming" },
        { family: "Li", given: "Xingwang" },
        { family: "Ren", given: "Lili" },
        { family: "Zhao", given: "Jianping" },
        { family: "Hu", given: "Yi" },
        { family: "Cao", given: "Bin" },
      ],
      year: 2020,
      venue: "The Lancet",
      volume: "395",
      issue: "10223",
      pages: "497-506",
    };

    const cases = [
      // 1. APA 6th "... & Fakeauthor, Z."
      "Huang, C., Wang, Y., Li, X., Ren, L., Zhao, J., Hu, Y., ... & Fakeauthor, Z. (2020). Clinical features of patients infected with 2019 novel coronavirus in Wuhan, China. The Lancet, 395(10223), 497-506. https://doi.org/10.1016/S0140-6736(20)30183-5",
      // 2. APA 7th ", . . . Fakeauthor, Z."
      "Huang, C., Wang, Y., Li, X., Ren, L., Zhao, J., Hu, Y., . . . Fakeauthor, Z. (2020). Clinical features of patients infected with 2019 novel coronavirus in Wuhan, China. The Lancet, 395(10223), 497-506. https://doi.org/10.1016/S0140-6736(20)30183-5",
      // 3. Unicode ellipsis "… & Fakeauthor, Z."
      "Huang, C., Wang, Y., Li, X., Ren, L., Zhao, J., Hu, Y., … & Fakeauthor, Z. (2020). Clinical features of patients infected with 2019 novel coronavirus in Wuhan, China. The Lancet, 395(10223), 497-506. https://doi.org/10.1016/S0140-6736(20)30183-5",
      // 4. Non-APA / leadingNames path with ellipsis before title
      "Huang, C., Wang, Y., Li, X., Ren, L., Zhao, J., Hu, Y., ... & Fakeauthor, Z. Clinical features of patients infected with 2019 novel coronavirus in Wuhan, China. The Lancet, 2020, 395(10223): 497-506.",
    ];
    for (const raw of cases) {
      const parsed = parseReference(raw, 1);
      expect(parsed.authorsGuess, raw).toContain("Fakeauthor");
      const score = scoreCandidate(parsed, lancetRec);
      expect(score.same, raw).toBe(true);
      expect(score.authorListMismatch, raw).toBe(true);
    }

    // 5. Genuine SAMPLE_REFERENCES[9] keeps trailing "Walker-Smith, J. A"
    const sampleRefs = parseReferenceList(SAMPLE_REFERENCES);
    const wakefield = sampleRefs[8];
    expect(wakefield.raw).toContain("Walker-Smith");
    expect(wakefield.authorsGuess).toContain("Walker-Smith");

    // 6. Unparseable tail after ellipsis returns undefined rather than silently truncating
    const unparseable = parseReference(
      "Huang, C., Wang, Y., ... & Fakeauthor (2020). Clinical features of patients infected with 2019 novel coronavirus in Wuhan, China. The Lancet, 395(10223), 497-506.",
      1,
    );
    expect(unparseable.authorsGuess).toBeUndefined();
    const unparseableAcs = parseReference(
      "Huang, C., Wang, Y., . . . Fakeauthor, Z. -- broken boundary. The Lancet, 2020.",
      2,
    );
    expect(unparseableAcs.authorsGuess).toBeUndefined();
  });

  it("P1 #1: non-[J] Chinese fullwidth dot '．' post-NFKC cleanly separates titleGuess and venueGuess", () => {
    const p1 = parseReference("张三，李四．基于深度学习的自然语言处理综述．计算机学报，2022，45（3）：501-518．", 1);
    expect(p1.authorsGuess).toBe("张三,李四");
    expect(p1.titleGuess).toBe("基于深度学习的自然语言处理综述");
    expect(p1.venueGuess).toBe("计算机学报");
    expect(p1.year).toBe(2022);
    expect(p1.kind).toBe("journal");

    const p2 = parseReference("焦李成，杨淑媛，刘芳，等．神经网络七十年：回顾与展望．计算机学报，2016，39（8）：1697-1716．", 2);
    expect(p2.titleGuess).toBe("神经网络七十年:回顾与展望");
    expect(p2.venueGuess).toBe("计算机学报");
    expect(p2.year).toBe(2016);
  });

  it("P1 #2: accepts digit-leading titles (3D, 5G, 2019-nCoV) while rejecting numeric locators, bare years, and DOIs", () => {
    const g3dApa = parseReference(
      "Kerbl, B., Kopanas, G., Leimkühler, T., & Drettakis, G. (2023). 3D Gaussian Splatting for Real-Time Radiance Field Rendering. ACM Transactions on Graphics, 42(4), 1-14.",
      1,
    );
    expect(g3dApa.titleGuess).toBe("3D Gaussian Splatting for Real-Time Radiance Field Rendering");
    expect(g3dApa.venueGuess).toBe("ACM Transactions on Graphics");

    const g3dVan = parseReference(
      "Kerbl B, Kopanas G, Leimkühler T, Drettakis G. 3D Gaussian Splatting for Real-Time Radiance Field Rendering. ACM Transactions on Graphics, 2023, 42(4): 1-14.",
      2,
    );
    expect(g3dVan.titleGuess).toBe("3D Gaussian Splatting for Real-Time Radiance Field Rendering");
    expect(g3dVan.venueGuess).toBe("ACM Transactions on Graphics");

    const g3dInit = parseReference(
      "B. Kerbl. 3D Gaussian Splatting for Real-Time Radiance Field Rendering. ACM Transactions on Graphics, 42(4), 1-14, 2023.",
      3,
    );
    expect(g3dInit.authorsGuess).toBe("B. Kerbl");
    expect(g3dInit.titleGuess).toBe("3D Gaussian Splatting for Real-Time Radiance Field Rendering");

    const g5 = parseReference(
      "Andrews, J. G., Buzzi, S., Choi, W., & Hanly, S. V. (2014). 5G wireless communication systems and network architecture. IEEE Journal on Selected Areas in Communications, 32(6), 1065-1082.",
      4,
    );
    expect(g5.titleGuess).toBe("5G wireless communication systems and network architecture");
    expect(g5.venueGuess).toBe("IEEE Journal on Selected Areas in Communications");

    const ncov = parseReference(
      "Zhu, N., Zhang, D., Wang, W., & Tan, W. (2020). 2019-nCoV pneumonia cases in Wuhan China. New England Journal of Medicine, 382(8), 727-733.",
      5,
    );
    expect(ncov.titleGuess).toBe("2019-nCoV pneumonia cases in Wuhan China");
    expect(ncov.venueGuess).toBe("New England Journal of Medicine");

    // Negative controls: numeric locators, bare year starts, and DOIs must NOT be accepted as titleGuess
    expect(parseReference("Smith, J. (2020). 42(4): 1-14.", 6).titleGuess).toBeUndefined();
    expect(parseReference("Smith, J. (2020). 8, 311 (2018).", 7).titleGuess).toBeUndefined();
    expect(parseReference("Smith, J. (2020). 2019 clinical notes without hyphen.", 8).titleGuess).toBeUndefined();
    expect(parseReference("Smith, J. (2020). 10.1038/s41586-021-03819-2.", 9).titleGuess).toBeUndefined();
  });

  it("P2 #3: recognizes plural Centers/Centres in organizationAuthor", () => {
    const cdc = "Centers for Disease Control and Prevention. (2020). Interim clinical guidance for management of patients with confirmed COVID-19.";
    expect(organizationAuthor(cdc)).toBe(true);
    expect(detectKind(cdc)).toBe("report");
    expect(organizationAuthor("U.S. Centers for Disease Control and Prevention. (2021). Guidelines.")).toBe(true);
    expect(organizationAuthor("Centres for Disease Control. (2021). Guidelines.")).toBe(true);
  });
});
