import { useEffect, useState, type ReactNode } from "react";
import { highlightCode, type CodeToken } from "../codeHighlight";

type AdfCodeProps = {
  code: string;
  language: string | null;
  /** Plain rendering kept until the lazy highlighter resolves (or for plain languages). */
  fallback: ReactNode;
};

/**
 * Renders ADF code block text as React spans built from refractor's token
 * ranges. The text is never inserted as HTML, and the plain fallback is what
 * shows for missing, `text` or unknown languages.
 */
export function AdfCode({ code, language, fallback }: AdfCodeProps) {
  const key = `${language ?? ""}\0${code}`;
  const [highlighted, setHighlighted] = useState<{ key: string; tokens: CodeToken[] } | null>(
    null,
  );

  useEffect(() => {
    let active = true;
    void highlightCode(code, language).then((tokens) => {
      if (!active || tokens === null || tokens.length === 0) return;
      setHighlighted({ key, tokens });
    });
    return () => {
      active = false;
    };
  }, [code, language, key]);

  const tokens = highlighted?.key === key ? highlighted.tokens : null;
  if (!tokens) return <>{fallback}</>;

  const parts: ReactNode[] = [];
  let cursor = 0;
  for (const token of tokens) {
    const from = Math.max(cursor, Math.min(code.length, token.from));
    const to = Math.max(from, Math.min(code.length, token.to));
    if (from > cursor) parts.push(code.slice(cursor, from));
    if (to > from) {
      parts.push(
        <span key={`${token.from}:${token.to}`} className={token.className}>
          {code.slice(from, to)}
        </span>,
      );
    }
    cursor = to;
  }
  if (cursor < code.length) parts.push(code.slice(cursor));
  return <>{parts}</>;
}
