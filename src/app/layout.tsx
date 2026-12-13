import type { Metadata } from "next";
// 等宽数字与 DOI 字体极轻（~15 KB）保留自托管；中文衬线与楷体直接使用系统内置高质量字库（Songti SC / STSong / Noto Serif CJK / SimSun / KaiTi），
// 消除首屏约 0.98 MB 的中文字体分片下载，避免移动端弱网 LCP 延迟与字体回退引发的布局偏移（CLS）
import "@fontsource/ibm-plex-mono/400.css";
import "@fontsource/ibm-plex-mono/500.css";
import "./globals.css";
import { Intro } from "@/components/intro";
import { InkFilter } from "@/components/seal";
import { INTRO_SCRIPT } from "@/lib/onboarding";

export const metadata: Metadata = {
  title: "引用体检 · 论文参考文献核查",
  description: "导入PDF与Word核查参考文献真实性、信息与撤稿状态，并用可追溯的原文证据核查正文论断。",
  openGraph: {
    title: "引用体检 · 论文参考文献核查",
    description: "导入PDF与Word核查参考文献真实性、信息与撤稿状态，并用可追溯的原文证据核查正文论断。",
    type: "website",
    locale: "zh_CN",
  },
};

export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    // data-intro 由下面的脚本在首次绘制前写上，和服务端渲染的属性不同属于预期
    <html lang="zh-CN" className="h-full" suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: INTRO_SCRIPT }} />
      </head>
      <body className="min-h-full">
        <InkFilter />
        <Intro />
        {children}
      </body>
    </html>
  );
}
