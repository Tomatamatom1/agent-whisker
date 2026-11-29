// Deterministic document-kind heuristics use the label (source) and extracted text, not PDF extensions alone.
// Callers give explicit docKind values precedence; manual maintenance also uses this for older documents. A label is
// a file's path, never a URL, so only front matter can say a document is a web page.
import type { DocKind } from "./reducers/library.ts";

const REFERENCES_HEADING =
  /(?:^|[\n\f])[ \t]*(?:#{1,6}[ \t]*)?(?:\d+(?:\.\d+)*(?:[.)][ \t]*|[ \t]+))?(?:references|bibliography|参考文献)(?:[ \t]*[:：])?(?:[ \t]+#+)?[ \t]*(?=[\r\n\f]|$)/i;

/** Infer one of four default kinds from a label and extracted text. Pure; no throws, disk I/O, or locks. */
export function inferDocKind(source: string, text: string): DocKind {
  const head = text.slice(0, 128_000);
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(head)?.[1] ?? "";
  const declared = /^kind:\s*["']?(note|paper|web|skill)["']?\s*$/m.exec(frontmatter)?.[1];
  if (declared !== undefined) return declared as DocKind;
  if (/(?:^|\/)SKILL\.md$/i.test(source)) return "skill";
  if (/^(?:url|source):\s*["']?https?:\/\//im.test(frontmatter)) return "web";
  const abstract =
    /(?:^|\n)\s*(?:#{1,6}\s*)?(?:\d+[.\s]+)?(?:abstract|摘要)\b\s*[:：.-]?/im.test(head) ||
    /(?:^|\n)\s*(?:#{1,6}\s*)?摘要\s*[:：]?/m.test(head);
  const scholarlyId = /\barxiv\s*:\s*\d{4}\.\d{4,5}|\b10\.\d{4,9}\/\S+/i.test(head);
  // PDF extraction can separate small caps; require a scholarly ID to avoid mistaking styled text for a paper.
  const pdfAbstract =
    scholarlyId &&
    /\.pdf$/i.test(source) &&
    /(?:^|[\n\f])[ \t]*(?:#{1,6}[ \t]*)?(?:\d+[. \t]+)?a[ \t]*b[ \t]*s[ \t]*t[ \t]*r[ \t]*a[ \t]*c[ \t]*t\b/i.test(
      head,
    );
  if (pdfAbstract || (abstract && (scholarlyId || REFERENCES_HEADING.test(text)))) return "paper";
  return "note";
}
